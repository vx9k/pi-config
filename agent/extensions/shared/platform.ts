// platform.ts — pure cross-platform detection and OS-specific helpers.
//
// Every function takes a `PlatformInfo` and injected lookups, so the Windows,
// macOS, and Linux code paths are testable on any host and no branch depends on
// the host `process.platform` by accident. Runtime bindings (fs access checks,
// PATH lookup) live in `shared/runtime.ts`.
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export type OsName = "windows" | "macos" | "linux" | "wsl" | "bsd" | "other";

export type ShellFamily = "bash" | "zsh" | "sh" | "pwsh" | "powershell" | "cmd";

export interface PlatformInfo {
  /** Raw `process.platform` value. */
  readonly raw: NodeJS.Platform;
  readonly os: OsName;
  readonly arch: string;
  readonly isWindows: boolean;
  readonly isMacOS: boolean;
  readonly isLinux: boolean;
  /** True when running inside Windows Subsystem for Linux (Linux semantics). */
  readonly isWsl: boolean;
  readonly pathSeparator: "/" | "\\";
  /** PATH list delimiter: `;` on Windows, `:` elsewhere. */
  readonly pathDelimiter: ":" | ";";
  readonly caseInsensitive: boolean;
  /** Executable extensions tried in order (Windows PATHEXT; empty elsewhere). */
  readonly exeExtensions: readonly string[];
  readonly home: string;
  readonly tempDir: string;
  readonly env: Record<string, string | undefined>;
}

export interface DetectPlatformOptions {
  platform?: NodeJS.Platform | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  arch?: string | undefined;
  home?: string | undefined;
}

export const DEFAULT_PATHEXT: readonly string[] = [".com", ".exe", ".bat", ".cmd"];

