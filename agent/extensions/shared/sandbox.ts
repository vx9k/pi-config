// shared/sandbox.ts — shared sandboxed process/path helpers for LSP, devtools.
// Pure Node (no pi imports) so node --test can import it directly.
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { realpath } from "node:fs/promises";
import { constants as osConstants, homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSafeEnv, buildSandboxCommandArgs, type MaskEntry } from "../sandbox/bwrap.ts";
import { loadSandboxConfig, type SandboxConfig } from "../sandbox/config.ts";
import {
  createPathPolicy,
  expandHomeAndEnv,
  isInside,
  type SandboxPathPolicy,
} from "../sandbox/guard.ts";
import {
  buildSystemdKillArgs,
  buildSystemdProbeArgs,
  buildSystemdScopeArgs,
  canUseSystemdUserScope,
  makeScopeUnit,
  terminateWithGrace,
  type ProcessConfig,
} from "./process.ts";
import { buildSshForwardingPlan, resolveSystemSshConfigMask } from "./ssh.ts";
import { prepareAllowlistNetwork } from "./net.ts";

export interface SandboxRuntime {
  config: SandboxConfig;
  policy: SandboxPathPolicy;
  workspace: string;
  home: string;
  user: string;
}

export function currentUser(): string {
  return process.env.USER || userInfo().username;
}

export function expandConfiguredPath(raw: string, home = homedir()): string {
  return resolve(expandHomeAndEnv(raw, home, process.env));
}

export async function createSandboxRuntime(agentDir: string, workspace: string): Promise<SandboxRuntime> {
  const config = loadSandboxConfig(agentDir);
  const home = homedir();
  const workspaceReal = await realpath(resolve(workspace)).catch(() => resolve(workspace));
  const policy = await createPathPolicy({
    workspace: workspaceReal,
    home,
    extraReadable: config.files.extraReadable.map((p) => expandConfiguredPath(p, home)),
    extraWritable: config.files.extraWritable.map((p) => expandConfiguredPath(p, home)),
    denyPaths: config.files.denyPaths.map((p) => expandConfiguredPath(p, home)),
  });
  return { config, policy, workspace: workspaceReal, home, user: currentUser() };
}

export function findExecutable(name: string, user = currentUser()): string | undefined {
  if (name.startsWith("~") || name.startsWith("$")) {
    name = expandConfiguredPath(name);
  }
  if (name.includes("/")) {
    const abs = name.startsWith("/") ? name : resolve(name);
    try {
      accessSync(abs, fsConstants.X_OK);
      return abs;
    } catch {
      return undefined;
    }
  }
  const dirs = [
    ...(process.env.PATH ?? "").split(":"),
    "/run/current-system/sw/bin",
    "/run/wrappers/bin",
    `/etc/profiles/per-user/${user}/bin`,
    "/nix/var/nix/profiles/default/bin",
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // keep searching
    }
  }
  return undefined;
}

export function resolveBwrapPath(config: SandboxConfig, user = currentUser()): string | undefined {
  if (config.bwrapPath) {
    try {
      accessSync(config.bwrapPath, fsConstants.X_OK);
      return config.bwrapPath;
    } catch {
      return undefined;
    }
  }
  const found = findExecutable("bwrap", user);
  if (found) return found;
  // Fallback: newest bubblewrap in /nix/store (e.g. when sandbox PATH omits it).
  try {
    const names = readdirSync("/nix/store")
      .filter((name) => /-bubblewrap-[^/]+$/.test(name))
      .sort()
      .reverse();
    for (const name of names) {
      const candidate = join("/nix/store", name, "bin", "bwrap");
      try {
        accessSync(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // keep looking
      }
    }
  } catch {
    // no /nix/store
  }
  return undefined;
}

let processCounter = 0;
let systemdProbePromise: Promise<boolean> | undefined;

/** Probe (once) whether `systemd-run --user --scope` works on the host. */
function probeSystemdUserScope(): Promise<boolean> {
  if (!systemdProbePromise) {
    systemdProbePromise = (async () => {
      if (
        !canUseSystemdUserScope(process.env, {
          executableExists: (name) => Boolean(findExecutable(name)),
          pathExists: (p) => existsSync(p),
        })
      ) {
        return false;
      }
      const exe = findExecutable("systemd-run");
      if (!exe) return false;
      const trueBinary = findExecutable("true") ?? "/bin/true";
      return await new Promise<boolean>((resolve) => {
        let settled = false;
        const done = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(ok);
        };
        const child = spawn(exe, buildSystemdProbeArgs(trueBinary), {
          stdio: "ignore",
          env: process.env,
        });
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          done(false);
        }, 3000);
        timer.unref?.();
        child.once("error", () => done(false));
        child.once("exit", (code) => done(code === 0));
      });
    })();
  }
  return systemdProbePromise;
}

