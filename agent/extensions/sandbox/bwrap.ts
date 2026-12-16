// bwrap.ts — pure helpers for building bubblewrap tool-sandbox arguments.
import { resolve } from "node:path";

export const SAFE_ENV_KEYS = [
  "TERM",
  "COLORTERM",
  "COLORFGBG",
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "NO_COLOR",
  "FORCE_COLOR",
  "TMUX",
  "TMUX_PANE",
  "STY",
  "ZELLIJ",
  "AI_AGENT",
  "PI_CODING_AGENT",
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_PROVIDER",
  "PI_MODEL",
  "PI_REASONING_LEVEL",
  "PI_PACKAGE_DIR",
] as const;

const SAFE_PATH_PREFIXES = [
  "/nix/store/",
  "/run/current-system/",
  "/run/wrappers/",
  "/etc/profiles/per-user/",
  "/nix/var/nix/profiles/",
];

export function safePath(hostPath: string, user: string): string {
  const entries = (hostPath || "")
    .split(":")
    .filter((entry) => entry !== "")
    .filter((entry) => SAFE_PATH_PREFIXES.some((prefix) => entry.startsWith(prefix)));
  const required = [
    "/run/current-system/sw/bin",
    "/run/wrappers/bin",
    `/etc/profiles/per-user/${user}/bin`,
    "/nix/var/nix/profiles/default/bin",
  ];
  return [...new Set([...entries, ...required])].join(":");
}

export interface SafeEnvOptions {
  home: string;
  user: string;
  sourceEnv: NodeJS.ProcessEnv;
}

/** Return only non-secret environment values for the bash sandbox. */
export function buildSafeEnv(options: SafeEnvOptions): [string, string][] {
  const { home, user, sourceEnv } = options;
  const env = new Map<string, string>();
  for (const key of SAFE_ENV_KEYS) {
    const value = sourceEnv[key];
    if (typeof value === "string" && value !== "") env.set(key, value);
  }
  env.set("HOME", home);
  env.set("USER", user);
  env.set("LOGNAME", user);
  env.set("SHELL", "/run/current-system/sw/bin/bash");
  env.set("PATH", safePath(sourceEnv["PATH"] ?? "", user));
  env.set("TMPDIR", "/tmp");
  env.set("XDG_RUNTIME_DIR", "/tmp/pi-runtime");
  if (!env.has("TERM")) env.set("TERM", "xterm-256color");
  if (!env.has("LANG")) env.set("LANG", "C.UTF-8");
  return [...env.entries()].sort(([a], [b]) => a.localeCompare(b));
}

export interface MaskEntry {
  path: string;
  kind: "file" | "dir";
}

export interface FileMountEntry {
  source: string;
  destination: string;
}

export interface SandboxCommandArgsOptions {
  workspace: string;
  cwd: string;
  home: string;
  user: string;
  network: boolean;
  extraReadOnly: readonly string[];
  extraWritable: readonly string[];
  fileMounts?: readonly FileMountEntry[] | undefined;
  masks: readonly MaskEntry[];
  env: readonly (readonly [string, string])[];
  argv: readonly string[];
  hostname?: string;
}

export interface BashSandboxArgsOptions extends Omit<SandboxCommandArgsOptions, "argv" | "hostname"> {
  command: string;
}

export function buildSandboxCommandArgs(options: SandboxCommandArgsOptions): string[] {
  const args: string[] = [
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    "--unshare-user",
    "--unshare-all",
  ];
  if (options.network) args.push("--share-net");
  args.push(
    "--disable-userns",
    "--cap-drop",
    "ALL",
    "--hostname",
    options.hostname ?? "pi-tool",
    "--ro-bind",
    "/nix",
    "/nix",
    "--ro-bind",
    "/etc",
    "/etc",
  );
  for (const p of ["/bin", "/usr", "/lib64", "/sys", "/run/current-system", "/run/wrappers"]) {
    args.push("--ro-bind-try", p, p);
  }
  if (options.network) {
    for (const p of ["/run/systemd/resolve", "/run/nscd"]) args.push("--ro-bind-try", p, p);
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
    "--tmpfs",
    options.home,
    "--bind",
    resolve(options.workspace),
    resolve(options.workspace),
  );
  for (const p of options.extraReadOnly) args.push("--ro-bind-try", resolve(p), resolve(p));
  for (const p of options.extraWritable) args.push("--bind-try", resolve(p), resolve(p));
  for (const mount of options.fileMounts ?? []) {
    args.push("--ro-bind", resolve(mount.source), resolve(mount.destination));
  }
  for (const mask of options.masks) {
    if (mask.kind === "dir") args.push("--tmpfs", mask.path);
    else args.push("--ro-bind", "/dev/null", mask.path);
  }
  for (const [name, value] of options.env) args.push("--setenv", name, value);
  args.push("--chdir", resolve(options.cwd), "--", ...options.argv);
  return args;
}

export function buildBashSandboxArgs(options: BashSandboxArgsOptions): string[] {
  return buildSandboxCommandArgs({
    ...options,
    argv: ["/run/current-system/sw/bin/bash", "-c", options.command],
  });
}
