// wsl.ts — pure helpers for the Windows WSL delegation backend.
//
// Native Windows has no bubblewrap equivalent for arbitrary child processes, so
// the sandbox offers two Windows backends: an advisory policy mode, and WSL
// delegation. WSL runs commands inside a real Linux VM (its own kernel, process
// tree, and mount namespace), which is a genuine boundary even though Windows
// drives stay reachable through `/mnt/<drive>`.
import { toWslPath } from "../shared/platform.ts";

export interface WslLaunchOptions {
  /** Absolute path to `wsl.exe`. */
  wslExe: string;
  /** Registered distribution name; omitted uses the default distribution. */
  distro?: string | undefined;
  /** Windows workspace path. */
  workspace: string;
  /** Windows working directory (inside the workspace). */
  cwd: string;
  argv: readonly string[];
  /** Environment pairs forwarded with `env K=V`. */
  env?: readonly (readonly [string, string])[] | undefined;
  /** Mount root inside the distro (default `/mnt`). */
  mountRoot?: string | undefined;
}

export interface WslLaunch {
  file: string;
  args: string[];
  linuxCwd: string;
  linuxWorkspace: string;
}

/** Build the `wsl.exe` argv that runs `argv` in the distro at the mapped cwd. */
export function buildWslLaunch(options: WslLaunchOptions): WslLaunch {
  const mountRoot = options.mountRoot ?? "/mnt";
  const linuxCwd = toWslPath(options.cwd, mountRoot);
  const linuxWorkspace = toWslPath(options.workspace, mountRoot);
  const args: string[] = [];
  if (options.distro !== undefined && options.distro !== "") args.push("-d", options.distro);
  args.push("--cd", linuxCwd, "--exec");
  const env = options.env ?? [];
  if (env.length > 0) {
    args.push("env", ...env.map(([key, value]) => `${key}=${value}`));
  }
  args.push(...options.argv);
  return { file: options.wslExe, args, linuxCwd, linuxWorkspace };
}

/** argv for listing installed distributions quietly. */
export function wslListArgs(): string[] {
  return ["--list", "--quiet"];
}

/**
 * Parse `wsl.exe --list --quiet` output. The command may emit UTF-16LE (with
 * NUL bytes between characters) or UTF-8 depending on the WSL version.
 */
export function parseWslDistros(output: string): string[] {
  // UTF-16 output interleaves NUL bytes with every character.
  const cleaned = output.split("\u0000").join("");
  const seen = new Set<string>();
  const distros: string[] = [];
  for (const raw of cleaned.split(/\r?\n/)) {
    const line = raw
      .replace(/^\s*\*?\s*/, "")
      .replace(/\s*\(Default\)\s*$/i, "")
      .trim();
    if (line === "" || /^name$/i.test(line) || /^version$/i.test(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    distros.push(line);
  }
  return distros;
}

/** Decode `wsl.exe` output that may be UTF-16LE. */
export function decodeWslOutput(raw: Buffer): string {
  if (raw.length === 0) return "";
  let nul = 0;
  for (const byte of raw) {
    if (byte === 0) nul += 1;
  }
  return raw.toString(nul * 2 >= raw.length ? "utf16le" : "utf8");
}