export async function systemdUserScopeAvailable(): Promise<boolean> {
  return await probeSystemdUserScope();
}

export async function resolveProcessBackend(config: ProcessConfig | undefined): Promise<"direct" | "systemd"> {
  if (!config || config.backend === "direct") return "direct";
  return (await probeSystemdUserScope()) ? "systemd" : "direct";
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

function signalSystemdUnit(unit: string | undefined, signal: NodeJS.Signals): void {
  if (!unit) return;
  try {
    spawnSync("systemctl", buildSystemdKillArgs(unit, signal), {
      stdio: "ignore",
      timeout: 1500,
      env: process.env,
    });
  } catch {
    // systemctl missing/unreachable; process-group kill still applies
  }
}

interface ActiveProcessEntry {
  kill: (signal: NodeJS.Signals) => void;
}

const activeProcesses = new Map<number, ActiveProcessEntry>();
let exitHookInstalled = false;

function registerActiveProcess(pid: number, entry: ActiveProcessEntry): void {
  activeProcesses.set(pid, entry);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", () => {
      for (const proc of activeProcesses.values()) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // best effort at shutdown
        }
      }
      activeProcesses.clear();
    });
  }
}

function unregisterActiveProcess(pid: number | undefined): void {
  if (pid) activeProcesses.delete(pid);
}

export function activeProcessCount(): number {
  return activeProcesses.size;
}

function resolveExistingPaths(raw: readonly string[], home: string): string[] {
  const out: string[] = [];
  for (const item of raw) {
    const expanded = expandConfiguredPath(item, home);
    if (!existsSync(expanded)) continue;
    try {
      out.push(realpathSync(expanded));
    } catch {
      out.push(expanded);
    }
  }
  return [...new Set(out)];
}

export function collectSandboxMasks(
  runtime: SandboxRuntime,
  mountedRoots: readonly string[],
): MaskEntry[] {
  const masks: MaskEntry[] = [];
  const seen = new Set<string>();
  for (const raw of runtime.config.files.denyPaths) {
    const expanded = expandConfiguredPath(raw, runtime.home);
    let real = expanded;
    try {
      real = realpathSync(expanded);
    } catch {
      // non-existent path
    }
    const candidate = existsSync(real) ? real : existsSync(expanded) ? expanded : undefined;
    if (!candidate || seen.has(candidate)) continue;
    if (!mountedRoots.some((root) => isInside(candidate, root))) continue;
    try {
      const st = lstatSync(candidate);
      masks.push({ path: candidate, kind: st.isDirectory() ? "dir" : "file" });
      seen.add(candidate);
    } catch {
      // ignore
    }
  }
  return masks;
}

export interface SandboxLaunchOptions {
  agentDir: string;
  workspace: string;
  cwd?: string;
  network?: boolean;
  extraReadOnly?: readonly string[];
  extraWritable?: readonly string[];
  env?: Record<string, string>;
  argv: readonly string[];
  hostname?: string;
  kind?: string;
  runtime?: SandboxRuntime;
}

