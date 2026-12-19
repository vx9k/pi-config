// runtime.ts — fs-backed bindings for the pure platform helpers.
//
// `shared/platform.ts` stays pure so tests can simulate any OS; this module is
// the only place that touches `process`, `node:fs`, and the real PATH.
import { spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter, join } from "node:path";
import {
  detectPlatform,
  findShell,
  planProcessLaunch,
  resolveExecutable,
  type ExecutableLookup,
  type PlatformInfo,
  type ProcessLaunch,
  type ResolveExecutableOptions,
  type ResolvedExecutable,
  type ShellChoice,
} from "./platform.ts";

let cachedPlatform: PlatformInfo | undefined;

/** The host platform, detected once. */
export function hostPlatform(): PlatformInfo {
  cachedPlatform ??= detectPlatform();
  return cachedPlatform;
}

/** Real fs lookup used by the pure resolver. */
export const fsLookup: ExecutableLookup = {
  exists: (path) => existsSync(path),
  isDirectory: (path) => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
  isExecutable: (path) => {
    try {
      accessSync(path, fsConstants.X_OK);
      return !statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
};

/** The login/user name for the host platform. */
export function currentUser(): string {
  const platform = hostPlatform();
  const fromEnv = platform.isWindows
    ? (platform.env["USERNAME"] ?? platform.env["USER"])
    : (platform.env["USER"] ?? platform.env["LOGNAME"]);
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv;
  try {
    return userInfo().username;
  } catch {
    return "user";
  }
}

/** Extra directories searched before PATH (bundled tools live in `agent/bin`). */
export function bundledBinDirs(agentDir: string): string[] {
  return [join(agentDir, "bin")];
}

export interface FindExecutableOptions extends ResolveExecutableOptions {
  /** Extra seed directories (defaults to the agent `bin` directory when known). */
  agentDir?: string | undefined;
}

/**
 * Resolve a command to an absolute path using PATH, PATHEXT, and the bundled
 * `agent/bin` directory. Returns undefined when the command is not installed.
 */
export function findExecutable(name: string, _user?: string, options: FindExecutableOptions = {}): string | undefined {
  const platform = hostPlatform();
  const extraDirs = [
    ...(options.agentDir !== undefined ? bundledBinDirs(options.agentDir) : []),
    ...(options.extraDirs ?? []),
  ];
  const resolved = resolveExecutable(name, platform, fsLookup, {
    ...options,
    extraDirs,
  });
  return resolved?.path;
}

/** Like `findExecutable` but returns the resolution metadata (extension/script). */
export function resolveHostExecutable(
  name: string,
  options: FindExecutableOptions = {},
): ResolvedExecutable | undefined {
  const platform = hostPlatform();
  const extraDirs = [
    ...(options.agentDir !== undefined ? bundledBinDirs(options.agentDir) : []),
    ...(options.extraDirs ?? []),
  ];
  return resolveExecutable(name, platform, fsLookup, { ...options, extraDirs });
}

/** Plan a spawn for this host, wrapping Windows `.cmd`/`.bat` shims as needed. */
export function planHostLaunch(argv: readonly string[], options: FindExecutableOptions = {}): ProcessLaunch {
  const platform = hostPlatform();
  const extraDirs = [
    ...(options.agentDir !== undefined ? bundledBinDirs(options.agentDir) : []),
    ...(options.extraDirs ?? []),
  ];
  return planProcessLaunch(argv, platform, fsLookup, { ...options, extraDirs });
}

const probeCache = new Map<string, string | undefined>();

/**
 * Prove a shell runs when the filesystem cannot see it. Windows Store apps
 * install an execution alias (`WindowsApps\pwsh.exe`) that is a symlink into
 * the ACL-locked `C:\Program Files\WindowsApps`, so `existsSync`/`statSync`
 * report ENOENT even though the command works. Only shell names are probed,
 * and results are memoized for the process.
 */
export function probeHostExecutable(name: string): string | undefined {
  if (!hostPlatform().isWindows) return undefined;
  if (name.includes("/") || name.includes("\\")) return undefined;
  const cached = probeCache.get(name);
  if (cached !== undefined || probeCache.has(name)) return cached;
  const base = name.toLowerCase();
  const args =
    base.startsWith("pwsh") || base.startsWith("powershell")
      ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "exit 0"]
      : base.startsWith("bash")
        ? ["-c", "exit 0"]
        : undefined;
  if (args === undefined) {
    probeCache.set(name, undefined);
    return undefined;
  }
  const result = spawnSync(name, args, {
    stdio: "ignore",
    timeout: 8000,
    windowsHide: true,
    env: process.env,
  });
  const resolved = result.status === 0 ? name : undefined;
  probeCache.set(name, resolved);
  return resolved;
}

/** The host shell used for `shellCommand` execution (`bash` on POSIX, Git Bash/pwsh on Windows). */
export function hostShell(shellPath?: string): ShellChoice | undefined {
  const platform = hostPlatform();
  return findShell(platform, fsLookup, {
    ...(shellPath !== undefined ? { path: shellPath } : {}),
    extraDirs: [],
    probe: probeHostExecutable,
  });
}

/** Separator the host PATH uses (`:` or `;`). */
export function hostPathDelimiter(): string {
  return delimiter;
}
