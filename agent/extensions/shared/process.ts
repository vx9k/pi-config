// process.ts — pure process-supervision helpers shared by sandboxed tools.
//
// Two concerns:
//   1. Graceful termination (SIGTERM -> wait grace -> SIGKILL) for command
//      process groups and optional systemd user scope units.
//   2. Optional systemd user scope wrapping: when a user manager is reachable,
//      each sandboxed process can run in its own transient .scope cgroup with
//      optional MemoryMax/TasksMax/CPUQuota limits and cgroup-wide cleanup.
//
// Pure (no node:child_process) so node --test can import it directly.

export type ProcessBackend = "auto" | "direct" | "systemd";

export interface ProcessConfig {
  /** "auto" uses systemd user scopes when available; "direct" only bwrap. */
  backend: ProcessBackend;
  /** 0 disables the limit. */
  memoryMaxMb: number;
  /** 0 disables the limit (e.g. 200 = two CPUs). */
  cpuQuotaPercent: number;
  /** 0 disables the limit. */
  tasksMax: number;
  /** Graceful SIGTERM grace period before SIGKILL. */
  graceMs: number;
}

export const DEFAULT_PROCESS_CONFIG: ProcessConfig = {
  backend: "auto",
  memoryMaxMb: 0,
  cpuQuotaPercent: 0,
  tasksMax: 0,
  graceMs: 1000,
};

export const PROCESS_BACKENDS: readonly ProcessBackend[] = ["auto", "direct", "systemd"];

export function parseProcessConfig(raw: unknown): ProcessConfig {
  const r = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const backend =
    typeof r["backend"] === "string" && (PROCESS_BACKENDS as readonly string[]).includes(r["backend"])
      ? (r["backend"] as ProcessBackend)
      : DEFAULT_PROCESS_CONFIG.backend;
  const clampInt = (value: unknown, fallback: number, min: number, max: number): number =>
    typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
  return {
    backend,
    memoryMaxMb: clampInt(r["memoryMaxMb"], DEFAULT_PROCESS_CONFIG.memoryMaxMb, 0, 1_048_576),
    cpuQuotaPercent: clampInt(r["cpuQuotaPercent"], DEFAULT_PROCESS_CONFIG.cpuQuotaPercent, 0, 100_000),
    tasksMax: clampInt(r["tasksMax"], DEFAULT_PROCESS_CONFIG.tasksMax, 0, 1_000_000),
    graceMs: clampInt(r["graceMs"], DEFAULT_PROCESS_CONFIG.graceMs, 0, 30_000),
  };
}

/** Sanitize a label into a systemd-unit-safe fragment. */
export function sanitizeUnitPart(label: string, fallback = "tool"): string {
  const cleaned = label
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 32);
  return cleaned || fallback;
}

export function makeScopeUnit(kind: string, pid: number, counter: number): string {
  const safePid = Number.isFinite(pid) && pid > 0 ? Math.trunc(pid) : 0;
  const safeCounter = Number.isFinite(counter) && counter >= 0 ? Math.trunc(counter) : 0;
  return `pi-${sanitizeUnitPart(kind)}-${safePid}-${safeCounter}.scope`;
}

export interface SystemdScopeArgsOptions {
  unit: string;
  description?: string;
  config: Pick<ProcessConfig, "memoryMaxMb" | "cpuQuotaPercent" | "tasksMax" | "graceMs">;
  argv: readonly string[];
}

