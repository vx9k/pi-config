// seatbelt.ts — pure macOS sandbox (Seatbelt / sandbox-exec) profile builder.
//
// macOS has a real, kernel-enforced filesystem sandbox: `sandbox-exec -p
// <profile> <command>`. The profile starts with `(deny default)` and allows
// only runtime roots plus the roots granted by the permission policy. Deny
// rules come last because Seatbelt applies the last matching rule.
import { posix } from "node:path";

export interface SeatbeltProfileOptions {
  /** Workspace root: bound read-write when in `writableRoots`. */
  workspace: string;
  /** Read-only runtime roots (system libraries, interpreters, package managers). */
  systemRoots: readonly string[];
  /** Granted read-only roots. */
  readableRoots: readonly string[];
  /** Granted read-write roots. */
  writableRoots: readonly string[];
  /** Paths masked after every allow rule (credentials). */
  denyPaths: readonly string[];
  /** Private temp directory created for this sandbox. */
  tempDir: string;
  network: boolean;
}

/** Escape a string for an SBPL string literal. */
export function sbplString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function uniqueNormalized(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of paths) {
    if (path === "") continue;
    const normalized = posix.normalize(path);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function rule(kind: "allow" | "deny", operation: string, paths: readonly string[]): string | undefined {
  const unique = uniqueNormalized(paths);
  if (unique.length === 0) return undefined;
  const subs = unique.map((path) => `(subpath ${sbplString(path)})`).join(" ");
  return `(${kind} ${operation} ${subs})`;
}

/**
 * Build a Seatbelt profile that denies everything except the granted roots.
 * `workspace` is only writable when it appears in `writableRoots`.
 */
export function buildSeatbeltProfile(options: SeatbeltProfileOptions): string {
  const lines: string[] = ["(version 1)", "(deny default)", ""];
  lines.push(
    "(allow process-exec*)",
    "(allow process-fork)",
    "(allow process-info* (target self))",
    "(allow signal (target self))",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow system-socket)",
    "(allow ipc-posix-shm)",
    "(allow file-read-metadata)",
    `(allow file-read* (literal "/"))`,
  );

  const readable = [...options.systemRoots, ...options.readableRoots];
  const writeAllow = [
    ...options.writableRoots,
    options.tempDir,
    "/dev/null",
    "/dev/stdout",
    "/dev/stderr",
    "/dev/dtracehelper",
    "/private/tmp",
    "/private/var/folders",
  ];
  const readRule = rule("allow", "file-read*", readable);
  if (readRule) lines.push(readRule);
  const writeRule = rule("allow", "file-write*", writeAllow);
  if (writeRule) lines.push(writeRule);
  if (options.network) lines.push("(allow network*)");

  // Deny rules must come after the allow rules: Seatbelt uses the last match.
  const denyRead = rule("deny", "file-read*", options.denyPaths);
  if (denyRead) lines.push(denyRead);
  const denyWrite = rule("deny", "file-write*", options.denyPaths);
  if (denyWrite) lines.push(denyWrite);
  lines.push("");
  return lines.join("\n");
}

/** argv for `sandbox-exec` running `argv` under `profile`. */
export function buildSeatbeltArgs(
  profile: string,
  argv: readonly string[],
  sandboxExec = "/usr/bin/sandbox-exec",
): string[] {
  return [sandboxExec, "-p", profile, ...argv];
}

/** Paths that must exist for `sandbox-exec` itself and dyld to run. */
export const SEATBELT_RUNTIME_ROOTS: readonly string[] = [
  "/usr/lib",
  "/usr/bin",
  "/usr/sbin",
  "/System/Library",
  "/Library/Apple",
  "/bin",
  "/sbin",
  "/private/etc",
  "/private/var/db/dyld",
];
