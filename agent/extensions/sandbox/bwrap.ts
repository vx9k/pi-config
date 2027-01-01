// bwrap.ts — pure helpers for building bubblewrap (Linux) sandbox arguments.
//
// Paths here are Linux paths inside the sandbox. User data mounts come from the
// permission policy: only trusted/granted roots are bound, and the workspace is
// bound read-write only when the folder was trusted for write access.
import { posix } from "node:path";

export interface MaskEntry {
  path: string;
  kind: "file" | "dir";
}

export interface FileMountEntry {
  source: string;
  destination: string;
}

export interface BwrapArgsOptions {
  /** Workspace root (already canonical). */
  workspace: string;
  /** Working directory; must be inside the workspace. */
  cwd: string;
  /** Private tmpfs home inside the sandbox. */
  home: string;
  /** Host directory bound at `home` (sandbox home); undefined = tmpfs. */
  homeMount?: string | undefined;
  /** Read-only runtime roots (interpreters, system libraries). */
  systemRoots: readonly string[];
  /** Granted read-only user roots. */
  readableRoots: readonly string[];
  /** Granted read-write user roots. */
  writableRoots: readonly string[];
  fileMounts?: readonly FileMountEntry[] | undefined;
  masks: readonly MaskEntry[];
  env: readonly (readonly [string, string])[];
  argv: readonly string[];
  network: boolean;
  hostname?: string | undefined;
}

/** Roots that need special handling and must not be plain read-only binds. */
const SPECIAL_ROOTS = new Set(["/proc", "/sys", "/dev", "/tmp", "/var/tmp", "/dev/shm"]);

/** Bubblewrap argv for a sandboxed command (binary not included). */
export function buildBwrapArgs(options: BwrapArgsOptions): string[] {
  const args: string[] = ["--die-with-parent", "--new-session", "--clearenv", "--unshare-user", "--unshare-all"];
  if (options.network) args.push("--share-net");
  args.push("--disable-userns", "--cap-drop", "ALL", "--hostname", options.hostname ?? "pi-tool");

  for (const root of options.systemRoots) {
    const normalized = posix.normalize(root);
    if (SPECIAL_ROOTS.has(normalized)) continue;
    args.push("--ro-bind-try", normalized, normalized);
  }
  if (options.network) {
    for (const dir of ["/run/systemd/resolve", "/run/nscd"]) {
      if (options.systemRoots.includes(dir)) args.push("--ro-bind-try", dir, dir);
    }
  }

  args.push(
    "--dev",
    "/dev",
    "--dev-bind-try",
    "/dev/pts",
    "/dev/pts",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/tmp/pi-runtime",
    "--chmod",
    "0700",
    "/tmp/pi-runtime",
    "--tmpfs",
    "/var/tmp",
    ...(options.homeMount !== undefined
      ? ["--bind", posix.normalize(options.homeMount), posix.normalize(options.home)]
      : ["--tmpfs", posix.normalize(options.home)]),
  );

  const workspace = posix.normalize(options.workspace);
  if (options.writableRoots.includes(workspace)) {
    args.push("--bind", workspace, workspace);
  } else if (options.readableRoots.includes(workspace)) {
    args.push("--ro-bind", workspace, workspace);
  }
  const workspaceBound = options.writableRoots.includes(workspace) || options.readableRoots.includes(workspace);
  const mountRoots = (roots: readonly string[], flag: "--ro-bind-try" | "--bind-try") => {
    for (const root of roots) {
      const normalized = posix.normalize(root);
      if (normalized === workspace) continue;
      if (SPECIAL_ROOTS.has(normalized)) continue;
      args.push(flag, normalized, normalized);
    }
  };
  mountRoots(
    options.readableRoots.filter((root) => !options.writableRoots.includes(root)),
    "--ro-bind-try",
  );
  mountRoots(options.writableRoots, "--bind-try");
  for (const mount of options.fileMounts ?? []) {
    args.push("--ro-bind", posix.normalize(mount.source), posix.normalize(mount.destination));
  }
  for (const mask of options.masks) {
    if (mask.kind === "dir") args.push("--tmpfs", mask.path);
    else args.push("--ro-bind", "/dev/null", mask.path);
  }
  for (const [name, value] of options.env) args.push("--setenv", name, value);
  args.push("--chdir", workspaceBound ? posix.normalize(options.cwd) : workspace, "--", ...options.argv);
  return args;
}