export interface SandboxLaunch {
  /** Executable to spawn (bwrap directly, or systemd-run wrapping bwrap). */
  executable: string;
  /** Resolved bubblewrap binary path. */
  bwrap: string;
  args: string[];
  spawnEnv: NodeJS.ProcessEnv;
  backend: "direct" | "systemd";
  unit?: string;
  runtime: SandboxRuntime;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./@%+=,:-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export async function prepareSandboxLaunch(options: SandboxLaunchOptions): Promise<SandboxLaunch> {
  const runtime = options.runtime ?? (await createSandboxRuntime(options.agentDir, options.workspace));
  const bwrap = resolveBwrapPath(runtime.config, runtime.user);
  if (!bwrap) {
    throw new Error(
      "Sandbox: bubblewrap (bwrap) not found. Install bubblewrap or set bwrapPath in agent/sandbox.json.",
    );
  }
  const cwd = await realpath(resolve(options.cwd ?? runtime.workspace)).catch(() => {
    throw new Error(`Sandbox: working directory does not exist: ${options.cwd ?? runtime.workspace}`);
  });
  if (!isInside(cwd, runtime.workspace)) {
    throw new Error(`Sandbox: cwd blocked outside workspace: ${options.cwd ?? runtime.workspace}`);
  }

  const sourceEnv = { ...process.env, ...(options.env ?? {}) };
  const requestedNetwork = Boolean(options.network ?? runtime.config.bash.network);
  const networkMode = runtime.config.network?.mode ?? "host";
  const useAllowlistNetwork = requestedNetwork && networkMode === "allowlist";
  const useHostNetwork = requestedNetwork && networkMode === "host";
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const sshPlan = buildSshForwardingPlan({
    config: runtime.config.ssh,
    home: runtime.home,
    sourceEnv,
    uid,
    pathExists: (p) => existsSync(p),
    isSocket: (p) => {
      try {
        return lstatSync(p).isSocket();
      } catch {
        return false;
      }
    },
    realpath: (p) => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    },
  });

  const bridgeSourcePath = fileURLToPath(new URL("../sandbox/net-bridge.mjs", import.meta.url));
  const nodePath = findExecutable("node", runtime.user) ?? "/run/current-system/sw/bin/node";
  const sshPath = findExecutable("ssh", runtime.user) ?? "/run/current-system/sw/bin/ssh";
  const netPlan = useAllowlistNetwork
    ? await prepareAllowlistNetwork(runtime.config.network, bridgeSourcePath, { nodePath, sshPath })
    : undefined;
  const extraReadOnly = resolveExistingPaths(
    [
      ...runtime.config.bash.extraReadOnly,
      ...sshPlan.extraReadOnly,
      ...(netPlan?.extraReadOnly ?? []),
      ...(options.extraReadOnly ?? []),
    ],
    runtime.home,
  );
  const extraWritable = resolveExistingPaths(
    [...runtime.config.bash.extraWritable, ...(options.extraWritable ?? [])],
    runtime.home,
  );
  const writableSet = new Set(extraWritable);
  const readOnly = extraReadOnly.filter((p) => !writableSet.has(p));
  const network = useHostNetwork;

