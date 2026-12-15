// shared/sandbox.ts — shared sandboxed process/path helpers for LSP, devtools.
// Pure Node (no pi imports) so node --test can import it directly.
import { spawn } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  realpathSync,
} from "node:fs";
import { realpath } from "node:fs/promises";
import { constants as osConstants, homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { buildSafeEnv, buildSandboxCommandArgs, type MaskEntry } from "../sandbox/bwrap.ts";
import { loadSandboxConfig, type SandboxConfig } from "../sandbox/config.ts";
import {
  createPathPolicy,
  expandHomeAndEnv,
  isInside,
  type SandboxPathPolicy,
} from "../sandbox/guard.ts";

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
  return findExecutable("bwrap", user);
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
  runtime?: SandboxRuntime;
}

export interface SandboxLaunch {
  bwrap: string;
  args: string[];
  spawnEnv: NodeJS.ProcessEnv;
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

  const extraReadOnly = resolveExistingPaths(
    [...runtime.config.bash.extraReadOnly, ...(options.extraReadOnly ?? [])],
    runtime.home,
  );
  const extraWritable = resolveExistingPaths(
    [...runtime.config.bash.extraWritable, ...(options.extraWritable ?? [])],
    runtime.home,
  );
  const writableSet = new Set(extraWritable);
  const readOnly = extraReadOnly.filter((p) => !writableSet.has(p));
  const network = Boolean(options.network ?? runtime.config.bash.network);

  const envMap = new Map(
    buildSafeEnv({
      home: runtime.home,
      user: runtime.user,
      sourceEnv: { ...process.env, ...(options.env ?? {}) },
    }),
  );
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) envMap.set(key, value);
  }
  const env = [...envMap.entries()].sort(([a], [b]) => a.localeCompare(b));

  const args = buildSandboxCommandArgs({
    workspace: runtime.workspace,
    cwd,
    home: runtime.home,
    user: runtime.user,
    network,
    extraReadOnly: readOnly,
    extraWritable,
    masks: collectSandboxMasks(runtime, [runtime.workspace, ...readOnly, ...extraWritable]),
    env,
    argv: options.argv,
    hostname: options.hostname ?? "pi-tool",
  });
  return {
    bwrap,
    args,
    spawnEnv: {
      PATH: "/run/current-system/sw/bin:/run/wrappers/bin",
    },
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
    const child = spawn(launch.bwrap, launch.args, {
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      env: launch.spawnEnv,
    });
    let stdoutBuf = Buffer.alloc(0);
    let stderrBuf = Buffer.alloc(0);
    let totalBytes = 0;
    const hardCap = maxOutputBytes * 2 + 4096;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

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
    const killChild = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }
    };
    const onAbort = () => {
      aborted = true;
      killChild();
    };
    const finish = (result: Omit<RunResult, "durationMs" | "command">) => {
      if (settled) return;
      settled = true;
      cleanup();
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

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
      if (options.signal.aborted) onAbort();
    }
    if (Number.isFinite(timeoutSec) && timeoutSec > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        killChild();
      }, timeoutSec * 1000);
    } else if (timeoutSec !== 0) {
      killChild();
      finish({
        ok: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: false,
        stdout: "",
        stderr: "",
        combined: "",
        truncated: false,
        error: "Invalid timeout; use a positive number of seconds or 0 for no timeout.",
      });
      return;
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
  kill: () => void;
}> {
  const launch = await prepareSandboxLaunch(options);
  const child = spawn(launch.bwrap, launch.args, {
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
    env: launch.spawnEnv,
  });
  const kill = () => {
    if (!child.pid) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      return;
    }
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  };
  return { child, kill };
}