function firstNonEmpty(...values: readonly (string | undefined)[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

function detectWsl(env: Readonly<Record<string, string | undefined>>): boolean {
  if (firstNonEmpty(env["WSL_DISTRO_NAME"], env["WSL_INTEROP"]) !== undefined) return true;
  const version = env["WSLENV"];
  return typeof version === "string" && version !== "";
}

function parsePathext(env: Readonly<Record<string, string | undefined>>): string[] {
  const raw = firstNonEmpty(env["PATHEXT"]);
  if (raw === undefined) return [...DEFAULT_PATHEXT];
  const parsed = raw
    .split(";")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.startsWith(".") && entry.length > 1);
  return parsed.length > 0 ? parsed : [...DEFAULT_PATHEXT];
}

/** Detect the host platform from injected values (defaults to the real host). */
export function detectPlatform(options: DetectPlatformOptions = {}): PlatformInfo {
  const raw = options.platform ?? process.platform;
  const env: Record<string, string | undefined> = options.env ?? process.env;
  const isWindows = raw === "win32";
  const isLinuxHost = raw === "linux";
  const isWsl = isLinuxHost && detectWsl(env);
  const isMacOS = raw === "darwin";
  const os: OsName = isWindows
    ? "windows"
    : isMacOS
      ? "macos"
      : isWsl
        ? "wsl"
        : isLinuxHost
          ? "linux"
          : raw.endsWith("bsd")
            ? "bsd"
            : "other";
  const home =
    firstNonEmpty(
      isWindows ? env["USERPROFILE"] : env["HOME"],
      isWindows ? joinWin(env["HOMEDRIVE"], env["HOMEPATH"]) : undefined,
    ) ??
    options.home ??
    homedir();
  const tempDir =
    firstNonEmpty(
      isWindows ? env["TEMP"] : undefined,
      isWindows ? env["TMP"] : undefined,
      env["TMPDIR"],
      isWindows ? joinWin(env["SystemRoot"], "Temp") : "/tmp",
    ) ?? "/tmp";
  return {
    raw,
    os,
    arch: options.arch ?? process.arch,
    isWindows,
    isMacOS,
    isLinux: isLinuxHost,
    isWsl,
    pathSeparator: isWindows ? "\\" : "/",
    pathDelimiter: isWindows ? ";" : ":",
    caseInsensitive: isWindows || isMacOS,
    exeExtensions: isWindows ? parsePathext(env) : [],
    home,
    tempDir,
    env,
  };
}

function joinWin(base: string | undefined, leaf: string | undefined): string | undefined {
  if (typeof base !== "string" || base === "") return undefined;
  if (typeof leaf !== "string" || leaf === "") return base;
  return `${base.replace(/[\\/]+$/, "")}\\${leaf.replace(/^[\\/]+/, "")}`;
}

function pathApi(info: Pick<PlatformInfo, "isWindows">): typeof posix {
  // win32 and posix expose the same surface, so one code path serves both.
  return info.isWindows ? win32 : posix;
}

/** Split a PATH-like value using the platform delimiter. */
export function splitPathList(value: string, info: Pick<PlatformInfo, "pathDelimiter">): string[] {
  if (value === "") return [];
  return value
    .split(info.pathDelimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

/** Join PATH-like entries using the platform delimiter. */
export function joinPathList(entries: readonly string[], info: Pick<PlatformInfo, "pathDelimiter">): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of entries) {
    if (entry === "" || seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out.join(info.pathDelimiter);
}

const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]|\\\\\?\\|[A-Za-z]:$)/;

/** Is this an absolute path for the given platform? */
export function isAbsolutePath(value: string, info: Pick<PlatformInfo, "isWindows">): boolean {
  if (value === "") return false;
  if (info.isWindows) return WINDOWS_ABSOLUTE.test(value) || value.startsWith("\\\\");
  return value.startsWith("/");
}

/** Strip the Windows extended-length prefix (`\\?\`, `\\.\`) for comparison/spawning. */
export function stripWindowsLongPathPrefix(value: string): string {
  return value
    .replace(/^\\\\\?\\(?:UNC\\)?/, (match) => (match.endsWith("UNC\\") ? "\\\\" : ""))
    .replace(/^\\\\\.\\/, "");
}

/**
 * Normalize a path for comparison only (never for I/O): forward slashes become
 * backslashes on Windows, trailing separators are dropped, and the result is
 * lower-cased on case-insensitive filesystems so a grant cannot be bypassed by
 * changing the case of a segment.
 */
export function normalizePathForCompare(
  value: string,
  info: Pick<PlatformInfo, "isWindows" | "caseInsensitive">,
): string {
  if (value === "") return "";
  if (!info.isWindows) {
    const trimmed = value.length > 1 ? value.replace(/\/+$/, "") : value;
    return info.caseInsensitive ? trimmed.toLowerCase() : trimmed;
  }
  let out = stripWindowsLongPathPrefix(value).replace(/\//g, "\\");
  if (/^[A-Za-z]:$/.test(out)) out += "\\";
  if (out.length > 3) out = out.replace(/\\+$/, "");
  return info.caseInsensitive ? out.toLowerCase() : out;
}

/** True when `candidate` is `root` or lives below it (case-aware per platform). */
export function isInsidePath(
  candidate: string,
  root: string,
  info: Pick<PlatformInfo, "isWindows" | "caseInsensitive" | "pathSeparator">,
): boolean {
  const c = normalizePathForCompare(candidate, info);
  const r = normalizePathForCompare(root, info);
  if (c === "" || r === "") return false;
  if (c === r) return true;
  const sepChar = info.pathSeparator;
  if (r.endsWith(sepChar)) return c.startsWith(r);
  return c.startsWith(`${r}${sepChar}`);
}

/** True when both paths address the same location. */
export function samePath(
  a: string,
  b: string,
  info: Pick<PlatformInfo, "isWindows" | "caseInsensitive" | "pathSeparator">,
): boolean {
  return normalizePathForCompare(a, info) === normalizePathForCompare(b, info);
}

/** Expand `~`, `%VAR%` (Windows) and `$VAR` / `${VAR}` references. */
export function expandEnvVars(
  value: string,
  info: PlatformInfo,
  env: Readonly<Record<string, string | undefined>> = info.env,
): string {
  const withHome =
    value === "~"
      ? info.home
      : value.startsWith("~/") || value.startsWith("~\\")
        ? `${info.home}${info.pathSeparator}${value.slice(2)}`
        : value;
  const withPercent = withHome.replace(/%([A-Za-z_][A-Za-z0-9_()]*?)%/g, (match, name: string) => {
    const resolved = env[name] ?? env[name.toUpperCase()];
    return typeof resolved === "string" && resolved !== "" ? resolved : match;
  });
  return withPercent.replace(
    /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g,
    (match, braced: string | undefined, bare: string | undefined) => {
      const name = braced ?? bare;
      const resolved = name === undefined ? undefined : env[name];
      return typeof resolved === "string" && resolved !== "" ? resolved : match;
    },
  );
}

/** Absolute path for the platform, resolving `~`/env and relative segments. */
export function toAbsolutePath(value: string, info: PlatformInfo, base: string = info.home): string {
  const expanded = expandEnvVars(value, info);
  const api = pathApi(info);
  return api.resolve(base, expanded);
}

/** Convert a Windows path to the MSYS/Cygwin form used by Git Bash (`C:\\a` -> `/c/a`). */
export function toMsysPath(winPath: string): string {
  const normalized = winPath.replace(/\\/g, "/");
  const drive = /^([A-Za-z]):(\/.*)?$/.exec(normalized);
  if (drive) {
    const letter = drive[1]?.toLowerCase() ?? "c";
    return `/${letter}${drive[2] ?? "/"}`;
  }
  const unc = /^\/\/([^/]+)\/(.*)$/.exec(normalized);
  if (unc) return `//${unc[1] ?? ""}/${unc[2] ?? ""}`;
  return normalized;
}

/** Convert a Windows path to the WSL form (`C:\\a` -> `/mnt/c/a`). */
export function toWslPath(winPath: string, mountRoot = "/mnt"): string {
  const normalized = winPath.replace(/\\/g, "/");
  const drive = /^([A-Za-z]):(\/.*)?$/.exec(normalized);
  if (drive) {
    const letter = drive[1]?.toLowerCase() ?? "c";
    return `${mountRoot}/${letter}${drive[2] ?? "/"}`;
  }
  const uncWsl = /^\/\/wsl\$\/([^/]+)\/(.*)$/i.exec(normalized);
  if (uncWsl) return `/${uncWsl[2] ?? ""}`;
  const unc = /^\/\/([^/]+)\/(.*)$/.exec(normalized);
  if (unc) return `/mnt/unc/${unc[1] ?? ""}/${unc[2] ?? ""}`;
  return normalized;
}

function decodeUriPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Convert a `file:` URI to a host path. Unlike `fileURLToPath`, POSIX-style
 * URIs (`file:///home/u/a.ts`) also work on Windows, which is what LSP servers
 * and compilers emit regardless of the host.
 */
export function fileUriToPath(uri: string, info: PlatformInfo): string {
  if (!/^file:/i.test(uri)) throw new Error(`Unsupported non-file URI: ${uri}`);
  let rest = uri.replace(/^file:\/\//i, "").replace(/^file:/i, "");
  rest = rest.replace(/^localhost(?=\/)/i, "");
  if (!rest.startsWith("/")) {
    // UNC: file://server/share/x
    const [host, ...tail] = rest.split("/");
    const suffix = tail.join("/");
    return info.isWindows ? `\\\\${host ?? ""}\\${suffix.replace(/\//g, "\\")}` : `//${host ?? ""}/${suffix}`;
  }
  const decoded = decodeUriPart(rest);
  const drive = /^\/([A-Za-z]):(?:\/|$)/.exec(decoded);
  if (drive && info.isWindows) {
    const letter = (drive[1] ?? "C").toUpperCase();
    const tail = decoded.slice(3);
    return `${letter}:${tail.replace(/\//g, "\\")}`;
  }
  return decoded;
}

function encodeUriPath(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/** Convert a host path to a `file:` URI (drive paths become `file:///C:/...`). */
export function pathToFileUri(path: string, info: PlatformInfo): string {
  if (info.isWindows) {
    const unc = /^\\\\([^\\]+)\\(.*)$/.exec(path);
    if (unc) {
      return `file://${unc[1] ?? ""}/${encodeUriPath((unc[2] ?? "").replace(/\\/g, "/"))}`;
    }
    const drive = /^([A-Za-z]):[\\/]?/.exec(path);
    if (drive) {
      const letter = (drive[1] ?? "C").toUpperCase();
      const tail = path.slice(drive[0].length).replace(/\\/g, "/");
      return `file:///${letter}:/${encodeUriPath(tail)}`;
    }
    const rooted = path.replace(/\\/g, "/");
    return `file:///${encodeUriPath(rooted.replace(/^\//, ""))}`;
  }
  return `file://${encodeUriPath(path.startsWith("/") ? path : `/${path}`)}`;
}

const WINDOWS_RESERVED = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

/** Windows device names cannot be created as files, even with an extension. */
export function isWindowsReservedName(segment: string): boolean {
  const base = segment.split(".")[0] ?? segment;
  return WINDOWS_RESERVED.has(base.trim().toLowerCase());
}

/** A `:` after the drive letter in a Windows path opens an alternate data stream. */
export function windowsAlternateDataStream(path: string): string | undefined {
  const body = stripWindowsLongPathPrefix(path).replace(/^[A-Za-z]:/, "");
  const index = body.indexOf(":");
  if (index === -1) return undefined;
  return body.slice(index + 1) || undefined;
}

/** Windows strips trailing dots/spaces from names, so they alias another file. */
export function hasWindowsTrailingAlias(segment: string): boolean {
  return /[ .]$/.test(segment);
}

const SECRET_ENV_PATTERN =
  /(?:^|_)(?:API[_-]?KEY|APIKEY|ACCESS[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|PRIVATE[_-]?KEY|AUTH|SESSION[_-]?KEY|COOKIE|BEARER)(?:_|$)/i;

const SECRET_ENV_EXACT = new Set([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AZURE_CLIENT_SECRET",
  "DATABASE_URL",
  "SSH_AUTH_SOCK",
  "DOCKER_AUTH_CONFIG",
  "NPM_TOKEN",
  "PYPI_TOKEN",
  "CARGO_REGISTRY_TOKEN",
]);

/** Is this environment variable name a credential we never forward? */
export function isSecretEnvKey(name: string): boolean {
  if (SECRET_ENV_EXACT.has(name)) return true;
  return SECRET_ENV_PATTERN.test(name);
}

/** Environment keys that are safe to forward into a sandboxed child process. */
export function safeEnvKeys(info: PlatformInfo): string[] {
  const shared = [
    "TERM",
    "COLORTERM",
    "COLORFGBG",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "NO_COLOR",
    "FORCE_COLOR",
    "CLICOLOR",
    "CLICOLOR_FORCE",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "LC_MESSAGES",
    "TZ",
    "AI_AGENT",
    "PI_CODING_AGENT",
    "PI_SESSION_ID",
    "PI_SESSION_FILE",
    "PI_PROVIDER",
    "PI_MODEL",
    "PI_REASONING_LEVEL",
    "PI_PACKAGE_DIR",
    "PI_CODING_AGENT_DIR",
  ];
  if (info.isWindows) {
    return [
      ...shared,
      "SystemRoot",
      "SystemDrive",
      "windir",
      "COMSPEC",
      "PATHEXT",
      "PROCESSOR_ARCHITECTURE",
      "OS",
      "USERNAME",
      "USERDOMAIN",
      "USERPROFILE",
      "HOMEDRIVE",
      "HOMEPATH",
      "APPDATA",
      "LOCALAPPDATA",
      "PROGRAMDATA",
      "PROGRAMFILES",
      "PROGRAMFILES(X86)",
      "PROGRAMW6432",
      "TEMP",
      "TMP",
      "PSModulePath",
      "POWERSHELL_TELEMETRY_OPTOUT",
      "DOTNET_CLI_TELEMETRY_OPTOUT",
      "DOTNET_NOLOGO",
      "WT_SESSION",
      "WT_PROFILE_ID",
      "WindowsTerminalVersion",
    ];
  }
  return [
    ...shared,
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TMPDIR",
    "XDG_RUNTIME_DIR",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "TMUX",
    "TMUX_PANE",
    "STY",
    "ZELLIJ",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "DBUS_SESSION_BUS_ADDRESS",
  ];
}

export interface SandboxEnvOptions {
  info: PlatformInfo;
  user: string;
  home: string;
  tempDir: string;
  sourceEnv: Readonly<Record<string, string | undefined>>;
  /** Values always applied after filtering (PATH, shell, proxy, ...). */
  overrides?: Record<string, string> | undefined;
  /** Extra names to forward even when they look non-standard. */
  forward?: readonly string[] | undefined;
}

/**
 * Build the environment for a sandboxed child: an allowlist of non-secret keys,
 * platform-appropriate HOME/USER/PATH/TEMP, and no inherited credentials.
 */
export function buildSandboxEnv(options: SandboxEnvOptions): [string, string][] {
  const { info, sourceEnv } = options;
  const env = new Map<string, string>();
  const allowed = new Set([...safeEnvKeys(info), ...(options.forward ?? [])]);
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (!allowed.has(key) && !allowed.has(key.toUpperCase())) continue;
    if (isSecretEnvKey(key)) continue;
    if (typeof value === "string" && value !== "") env.set(key, value);
  }
  const pathKey = info.isWindows ? "Path" : "PATH";
  for (const key of [...env.keys()]) {
    if (key.toLowerCase() === "path") env.delete(key);
  }
  if (info.isWindows) {
    env.set("USERPROFILE", options.home);
    env.set("USERNAME", options.user);
    env.set("TEMP", options.tempDir);
    env.set("TMP", options.tempDir);
    env.set("COMSPEC", options.overrides?.["COMSPEC"] ?? sourceEnv["COMSPEC"] ?? "C:\\Windows\\System32\\cmd.exe");
  } else {
    env.set("HOME", options.home);
    env.set("USER", options.user);
    env.set("LOGNAME", options.user);
    env.set("SHELL", options.overrides?.["SHELL"] ?? sourceEnv["SHELL"] ?? "/bin/sh");
    env.set("TMPDIR", options.tempDir);
  }
  env.set(info.isWindows ? "Path" : "PATH", options.overrides?.[pathKey] ?? sourceEnv[pathKey] ?? "");
  for (const [key, value] of Object.entries(options.overrides ?? {})) {
    if (value !== "") env.set(key, value);
  }
  for (const key of [...env.keys()]) {
    if (isSecretEnvKey(key)) env.delete(key);
  }
  return [...env.entries()].sort(([a], [b]) => a.localeCompare(b));
}

// --- executable resolution -------------------------------------------------

export interface ExecutableLookup {
  exists: (path: string) => boolean;
  isExecutable: (path: string) => boolean;
  isDirectory: (path: string) => boolean;
}

export interface ResolvedExecutable {
  path: string;
  /** Lower-cased extension, `.exe`/`.cmd`/…, or `""` on POSIX. */
  extension: string;
  /** Script shims (`.cmd`/`.bat`) need `cmd.exe` on Windows. */
  script: boolean;
}

export interface ResolveExecutableOptions {
  extraDirs?: readonly string[] | undefined;
  /** Environment whose PATH is searched (defaults to the platform env). */
  env?: Readonly<Record<string, string | undefined>> | undefined;
  /**
   * Last-resort probe for executables the filesystem cannot see (Windows Store
   * app aliases under the ACL-locked `WindowsApps` directory). Returns a bare
   * command name when the executable actually runs.
   */
  probe?: ((name: string) => string | undefined) | undefined;
}

function executableCandidates(name: string, info: PlatformInfo): string[] {
  if (!info.isWindows) return [name];
  const lower = name.toLowerCase();
  const hasKnownExt = info.exeExtensions.some((ext) => lower.endsWith(ext));
  if (hasKnownExt) return [name];
  // PATHEXT first: npm/pnpm/tsc ship an extensionless POSIX shim next to
  // npm.cmd, and Windows cannot execute the shim.
  return [...info.exeExtensions.map((ext) => `${name}${ext}`), name];
}

/**
 * Resolve a command name to an absolute executable path the way the platform
 * shell would: PATH splitting, PATHEXT expansion, and explicit paths.
 */
export function resolveExecutable(
  name: string,
  info: PlatformInfo,
  lookup: ExecutableLookup,
  options: ResolveExecutableOptions = {},
): ResolvedExecutable | undefined {
  const raw = expandEnvVars(name.trim(), info, options.env ?? info.env);
  if (raw === "") return undefined;
  const candidates = executableCandidates(raw, info);
  const check = (candidate: string): ResolvedExecutable | undefined => {
    if (!lookup.exists(candidate) || lookup.isDirectory(candidate)) return undefined;
    if (!lookup.isExecutable(candidate)) return undefined;
    const extension = info.isWindows ? (/\.[^.\\/]+$/.exec(candidate)?.[0] ?? "").toLowerCase() : "";
    return { path: candidate, extension, script: extension === ".cmd" || extension === ".bat" };
  };

  if (raw.includes("/") || raw.includes("\\") || isAbsolutePath(raw, info)) {
    const absolute = toAbsolutePath(raw, info, info.isWindows ? info.home : "/");
    for (const candidate of executableCandidates(absolute, info)) {
      const hit = check(candidate);
      if (hit) return hit;
    }
    return undefined;
  }

  const dirs = [
    ...(options.extraDirs ?? []),
    ...splitPathList(
      options.env?.["PATH"] ?? options.env?.["Path"] ?? info.env["PATH"] ?? info.env["Path"] ?? "",
      info,
    ),
  ];
  for (const dir of dirs) {
    const base = isAbsolutePath(dir, info) ? dir : toAbsolutePath(dir, info, info.home);
    for (const candidateName of candidates) {
      const candidate = info.isWindows ? win32.join(base, candidateName) : posix.join(base, candidateName);
      const hit = check(candidate);
      if (hit) return hit;
    }
  }
  if (options.probe !== undefined) {
    const probed = options.probe(raw);
    if (probed !== undefined && probed !== "") {
      const extension = info.isWindows ? (/\.[^.\\/]+$/.exec(probed)?.[0] ?? "").toLowerCase() : "";
      return { path: probed, extension, script: extension === ".cmd" || extension === ".bat" };
    }
  }
  return undefined;
}

export interface ProcessLaunch {
  file: string;
  args: string[];
  /** True when the command is run through `cmd.exe` because it is a `.cmd`/`.bat` shim. */
  shell: boolean;
  /**
   * Pass `windowsVerbatimArguments` to `spawn`: Node would otherwise escape the
   * quotes of a `cmd.exe /s /c "..."` command line and cmd.exe would treat the
   * whole line as one file name.
   */
  verbatim: boolean;
  /** Resolved path of the requested command, when found. */
  resolved?: string | undefined;
}

/**
 * Turn argv into something `spawn()` can run on this platform. On Windows,
 * `.cmd`/`.bat` shims (`npm.cmd`, `tsc.cmd`, `pyright-langserver.cmd`) cannot be
 * spawned directly, so they are wrapped in `cmd.exe /d /s /c`.
 */
export function planProcessLaunch(
  argv: readonly string[],
  info: PlatformInfo,
  lookup: ExecutableLookup,
  options: ResolveExecutableOptions = {},
): ProcessLaunch {
  const [requested, ...rest] = argv;
  if (requested === undefined || requested === "") {
    throw new Error("Cannot spawn an empty command");
  }
  const resolved = resolveExecutable(requested, info, lookup, options);
  const executable = resolved?.path ?? requested;
  if (info.isWindows && resolved?.script === true) {
    const comspec = info.env["COMSPEC"] ?? "C:\\Windows\\System32\\cmd.exe";
    return {
      file: comspec,
      args: ["/d", "/s", "/c", `"${[executable, ...rest].map(quoteCmdArg).join(" ")}"`],
      shell: true,
      verbatim: true,
      resolved: executable,
    };
  }
  return { file: executable, args: [...rest], shell: false, verbatim: false, resolved: resolved?.path };
}

// --- quoting ---------------------------------------------------------------

/** POSIX single-quote quoting. */
export function quotePosixArg(value: string): string {
  if (/^[A-Za-z0-9_./@%+=,:-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** PowerShell single-quote quoting (also safe for `pwsh -Command`). */
export function quotePowerShellArg(value: string): string {
  if (/^[A-Za-z0-9_./\\@%+=,:-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "''")}'`;
}

/** cmd.exe argument quoting for a single token. */
export function quoteCmdArg(value: string): string {
  if (value === "") return '""';
  if (!/[\s"&|<>^()%!]/.test(value)) return value;
  return `"${value.replace(/"/g, '\\"')}"`;
}

const QUOTERS: Record<ShellFamily, (value: string) => string> = {
  bash: quotePosixArg,
  zsh: quotePosixArg,
  sh: quotePosixArg,
  pwsh: quotePowerShellArg,
  powershell: quotePowerShellArg,
  cmd: quoteCmdArg,
};

/** Quote a single argument for the given shell family. */
export function quoteForShell(family: ShellFamily, value: string): string {
  return QUOTERS[family](value);
}

/** Quote an argv list for the given shell family (`|`/`&&` pipelines stay literal). */
export function quoteArgvForShell(family: ShellFamily, argv: readonly string[]): string {
  return argv.map((arg) => quoteForShell(family, arg)).join(" ");
}

// --- shells ----------------------------------------------------------------

export interface ShellChoice {
  family: ShellFamily;
  path: string;
}

export const SHELL_ORDER: readonly ShellFamily[] = ["bash", "zsh", "pwsh", "powershell", "cmd", "sh"];

/** Candidate executable names for a shell family, most preferred first. */
export function shellCandidates(family: ShellFamily, info: PlatformInfo): string[] {
  switch (family) {
    case "bash":
      return info.isWindows ? ["bash.exe", "bash"] : ["bash"];
    case "zsh":
      return ["zsh"];
    case "pwsh":
      return info.isWindows ? ["pwsh.exe", "pwsh"] : ["pwsh"];
    case "powershell":
      return info.isWindows ? ["powershell.exe", "powershell"] : ["powershell"];
    case "cmd":
      return info.isWindows ? ["cmd.exe", "cmd"] : ["cmd"];
    case "sh":
      return ["sh", "/bin/sh"];
    default:
      return ["sh"];
  }
}

/** Absolute install locations checked after PATH (Windows installers often skip PATH). */
export function shellInstallPaths(family: ShellFamily, info: PlatformInfo): string[] {
  if (!info.isWindows) return [];
  const programFiles = info.env["ProgramFiles"] ?? "C:\\Program Files";
  const programFilesX86 = info.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
  const systemRoot = info.env["SystemRoot"] ?? "C:\\Windows";
  switch (family) {
    case "pwsh":
      return [
        win32.join(programFiles, "PowerShell\\7\\pwsh.exe"),
        win32.join(programFiles, "PowerShell\\7-preview\\pwsh.exe"),
      ];
    case "powershell":
      return [win32.join(systemRoot, "System32\\WindowsPowerShell\\v1.0\\powershell.exe")];
    case "bash":
      return [win32.join(programFiles, "Git\\bin\\bash.exe"), win32.join(programFilesX86, "Git\\bin\\bash.exe")];
    case "cmd":
      return [win32.join(systemRoot, "System32\\cmd.exe")];
    default:
      return [];
  }
}

/** Locate the first available shell from a preferred order. */
export function findShell(
  info: PlatformInfo,
  lookup: ExecutableLookup,
  options: ResolveExecutableOptions & { prefer?: readonly ShellFamily[] | undefined; path?: string | undefined } = {},
): ShellChoice | undefined {
  if (options.path !== undefined && options.path !== "") {
    const family = shellFamilyForPath(options.path, info);
    return { family, path: options.path };
  }
  const order = options.prefer ?? defaultShellOrder(info);
  for (const family of order) {
    for (const candidate of shellCandidates(family, info)) {
      const resolved = resolveExecutable(candidate, info, lookup, options);
      if (resolved) return { family, path: resolved.path };
    }
    for (const absolute of shellInstallPaths(family, info)) {
      const resolved = resolveExecutable(absolute, info, lookup, options);
      if (resolved) return { family, path: resolved.path };
    }
  }
  return undefined;
}

function shellFamilyForPath(path: string, info: PlatformInfo): ShellFamily {
  const base = (info.isWindows ? win32.basename(path) : posix.basename(path)).toLowerCase();
  if (base.startsWith("pwsh")) return "pwsh";
  if (base.startsWith("powershell")) return "powershell";
  if (base === "cmd.exe" || base === "cmd") return "cmd";
  if (base.startsWith("zsh")) return "zsh";
  if (base.startsWith("bash")) return "bash";
  return "sh";
}

/**
 * Shell preference for a platform. The `bash` tool contract requires a POSIX
 * shell, so Windows prefers Git Bash (what pi itself uses) and only falls back
 * to PowerShell/cmd when no bash is installed.
 */
export function defaultShellOrder(info: PlatformInfo): ShellFamily[] {
  if (info.isWindows) return ["bash", "pwsh", "powershell", "cmd"];
  return ["bash", "zsh", "sh"];
}

/** argv that runs `command` through the chosen shell. */
export function shellInvocation(shell: ShellChoice, command: string, _info: PlatformInfo): string[] {
  switch (shell.family) {
    case "pwsh":
    case "powershell":
      return [
        shell.path,
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        command,
      ];
    case "cmd":
      return [shell.path, "/d", "/s", "/c", command];
    case "bash":
    case "zsh":
      return [shell.path, "-c", command];
    default:
      return [shell.path, "-c", command];
  }
}

// --- process control -------------------------------------------------------

export interface KillPlan {
  file: string;
  args: string[];
}

/**
 * Platform command that terminates a process tree. POSIX uses the negative
 * process-group id through `process.kill`; Windows needs `taskkill /T /F`.
 */
export function killTreePlan(pid: number, info: PlatformInfo): KillPlan | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (info.isWindows) {
    return { file: "taskkill.exe", args: ["/PID", String(pid), "/T", "/F"] };
  }
  return { file: "kill", args: ["-TERM", String(pid)] };
}

/** Graceful-then-forced kill commands, in order, for a process tree. */
export function killTreeSteps(pid: number, info: PlatformInfo, graceMs: number): KillPlan[] {
  if (!Number.isInteger(pid) || pid <= 0) return [];
  if (info.isWindows) {
    const steps: KillPlan[] = [];
    if (graceMs > 0) steps.push({ file: "taskkill.exe", args: ["/PID", String(pid), "/T"] });
    steps.push({ file: "taskkill.exe", args: ["/PID", String(pid), "/T", "/F"] });
    return steps;
  }
  return [
    { file: "kill", args: ["-TERM", String(pid)] },
    { file: "kill", args: ["-KILL", String(pid)] },
  ];
}

// --- runtime roots ---------------------------------------------------------

export interface SystemRootOptions {
  /** Directory holding the running Node binary (read-only mounts need it). */
  nodeDir?: string | undefined;
  /** Extra roots such as the bundled `agent/bin` directory. */
  extra?: readonly string[] | undefined;
}

/**
 * Host paths a sandboxed process must be able to read to run programs at all
 * (interpreters, system libraries, package managers). These are read-only
 * runtime roots, not user data: user paths come from permission grants.
 */
export function systemReadRoots(info: PlatformInfo, options: SystemRootOptions = {}): string[] {
  const roots: string[] = [];
  const add = (value: string | undefined) => {
    if (typeof value === "string" && value !== "" && !roots.some((root) => samePath(root, value, info))) {
      roots.push(value);
    }
  };
  if (info.isWindows) {
    // Runtime roots only: no drive roots and no whole-profile directories, so a
    // PATH filter built from these cannot accidentally allow everything on C:.
    add(info.env["SystemRoot"]);
    add(info.env["windir"]);
    add(info.env["ProgramFiles"]);
    add(info.env["ProgramFiles(x86)"]);
    add(info.env["ProgramW6432"]);
    add(info.env["ProgramData"]);
    add(joinWin(info.env["LOCALAPPDATA"], "Programs"));
    add(joinWin(info.env["LOCALAPPDATA"], "Microsoft\\WindowsApps"));
    add(joinWin(info.env["APPDATA"], "npm"));
    add(info.env["USERPROFILE"] ? joinWin(info.env["USERPROFILE"], ".bun") : undefined);
    add(info.env["USERPROFILE"] ? joinWin(info.env["USERPROFILE"], ".cargo\\bin") : undefined);
    add(info.env["USERPROFILE"] ? joinWin(info.env["USERPROFILE"], ".deno\\bin") : undefined);
  } else if (info.isMacOS) {
    for (const root of [
      "/usr",
      "/bin",
      "/sbin",
      "/System",
      "/Library",
      "/Applications",
      "/private/etc",
      "/private/var",
      "/private/tmp",
      "/opt",
      "/etc",
      "/tmp",
      "/var",
    ]) {
      add(root);
    }
    add("/opt/homebrew");
    add("/usr/local");
  } else {
    for (const root of [
      "/nix",
      "/usr",
      "/bin",
      "/sbin",
      "/lib",
      "/lib32",
      "/lib64",
      "/etc",
      "/opt",
      "/tmp",
      "/var/tmp",
      "/dev",
      "/proc",
      "/sys",
      "/run/current-system",
      "/run/wrappers",
      "/run/systemd/resolve",
      "/run/nscd",
    ]) {
      add(root);
    }
  }
  add(options.nodeDir);
  for (const root of options.extra ?? []) add(root);
  return roots;
}

export interface SecretPathOptions {
  agentDir: string;
  home: string;
}

/**
 * Credential locations that file tools must never read or write, even with an
 * explicit grant. `agentDir` paths cover pi's own secrets.
 */
export function protectedSecretPaths(info: PlatformInfo, options: SecretPathOptions): string[] {
  const paths = [
    posixOrWinJoin(info, options.agentDir, "auth.json"),
    posixOrWinJoin(info, options.agentDir, "models-store.json"),
    posixOrWinJoin(info, options.agentDir, "trust.json"),
    posixOrWinJoin(info, options.agentDir, "mcp-auth.json"),
    posixOrWinJoin(info, options.agentDir, "sessions"),
    posixOrWinJoin(info, options.agentDir, "memory"),
    posixOrWinJoin(info, options.agentDir, "permissions-state.json"),
    posixOrWinJoin(info, options.agentDir, "git"),
  ];
  if (info.isWindows) {
    paths.push(
      posixOrWinJoin(info, options.home, ".ssh"),
      posixOrWinJoin(info, options.home, ".aws"),
      posixOrWinJoin(info, options.home, ".azure"),
      posixOrWinJoin(info, options.home, ".kube"),
      posixOrWinJoin(info, options.home, ".docker\\config.json"),
      posixOrWinJoin(info, options.home, ".git-credentials"),
      posixOrWinJoin(info, options.home, ".netrc"),
      posixOrWinJoin(info, options.home, "AppData\\Roaming\\gh\\hosts.yml"),
      posixOrWinJoin(info, options.home, "AppData\\Roaming\\gcloud"),
      posixOrWinJoin(info, options.home, "AppData\\Roaming\\npmrc"),
      posixOrWinJoin(info, options.home, "AppData\\Roaming\\npm\\etc\\npmrc"),
    );
  } else {
    paths.push(
      posixOrWinJoin(info, options.home, ".ssh"),
      posixOrWinJoin(info, options.home, ".aws"),
      posixOrWinJoin(info, options.home, ".azure"),
      posixOrWinJoin(info, options.home, ".kube"),
      posixOrWinJoin(info, options.home, ".docker/config.json"),
      posixOrWinJoin(info, options.home, ".git-credentials"),
      posixOrWinJoin(info, options.home, ".netrc"),
      posixOrWinJoin(info, options.home, ".config/gh/hosts.yml"),
      posixOrWinJoin(info, options.home, ".config/gcloud"),
      posixOrWinJoin(info, options.home, ".npmrc"),
      posixOrWinJoin(info, options.home, ".config/npm"),
      posixOrWinJoin(info, options.home, ".gnupg"),
      posixOrWinJoin(info, options.home, ".password-store"),
    );
    if (info.isMacOS) {
      paths.push(
        posixOrWinJoin(info, options.home, "Library/Keychains"),
        posixOrWinJoin(info, options.home, "Library/Application Support/gh"),
      );
    }
  }
  return paths;
}

function posixOrWinJoin(info: Pick<PlatformInfo, "isWindows">, base: string, leaf: string): string {
  return info.isWindows ? win32.join(base, leaf.replace(/\//g, "\\")) : posix.join(base, leaf.replace(/\\/g, "/"));
}

// --- capabilities ----------------------------------------------------------

export type SandboxBackendId = "bwrap" | "seatbelt" | "windows" | "none";

export interface PlatformCapabilities {
  platform: OsName;
  arch: string;
  backend: SandboxBackendId;
  shell: ShellChoice | undefined;
  powershell: string | undefined;
  pwsh: string | undefined;
  bash: string | undefined;
  gitBash: string | undefined;
  cmd: string | undefined;
  node: string | undefined;
  git: string | undefined;
  gh: string | undefined;
  wsl: string | undefined;
  bwrap: string | undefined;
  sandboxExec: string | undefined;
  systemdRun: string | undefined;
  terminal: "windows-terminal" | "vscode" | "wezterm" | "mintty" | "conhost" | "unknown";
  clipboard: "windows" | "macos" | "wayland" | "xclip" | "xsel" | "none";
  opener: string | undefined;
}

function firstResolved(
  names: readonly string[],
  info: PlatformInfo,
  lookup: ExecutableLookup,
  options: ResolveExecutableOptions,
): string | undefined {
  for (const name of names) {
    const resolved = resolveExecutable(name, info, lookup, options);
    if (resolved) return resolved.path;
  }
  return undefined;
}

/** Detect shells, sandbox binaries, and desktop integrations for the host. */
export function detectCapabilities(
  info: PlatformInfo,
  lookup: ExecutableLookup,
  options: ResolveExecutableOptions & { shellPath?: string | undefined } = {},
): PlatformCapabilities {
  const bash = firstResolved(
    [...(info.isWindows ? ["bash.exe", "bash"] : ["bash"]), ...shellInstallPaths("bash", info)],
    info,
    lookup,
    options,
  );
  const gitBash = info.isWindows
    ? firstResolved(
        [
          `${info.env["ProgramFiles"] ?? "C:\\Program Files"}\\Git\\bin\\bash.exe`,
          `${info.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)"}\\Git\\bin\\bash.exe`,
        ],
        info,
        lookup,
        options,
      )
    : undefined;
  const pwsh = firstResolved(["pwsh.exe", "pwsh", ...shellInstallPaths("pwsh", info)], info, lookup, options);
  const powershell = info.isWindows
    ? firstResolved(
        [
          "powershell.exe",
          `${info.env["SystemRoot"] ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
        ],
        info,
        lookup,
        options,
      )
    : undefined;
  const cmd = info.isWindows
    ? firstResolved(["cmd.exe", "cmd", ...shellInstallPaths("cmd", info)], info, lookup, options)
    : undefined;
  const wsl = info.isWindows ? firstResolved(["wsl.exe", "wsl"], info, lookup, options) : undefined;
  const bwrap = info.isLinux ? firstResolved(["bwrap"], info, lookup, options) : undefined;
  const sandboxExec = info.isMacOS ? firstResolved(["sandbox-exec"], info, lookup, options) : undefined;
  const systemdRun = info.isLinux ? firstResolved(["systemd-run"], info, lookup, options) : undefined;
  const opener = info.isWindows
    ? firstResolved(["explorer.exe"], info, lookup, options)
    : info.isMacOS
      ? firstResolved(["open"], info, lookup, options)
      : firstResolved(["xdg-open"], info, lookup, options);
  const clipboard = info.isWindows
    ? "windows"
    : info.isMacOS
      ? "macos"
      : firstResolved(["wl-copy"], info, lookup, options) !== undefined
        ? "wayland"
        : firstResolved(["xclip"], info, lookup, options) !== undefined
          ? "xclip"
          : firstResolved(["xsel"], info, lookup, options) !== undefined
            ? "xsel"
            : "none";
  const backend: SandboxBackendId = info.isWindows
    ? "windows"
    : info.isMacOS
      ? sandboxExec !== undefined
        ? "seatbelt"
        : "none"
      : bwrap !== undefined
        ? "bwrap"
        : "none";
  const term = (info.env["TERM_PROGRAM"] ?? "").toLowerCase();
  const terminal: PlatformCapabilities["terminal"] = term.includes("windows_terminal")
    ? "windows-terminal"
    : term.includes("vscode")
      ? "vscode"
      : term.includes("wezterm")
        ? "wezterm"
        : info.env["WT_SESSION"] !== undefined
          ? "windows-terminal"
          : info.env["MINTTY_SHORTCUT"] !== undefined || term.includes("mintty")
            ? "mintty"
            : info.isWindows
              ? "conhost"
              : "unknown";
  return {
    platform: info.os,
    arch: info.arch,
    backend,
    shell: findShell(info, lookup, {
      ...options,
      ...(options.shellPath !== undefined ? { path: options.shellPath } : {}),
    }),
    powershell,
    pwsh,
    bash: bash ?? gitBash,
    gitBash,
    cmd,
    node: firstResolved(["node.exe", "node"], info, lookup, options),
    git: firstResolved(["git.exe", "git"], info, lookup, options),
    gh: firstResolved(["gh.exe", "gh"], info, lookup, options),
    wsl,
    bwrap,
    sandboxExec,
    systemdRun,
    terminal,
    clipboard,
    opener,
  };
}