  const envMap = new Map(
    buildSafeEnv({
      home: runtime.home,
      user: runtime.user,
      sourceEnv,
    }),
  );
  for (const [key, value] of Object.entries(netPlan?.env ?? {})) envMap.set(key, value);
  if (netPlan) {
    const currentPath = envMap.get("PATH") ?? "/run/current-system/sw/bin:/run/wrappers/bin";
    envMap.set("PATH", `${netPlan.stateDir}/bin:${currentPath}`);
  }
  for (const [key, value] of Object.entries(sshPlan.env)) envMap.set(key, value);
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (key === "SSH_AUTH_SOCK" && sshPlan.agentSocket) {
      envMap.set(key, sshPlan.agentSocket);
    } else {
      envMap.set(key, value);
    }
  }
  const finalArgv = netPlan
    ? (() => {
        const proxyCommand = `${shellQuote(nodePath)} ${shellQuote(netPlan.bridgePath)} ssh-proxy ${shellQuote(netPlan.socketPath)} %h %p`;
        const proxyOption = shellQuote(`ProxyCommand=${proxyCommand}`);
        const current = envMap.get("GIT_SSH_COMMAND") ?? "ssh -F /dev/null -o BatchMode=yes";
        if (!/ProxyCommand/i.test(current)) {
          envMap.set("GIT_SSH_COMMAND", `${current} -o ${proxyOption}`);
        }
        return [
          nodePath,
          netPlan.bridgePath,
          "proxy",
          netPlan.socketPath,
          String(netPlan.proxyPort),
          "--",
          ...options.argv,
        ];
      })()
    : options.argv;
  const env = [...envMap.entries()].sort(([a], [b]) => a.localeCompare(b));

  const masks = collectSandboxMasks(runtime, [runtime.workspace, ...readOnly, ...extraWritable]);
  if (sshPlan.maskSystemSshConfig) {
    const sshConfigTarget = resolveSystemSshConfigMask(
      (p) => existsSync(p),
      (p) => realpathSync(p),
    );
    if (sshConfigTarget && !masks.some((mask) => mask.path === sshConfigTarget)) {
      masks.push({ path: sshConfigTarget, kind: "file" });
    }
  }

  const args = buildSandboxCommandArgs({
    workspace: runtime.workspace,
    cwd,
    home: runtime.home,
    user: runtime.user,
    network,
    extraReadOnly: readOnly,
    extraWritable,
    fileMounts: netPlan?.fileMounts,
    masks,
    env,
    argv: finalArgv,
    hostname: options.hostname ?? "pi-tool",
  });

  const spawnEnv: NodeJS.ProcessEnv = {
    PATH: "/run/current-system/sw/bin:/run/wrappers/bin",
  };
  let executable = bwrap;
  let finalArgs = args;
  let unit: string | undefined;
  let backend: "direct" | "systemd" = "direct";
  if ((await resolveProcessBackend(runtime.config.process)) === "systemd") {
    const systemdRun = findExecutable("systemd-run", runtime.user);
    if (systemdRun) {
      backend = "systemd";
      unit = makeScopeUnit(options.kind ?? "tool", process.pid, ++processCounter);
      executable = systemdRun;
      finalArgs = buildSystemdScopeArgs({
        unit,
        description: `pi ${options.kind ?? "tool"} sandbox`,
        config: runtime.config.process,
        argv: [bwrap, ...args],
      });
      for (const key of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "HOME", "USER", "LOGNAME"]) {
        const value = process.env[key];
        if (typeof value === "string" && value !== "") spawnEnv[key] = value;
      }
    }
  }
  return {
    executable,
    bwrap,
    args: finalArgs,
    spawnEnv,
    backend,
    ...(unit ? { unit } : {}),
    runtime,
  };
}

export interface RunSandboxOptions {
  agentDir: string;
  workspace: string;
  cwd?: string;
  network?: boolean;
  extraReadOnly?: readonly string[];
  extraWritable?: readonly string[];
  env?: Record<string, string>;
  argv?: readonly string[];
  shellCommand?: string;
  timeoutSec?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  runtime?: SandboxRuntime;
  kind?: string;
  onData?: (chunk: Buffer, stream: "stdout" | "stderr") => void;
}

export interface RunResult {
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  combined: string;
  truncated: boolean;
  command: string;
  error?: string;
}

function truncateMiddle(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  const marker = `\n... [${buf.length - maxBytes} bytes truncated] ...\n`;
  const markerBytes = Buffer.byteLength(marker);
  const avail = Math.max(0, maxBytes - markerBytes);
  const headBytes = Math.floor(avail * 0.6);
  const tailBytes = avail - headBytes;
  const head = buf.subarray(0, headBytes).toString("utf8");
  const tail = tailBytes > 0 ? buf.subarray(buf.length - tailBytes).toString("utf8") : "";
  return { text: `${head}${marker}${tail}`, truncated: true };
}