/** Arguments for `systemd-run` (binary itself is not included). */
export function buildSystemdScopeArgs(options: SystemdScopeArgsOptions): string[] {
  if (!/^[A-Za-z0-9_.-]+$/.test(options.unit)) {
    throw new Error(`Invalid systemd unit name: ${options.unit}`);
  }
  const args = ["--user", "--scope", "--quiet", "--collect", `--unit=${options.unit}`];
  if (options.description) args.push(`--description=${options.description}`);
  args.push("-p", "KillMode=control-group");
  if (options.config.memoryMaxMb > 0) args.push("-p", `MemoryMax=${Math.round(options.config.memoryMaxMb)}M`);
  if (options.config.cpuQuotaPercent > 0) args.push("-p", `CPUQuota=${Math.round(options.config.cpuQuotaPercent)}%`);
  if (options.config.tasksMax > 0) args.push("-p", `TasksMax=${Math.round(options.config.tasksMax)}`);
  const stopSec = Math.max(1, Math.ceil(options.config.graceMs / 1000));
  args.push("-p", `TimeoutStopSec=${stopSec}`);
  args.push("--", ...options.argv);
  return args;
}

/** Arguments for `systemctl` (binary itself is not included) to kill a unit. */
export function buildSystemdKillArgs(unit: string, signal: NodeJS.Signals = "SIGKILL"): string[] {
  if (!/^[A-Za-z0-9_.-]+$/.test(unit)) throw new Error(`Invalid systemd unit name: ${unit}`);
  if (!/^SIG[A-Z0-9]+$/.test(signal)) throw new Error(`Invalid signal: ${signal}`);
  return ["--user", "kill", `--signal=${signal}`, "--kill-whom=all", unit];
}

/** Arguments for `systemd-run` used to probe whether a user manager works. */
export function buildSystemdProbeArgs(trueBinary = "/run/current-system/sw/bin/true"): string[] {
  return ["--user", "--scope", "--quiet", "--collect", "--", trueBinary];
}

export interface SystemdEnvLookup {
  executableExists: (name: string) => boolean;
  pathExists: (path: string) => boolean;
}

/**
 * Cheap pre-check before probing systemd-run: needs systemd-run/systemctl,
 * a real user runtime dir (not a private /tmp tmpfs like pi-sandbox's), and
 * either a session bus address or the user manager socket.
 */
export function canUseSystemdUserScope(env: NodeJS.ProcessEnv, lookup: SystemdEnvLookup): boolean {
  if (!lookup.executableExists("systemd-run") || !lookup.executableExists("systemctl")) return false;
  const runtimeDir = env["XDG_RUNTIME_DIR"];
  if (!runtimeDir || !runtimeDir.startsWith("/") || runtimeDir.startsWith("/tmp/")) return false;
  if (lookup.pathExists(`${runtimeDir}/systemd/private`)) return true;
  if (lookup.pathExists(`${runtimeDir}/bus`)) return true;
  const bus = env["DBUS_SESSION_BUS_ADDRESS"];
  return typeof bus === "string" && bus !== "";
}

export interface TerminateOptions {
  graceMs: number;
  signalProcess: (signal: NodeJS.Signals) => void;
  signalUnit?: (signal: NodeJS.Signals) => void;
  waitExited: (ms: number) => Promise<boolean>;
}

/**
 * SIGTERM the process group/unit, wait up to graceMs for exit, then SIGKILL
 * and wait briefly for reap. Returns whether escalation was needed.
 */
export async function terminateWithGrace(options: TerminateOptions): Promise<{ forced: boolean }> {
  const grace = Number.isFinite(options.graceMs)
    ? Math.max(0, Math.min(30_000, Math.round(options.graceMs)))
    : DEFAULT_PROCESS_CONFIG.graceMs;
  const attempt = (fn?: (signal: NodeJS.Signals) => void, signal?: NodeJS.Signals) => {
    if (!fn || !signal) return;
    try {
      fn(signal);
    } catch {
      // already gone / permission race
    }
  };
  attempt(options.signalProcess, "SIGTERM");
  attempt(options.signalUnit, "SIGTERM");
  if (grace > 0) {
    const exited = await options.waitExited(grace).catch(() => false);
    if (exited) return { forced: false };
  }
  attempt(options.signalProcess, "SIGKILL");
  attempt(options.signalUnit, "SIGKILL");
  const forcedWait = Math.min(2000, Math.max(250, grace));
  await options.waitExited(forcedWait).catch(() => false);
  return { forced: true };
}
