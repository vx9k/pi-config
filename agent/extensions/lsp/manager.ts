// manager.ts — language server lifecycle per workspace/server/root.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

import {
  createSandboxRuntime,
  expandConfiguredPath,
  findExecutable,
  killProcessTree,
  spawnSandboxedProcess,
  type SandboxRuntime,
} from "../shared/sandbox.ts";
import { hostPlatform, planHostLaunch } from "../shared/runtime.ts";
import { LspClient, type LspProcessHandle } from "./client.ts";
import {
  clangdCompileCommandsArgs,
  findRoot,
  serverById,
  serverForPath,
  serverInstallHint,
  type LspConfig,
  type LspServerConfig,
} from "./config.ts";
import { isWithinWorkspace, languageIdForPath } from "./config.ts";

export interface ActiveClient {
  key: string;
  server: LspServerConfig;
  root: string;
  client: LspClient;
  startedAt: number;
  lastUsedAt: number;
}

/** Transport-level failures that justify restarting a server once. */
export function isTransportFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /not running|exited|EPIPE|broken pipe|process error|protocol error|closed/i.test(message);
}

export class LspManager {
  readonly agentDir: string;
  workspace: string;
  private config: LspConfig;
  private readonly clients = new Map<string, ActiveClient>();
  private runtimePromise?: Promise<SandboxRuntime>;
  private runtimeKey = "";
  private readonly logs: string[] = [];
  private readonly restartHistory = new Map<string, number[]>();
  private idleTimer: ReturnType<typeof setInterval> | undefined;

  constructor(agentDir: string, workspace: string, config: LspConfig) {
    this.agentDir = agentDir;
    this.workspace = resolve(workspace);
    this.config = config;
    this.startIdleTimer();
  }