export async function runSandboxed(options: RunSandboxOptions): Promise<RunResult> {
  const timeoutSec = options.timeoutSec ?? 120;
  const maxOutputBytes = Math.max(1024, options.maxOutputBytes ?? 64 * 1024);
  const started = Date.now();
  const argv =
    options.argv ??
    (options.shellCommand !== undefined
      ? ["/run/current-system/sw/bin/bash", "-c", options.shellCommand]
      : undefined);
  if (!argv || argv.length === 0) {
    throw new Error("runSandboxed requires argv or shellCommand");
  }
  const command = options.shellCommand ?? argv.join(" ");

  if (options.signal?.aborted) {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      stdout: "",
      stderr: "",
      combined: "",
      truncated: false,
      command,
      error: "aborted",
    };
  }
  if (!Number.isFinite(timeoutSec) || timeoutSec < 0) {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: false,
      durationMs: 0,
      stdout: "",
      stderr: "",
      combined: "",
      truncated: false,
      command,
      error: "Invalid timeout; use a positive number of seconds or 0 for no timeout.",
    };
  }

  let launch: SandboxLaunch;
  try {
    launch = await prepareSandboxLaunch({
      agentDir: options.agentDir,
      workspace: options.workspace,
      cwd: options.cwd,
      network: options.network,
      extraReadOnly: options.extraReadOnly,
      extraWritable: options.extraWritable,
      env: options.env,
      argv,
      kind: options.kind,
      runtime: options.runtime,
    });
  } catch (err) {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: false,
      durationMs: Date.now() - started,
      stdout: "",
      stderr: "",
      combined: "",
      truncated: false,
      command,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  return await new Promise<RunResult>((resolvePromise) => {
    const child = spawn(launch.executable, launch.args, {
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      env: launch.spawnEnv,
    });
    const graceMs = launch.runtime.config.process.graceMs;
    if (child.pid) {
      registerActiveProcess(child.pid, {
        kill: (sig) => {
          killProcessGroup(child.pid, sig);
          signalSystemdUnit(launch.unit, sig);
        },
      });
    }
    let stdoutBuf: Buffer = Buffer.alloc(0);
    let stderrBuf: Buffer = Buffer.alloc(0);
    let totalBytes = 0;
    const hardCap = maxOutputBytes * 2 + 4096;
    let timedOut = false;
    let aborted = false;
    let exited = false;
    let terminating = false;
    let settled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const exitWaiters = new Set<(exited: boolean) => void>();

    const markExited = () => {
      exited = true;
      for (const waiter of [...exitWaiters]) waiter(true);
      exitWaiters.clear();
    };
    const waitExited = (ms: number): Promise<boolean> => {
      if (exited) return Promise.resolve(true);
      return new Promise<boolean>((resolveWait) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const waiter = (value: boolean) => {
          if (timer) clearTimeout(timer);
          exitWaiters.delete(waiter);
          resolveWait(value);
        };
        timer = setTimeout(() => waiter(false), Math.max(0, ms));
        exitWaiters.add(waiter);
      });
    };

    const append = (current: Buffer, chunk: Buffer): Buffer => {
      const next = current.length === 0 ? chunk : Buffer.concat([current, chunk]);
      totalBytes += chunk.length;
      if (next.length > hardCap) {
        return next.subarray(next.length - hardCap);
      }
      return next;
    };
    const cleanup = () => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
    };
    const finish = (result: Omit<RunResult, "durationMs" | "command">) => {
      if (settled) return;
      settled = true;
      cleanup();
      unregisterActiveProcess(child.pid);
      const stdout = truncateMiddle(result.stdout, maxOutputBytes);
      const stderr = truncateMiddle(result.stderr, maxOutputBytes);
      const combinedRaw = [result.stdout, result.stderr].filter(Boolean).join("\n");
      const combined = truncateMiddle(combinedRaw, maxOutputBytes);
      resolvePromise({
        ...result,
        stdout: stdout.text,
        stderr: stderr.text,
        combined: combined.text,
        truncated: result.truncated || stdout.truncated || stderr.truncated || combined.truncated,
        durationMs: Date.now() - started,
        command,
      });
    };
    const terminate = (reason: "timeout" | "abort") => {
      if (settled || terminating) return;
      terminating = true;
      if (reason === "abort") aborted = true;
      else timedOut = true;
      void terminateWithGrace({
        graceMs,
        signalProcess: (sig) => killProcessGroup(child.pid, sig),
        signalUnit: (sig) => signalSystemdUnit(launch.unit, sig),
        waitExited,
      }).then(() => {
        if (settled) return;
        // Final fallback if the exit event never arrives after SIGKILL.
        const fallback = setTimeout(() => {
          if (settled) return;
          finish({
            ok: false,
            exitCode: null,
            signal: "SIGKILL",
            timedOut,
            aborted,
            stdout: stdoutBuf.toString("utf8"),
            stderr: stderrBuf.toString("utf8"),
            combined: "",
            truncated: totalBytes > maxOutputBytes,
            error: aborted ? "aborted" : `timeout after ${timeoutSec}s`,
          });
        }, 500);
        fallback.unref?.();
      });
    };
    const onAbort = () => terminate("abort");

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
      if (options.signal.aborted) onAbort();
    }
    if (timeoutSec > 0) {
      timeoutHandle = setTimeout(() => terminate("timeout"), timeoutSec * 1000);
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf = append(stdoutBuf, chunk);
      options.onData?.(chunk, "stdout");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf = append(stderrBuf, chunk);
      options.onData?.(chunk, "stderr");
    });
    child.once("error", (err) => {
      markExited();
      finish({
        ok: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: false,
        stdout: stdoutBuf.toString("utf8"),
        stderr: stderrBuf.toString("utf8"),
        combined: "",
        truncated: totalBytes > hardCap,
        error: err.message,
      });
    });
    child.once("exit", (code, signal) => {
      markExited();
      const exitCode = code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : null);
      const error = aborted
        ? "aborted"
        : timedOut
          ? `timeout after ${timeoutSec}s`
          : undefined;
      finish({
        ok: !aborted && !timedOut && exitCode === 0,
        exitCode,
        signal,
        timedOut,
        aborted,
        stdout: stdoutBuf.toString("utf8"),
        stderr: stderrBuf.toString("utf8"),
        combined: "",
        truncated: totalBytes > maxOutputBytes,
        error,
      });
    });
  });
}