  private startIdleTimer(): void {
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.config.idleShutdownMs <= 0) return;
    this.idleTimer = setInterval(() => {
      void this.reapIdle();
    }, Math.min(60_000, Math.max(5_000, Math.floor(this.config.idleShutdownMs / 2))));
    this.idleTimer.unref();
  }

  /** Close servers that have been idle past `idleShutdownMs`; returns how many. */
  async reapIdle(now = Date.now()): Promise<number> {
    if (this.config.idleShutdownMs <= 0) return 0;
    const idle = [...this.clients.entries()].filter(
      ([, active]) => now - active.lastUsedAt >= this.config.idleShutdownMs,
    );
    for (const [key, active] of idle) {
      this.clients.delete(key);
      this.log(
        `${active.server.id}: idle shutdown after ${Math.round((now - active.lastUsedAt) / 1000)}s`,
      );
      await active.client.shutdown().catch(() => undefined);
    }
    return idle.length;
  }

  private touch(active: ActiveClient): void {
    active.lastUsedAt = Date.now();
  }

  updateConfig(config: LspConfig): void {
    const previousIdle = this.config.idleShutdownMs;
    this.config = config;
    if (previousIdle !== config.idleShutdownMs) this.startIdleTimer();
  }

  getConfig(): LspConfig {
    return this.config;
  }

  get logTail(): string {
    return this.logTailFor();
  }

  /** Recent log lines, optionally for one server. */
  logTailFor(serverId?: string, count = 20): string {
    const filtered = serverId ? this.logs.filter((line) => line.includes(`[${serverId}]`)) : this.logs;
    return filtered.slice(-Math.max(1, count)).join("\n");
  }

  private log(line: string): void {
    this.logs.push(line);
    if (this.logs.length > this.config.logLines) this.logs.shift();
  }

  async normalizeWorkspacePath(rawPath: string): Promise<string> {
    const resolved = await realpath(resolve(rawPath)).catch(() => {
      throw new Error(`Path does not exist: ${rawPath}`);
    });
    if (!isWithinWorkspace(resolved, this.workspace)) {
      throw new Error(`LSP: path is outside the workspace: ${rawPath}`);
    }
    return resolved;
  }

  private async getRuntime(): Promise<SandboxRuntime> {
    const key = `${this.agentDir}::${this.workspace}`;
    if (!this.runtimePromise || this.runtimeKey !== key) {
      this.runtimeKey = key;
      this.runtimePromise = createSandboxRuntime(this.agentDir, this.workspace);
    }
    return await this.runtimePromise;
  }

  private resolveCommand(server: LspServerConfig): string {
    const candidates = [server.command, ...server.fallbackCommands];
    for (const candidate of candidates) {
      const found = findExecutable(candidate);
      if (found) return found;
    }
    const hint = serverInstallHint(server);
    throw new Error(
      `LSP server "${server.id}" not found: tried ${candidates.map((c) => `"${c}"`).join(", ")}. ` +
        (hint ? `Install it: ${hint}. ` : "Install it or add the package to your NixOS profile. ") +
        `Or override "command" in agent/lsp.json.`,
    );
  }

  private serverEnv(server: LspServerConfig, runtime: SandboxRuntime): Record<string, string> {
    const env = { ...server.env };
    if (env["PATH"] !== undefined) return env;
    const binDirs = server.extraReadOnly
      .map((raw) => join(expandConfiguredPath(raw, runtime.home, runtime.platform), "bin"))
      .filter((dir) => existsSync(dir));
    if (binDirs.length === 0) return env;
    const hostPath = process.env["PATH"] ?? "/usr/bin:/bin";
    const entries = [...new Set([...binDirs, ...hostPath.split(runtime.platform.pathDelimiter)])];
    env["PATH"] = entries.join(runtime.platform.pathDelimiter);
    return env;
  }

  private async spawnServerProcess(server: LspServerConfig, root: string): Promise<LspProcessHandle> {
    const command = this.resolveCommand(server);
    const argv = [command, ...server.args, ...clangdCompileCommandsArgs(server, root)];
    if (server.sandbox) {
      const runtime = await this.getRuntime();
      const env = this.serverEnv(server, runtime);
      return await spawnSandboxedProcess({
        agentDir: this.agentDir,
        workspace: this.workspace,
        cwd: root,
        network: server.network,
        extraReadOnly: server.extraReadOnly,
        extraWritable: server.extraWritable,
        env,
        argv,
        hostname: "pi-lsp",
        kind: `lsp-${server.id}`,
        runtime,
      });
    }
    // Explicit opt-out from sandboxing (server.sandbox: false).
    const platform = hostPlatform();
    const launch = planHostLaunch(argv);
    const child: ChildProcess = spawn(launch.file, launch.args, {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
      detached: !platform.isWindows,
      windowsHide: platform.isWindows,
      windowsVerbatimArguments: launch.verbatim,
      env: { ...process.env, ...server.env },
    });
    const kill = (graceMs = 1000) => {
      if (!child.pid) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        return;
      }
      const pid = child.pid;
      killProcessTree(pid, platform, "SIGTERM");
      const timer = setTimeout(() => {
        killProcessTree(pid, platform, "SIGKILL");
      }, Math.max(0, graceMs));
      timer.unref();
    };
    return { child, kill };
  }

  private clientKey(serverId: string, root: string): string {
    return `${serverId}::${root}`;
  }

  async ensureClientForFile(filePath: string, signal?: AbortSignal): Promise<ActiveClient> {
    const server = serverForPath(this.config, filePath);
    if (!server) {
      throw new Error(`No enabled LSP server matches ${filePath}. Check agent/lsp.json.`);
    }
    return await this.ensureClient(server, filePath, signal);
  }

  async ensureClientForServer(serverId: string, signal?: AbortSignal): Promise<ActiveClient> {
    const server = serverById(this.config, serverId);
    if (!server) throw new Error(`Unknown LSP server "${serverId}".`);
    if (!server.enabled) throw new Error(`LSP server "${serverId}" is disabled.`);
    return await this.ensureClient(server, undefined, signal);
  }

  private async ensureClient(
    server: LspServerConfig,
    filePath: string | undefined,
    signal?: AbortSignal,
  ): Promise<ActiveClient> {
    const root = filePath
      ? findRoot(filePath, this.workspace, [...server.markers, ".git"], existsSync)
      : this.workspace;
    const canonicalRoot = await realpath(root).catch(() => root);
    const key = this.clientKey(server.id, canonicalRoot);
    const existing = this.clients.get(key);
    if (existing?.client.isRunning) {
      this.touch(existing);
      return existing;
    }
    if (existing) this.clients.delete(key);

    const client = new LspClient({
      server,
      root: canonicalRoot,
      timeoutSec: this.config.timeoutSec,
      spawnProcess: () => this.spawnServerProcess(server, canonicalRoot),
      onLog: (line) => {
        this.log(line);
      },
      pullDiagnostics: this.config.pullDiagnostics,
      diagnosticsDebounceMs: this.config.diagnosticsDebounceMs,
    });
    try {
      await client.start(signal);
    } catch (err) {
      await client.shutdown().catch(() => undefined); // best effort; the start error wins
      throw err;
    }
    const now = Date.now();
    const active: ActiveClient = { key, server, root: canonicalRoot, client, startedAt: now, lastUsedAt: now };
    this.clients.set(key, active);
    return active;
  }

  activeClients(): ActiveClient[] {
    return [...this.clients.values()].filter((c) => c.client.isRunning);
  }

  /**
   * Run an operation against a client, restarting a crashed server once
   * (bounded per minute). A restart reuses the same root/server key.
   */
  async withClientForFile<T>(
    filePath: string,
    signal: AbortSignal | undefined,
    action: (active: ActiveClient) => Promise<T>,
  ): Promise<T> {
    const active = await this.ensureClientForFile(filePath, signal);
    try {
      const result = await action(active);
      this.touch(active);
      return result;
    } catch (err) {
      if (!this.config.autoRestart || !isTransportFailure(err) || !this.canRestart(active.key)) throw err;
      this.log(
        `${active.server.id}: restarting after ${err instanceof Error ? err.message : String(err)}`,
      );
      await this.shutdownKey(active.key);
      const fresh = await this.ensureClientForFile(filePath, signal);
      return await action(fresh);
    }
  }

  private canRestart(key: string): boolean {
    const now = Date.now();
    const recent = (this.restartHistory.get(key) ?? []).filter((stamp) => now - stamp < 60_000);
    if (recent.length >= this.config.maxRestartsPerMinute) {
      this.restartHistory.set(key, recent);
      return false;
    }
    recent.push(now);
    this.restartHistory.set(key, recent);
    return true;
  }

  private async shutdownKey(key: string): Promise<void> {
    const active = this.clients.get(key);
    if (!active) return;
    this.clients.delete(key);
    await active.client.shutdown().catch(() => undefined);
  }

  activeForFile(filePath: string): ActiveClient[] {
    return this.activeClients().filter((a) => {
      if (!isWithinWorkspace(filePath, a.root)) return false;
      return serverForPath({ ...this.config, servers: [a.server] }, filePath) !== undefined;
    });
  }

  async workspaceSymbols(
    query: string,
    options: { server?: string | undefined; path?: string | undefined; signal?: AbortSignal | undefined },
  ): Promise<{ server: LspServerConfig; result: unknown }[]> {
    let targets: ActiveClient[];
    if (options.server) {
      targets = [await this.ensureClientForServer(options.server, options.signal)];
    } else if (options.path) {
      const path = await this.normalizeWorkspacePath(options.path);
      targets = [await this.ensureClientForFile(path, options.signal)];
    } else {
      targets = this.activeClients();
      if (targets.length === 0) {
        const enabled = this.config.servers.filter((s) => s.enabled);
        if (enabled.length === 0) throw new Error("No LSP servers are enabled in agent/lsp.json.");
        const names = enabled.map((s) => s.id).join(", ");
        throw new Error(
          `workspace_symbols needs a running server or a "server"/"path" argument (enabled: ${names}).`,
        );
      }
    }
    const results: { server: LspServerConfig; result: unknown }[] = [];
    for (const target of targets) {
      const result = await target.client.workspaceSymbols(query, options.signal);
      results.push({ server: target.server, result });
    }
    return results;
  }

  async shutdownServer(serverId?: string): Promise<number> {
    const closing: ActiveClient[] = [];
    for (const [key, active] of [...this.clients]) {
      if (serverId && active.server.id !== serverId) continue;
      this.clients.delete(key);
      closing.push(active);
    }
    await Promise.all(closing.map((active) => active.client.shutdown().catch(() => undefined)));
    return closing.length;
  }

  async shutdownAll(): Promise<void> {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = undefined;
    }
    const closing = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(closing.map((active) => active.client.shutdown().catch(() => undefined)));
  }
}

export function languageIdForFile(filePath: string, server: LspServerConfig): string {
  return languageIdForPath(filePath, server);
}