/** Spawn a long-lived sandboxed process (used by the LSP client). */
export async function spawnSandboxedProcess(options: SandboxLaunchOptions): Promise<{
  child: ReturnType<typeof spawn>;
  kill: (graceMs?: number) => void;
  forceKill: () => void;
  unit?: string;
  backend: "direct" | "systemd";
}> {
  const launch = await prepareSandboxLaunch(options);
  const child = spawn(launch.executable, launch.args, {
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
    env: launch.spawnEnv,
  });
  const graceMs = launch.runtime.config.process.graceMs;
  let exited = false;
  let killing = false;
  const exitWaiters = new Set<(exited: boolean) => void>();
  const markExited = () => {
    exited = true;
    for (const waiter of [...exitWaiters]) waiter(true);
    exitWaiters.clear();
  };
  const waitExited = (ms: number): Promise<boolean> => {
    if (exited) return Promise.resolve(true);
    return new Promise<boolean>((resolveWait) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter = (value: boolean) => {
        if (timer) clearTimeout(timer);
        exitWaiters.delete(waiter);
        resolveWait(value);
      };
      timer = setTimeout(() => waiter(false), Math.max(0, ms));
      exitWaiters.add(waiter);
    });
  };
  const forceKill = () => {
    killProcessGroup(child.pid, "SIGKILL");
    signalSystemdUnit(launch.unit, "SIGKILL");
  };
  if (child.pid) {
    registerActiveProcess(child.pid, {
      kill: (sig) => {
        killProcessGroup(child.pid, sig);
        signalSystemdUnit(launch.unit, sig);
      },
    });
  }
  child.once("exit", () => {
    markExited();
    unregisterActiveProcess(child.pid);
  });
  child.once("error", () => {
    markExited();
    unregisterActiveProcess(child.pid);
  });
  const kill = (grace?: number) => {
    if (killing || exited) return;
    killing = true;
    void terminateWithGrace({
      graceMs: grace ?? graceMs,
      signalProcess: (sig) => killProcessGroup(child.pid, sig),
      signalUnit: (sig) => signalSystemdUnit(launch.unit, sig),
      waitExited,
    });
  };
  return {
    child,
    kill,
    forceKill,
    ...(launch.unit ? { unit: launch.unit } : {}),
    backend: launch.backend,
  };
}
