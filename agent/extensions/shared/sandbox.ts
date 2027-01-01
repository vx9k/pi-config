// shared/sandbox.ts — shared sandboxed process/path runtime for every
// process-spawning extension (bash, git/gh/checks, LSP, search backends).
//
// The backend is chosen from the host platform:
//   • Linux   → bubblewrap (`bwrap`), optionally in a systemd user scope
//   • macOS   → Seatbelt (`sandbox-exec -p <profile>`)
//   • Windows → policy mode (cleared env, private temp, trust gate) or WSL
//
// User paths come from the permission policy, not from a static allowlist: a
// fresh config grants nothing and the workspace is only mounted after its
// folder is trusted. Pure Node (no pi imports) so node --test can import it.
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { realpath } from "node:fs/promises";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBwrapArgs, type MaskEntry } from "../sandbox/bwrap.ts";
import { SEATBELT_RUNTIME_ROOTS, buildSeatbeltArgs, buildSeatbeltProfile } from "../sandbox/seatbelt.ts";
import { buildWslLaunch } from "../sandbox/wsl.ts";
import { loadSandboxConfig, type SandboxConfig } from "../sandbox/config.ts";
import { createPathPolicy, type RequestAccess, type SandboxPathPolicy } from "../sandbox/guard.ts";
import { PermissionStore, parsePermissionState, parsePermissionStateText } from "./permissions.ts";
import {
  buildSandboxEnv,
  detectCapabilities,
  findShell,
  isInsidePath,
  planProcessLaunch,
  protectedSecretPaths,
  samePath,
  shellInvocation,
  systemReadRoots,
  toAbsolutePath,
  type PlatformCapabilities,
  type PlatformInfo,
  type ShellChoice,
  type ShellFamily,
} from "./platform.ts";
import {
  bundledBinDirs,
  currentUser,
  fsLookup,
  hostPlatform,
  hostShell,
  probeHostExecutable,
  resolveHostExecutable,
} from "./runtime.ts";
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
import { planToolchains, type ToolchainPlan } from "./toolchains.ts";

export { currentUser, hostPlatform };

export type SandboxBackend = "bwrap" | "seatbelt" | "windows" | "wsl" | "none";

export interface SandboxRuntime {
  config: SandboxConfig;
  policy: SandboxPathPolicy;
  workspace: string;
  home: string;
  user: string;
  platform: PlatformInfo;
  capabilities: PlatformCapabilities;
}

export interface SandboxRuntimeOptions {
  permissions?: PermissionStore | undefined;
  requestAccess?: RequestAccess | undefined;
  platform?: PlatformInfo | undefined;
}

const permissionsStateFile = "permissions-state.json";

// The sandbox extension owns the live runtime (session grants + permission
// prompts). Other extensions ask for a runtime and get this one when it covers
// their workspace, so a session-only trust decision applies everywhere.
//
// pi loads every extension with `moduleCache: false` (see the host loader), so
// each extension gets its own copy of this module. A module-local binding would
// never reach devtools/lsp: they would rebuild a runtime from the persisted
// store alone and mount a workspace the sandbox extension had already trusted
// for this session. Keep the slot process-wide, like the status bridges in
// `bridge.ts`.
const ACTIVE_RUNTIME_KEY = Symbol.for("pi.sandbox.active-runtime");

/** Register the live runtime owned by the sandbox extension. */
export function setActiveSandboxRuntime(runtime: SandboxRuntime | undefined): void {
  Reflect.set(globalThis, ACTIVE_RUNTIME_KEY, runtime);
}

/** The live runtime for a workspace, when one has been registered. */
export function activeSandboxRuntime(workspace?: string): SandboxRuntime | undefined {
  const active = Reflect.get(globalThis, ACTIVE_RUNTIME_KEY) as SandboxRuntime | undefined;
  if (active === undefined) return undefined;
  if (workspace === undefined) return active;
  return samePath(active.workspace, workspace, active.platform) ? active : undefined;
}

/** Read the persisted grants for previews by tools that have no UI. */
export function loadPermissionStore(agentDir: string, platform: PlatformInfo, config: SandboxConfig): PermissionStore {
  const protectedPaths = [
    ...protectedSecretPaths(platform, { agentDir, home: platform.home }),
    ...config.files.denyPaths.map((path) => expandConfiguredPath(path, platform.home, platform)),
  ];
  let state = parsePermissionState(undefined);
  try {
    state = parsePermissionStateText(readFileSync(join(agentDir, permissionsStateFile), "utf8"));
  } catch {
    // No saved grants yet: deny-by-default.
  }
  return new PermissionStore(
    {
      platform: {
        isWindows: platform.isWindows,
        caseInsensitive: platform.caseInsensitive,
        pathSeparator: platform.pathSeparator,
      },
      home: platform.home,
      protectedPaths,
      forbiddenRoots: [toAbsolutePath("/", platform, "/")],
      maxGrants: config.permissions.maxGrants,
    },
    state,
  );
}

/** Expand `~`, `$VAR`, and `%VAR%` and resolve to an absolute host path. */
export function expandConfiguredPath(raw: string, home = homedir(), platform: PlatformInfo = hostPlatform()): string {
  const withHome = raw.startsWith("~") ? `${home}${raw.slice(1)}` : raw;
  const expanded = withHome.replace(/%([A-Za-z_][A-Za-z0-9_()]*?)%/g, (match, name: string) => {
    const value = platform.env[name] ?? platform.env[name.toUpperCase()];
    return value ? value : match;
  });
  return toAbsolutePath(expanded, platform, home);
}

/**
 * Per-process sandbox home under `<tmpdir>/pi`, shared by every extension copy.
 *
 * `moduleCache: false` means each extension has its own copy of this module, so
 * the directory lives in a `globalThis` slot: two copies must not create two
 * homes (and two cleanup handlers). `mkdtemp` uses mode 0700; the directory is
 * removed on `session_shutdown` (quit) and as a `process.exit` backstop.
 */
const SESSION_HOME_KEY = Symbol.for("pi.sandbox.session-home");

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Remove session homes left behind by crashed or SIGKILLed pi processes. */
function pruneStaleSessionHomes(parent: string): void {
  let entries: string[];
  try {
    entries = readdirSync(parent);
  } catch {
    return;
  }
  for (const name of entries) {
    const match = /^sandbox-(\d+)-/.exec(name);
    if (match === null) continue;
    const pid = Number.parseInt(match[1] ?? "", 10);
    if (!Number.isFinite(pid) || pidAlive(pid)) continue;
    try {
      rmSync(join(parent, name), { recursive: true, force: true });
    } catch {
      // Another process may still be cleaning it up.
    }
  }
}

/**
 * Shared parent for session homes. `/tmp/pi` is predictable, so refuse a
 * pre-created symlink/foreign directory (a local attacker could otherwise
 * redirect every cache write) and fall back to a private mkdtemp parent.
 */
function sessionHomeParent(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const shared = join(tmpdir(), "pi");
  try {
    mkdirSync(shared, { recursive: true, mode: 0o700 });
    const stat = lstatSync(shared);
    if (stat.isDirectory() && !stat.isSymbolicLink() && (uid === undefined || stat.uid === uid)) {
      try {
        chmodSync(shared, 0o700);
      } catch {
        // Best effort; the directory is already ours.
      }
      return shared;
    }
  } catch {
    // Fall through to a private parent below.
  }
  return mkdtempSync(join(tmpdir(), "pi-session-"));
}

/** Clone the per-process session home, creating it on first use. */
export function sessionSandboxHome(): string {
  const existing: unknown = Reflect.get(globalThis, SESSION_HOME_KEY);
  if (typeof existing === "string") return existing;
  const parent = sessionHomeParent();
  pruneStaleSessionHomes(parent);
  const dir = mkdtempSync(join(parent, `sandbox-${String(process.pid)}-`));
  Reflect.set(globalThis, SESSION_HOME_KEY, dir);
  process.once("exit", () => {
    removeSessionSandboxHome();
  });
  return dir;
}

/** Delete the session home (idempotent; called on quit and process exit). */
export function removeSessionSandboxHome(): void {
  const existing: unknown = Reflect.get(globalThis, SESSION_HOME_KEY);
  if (typeof existing !== "string") return;
  Reflect.deleteProperty(globalThis, SESSION_HOME_KEY);
  try {
    rmSync(existing, { recursive: true, force: true });
  } catch {
    // Best effort: an unlink failure must not break shutdown.
  }
}

export interface SandboxHomeOptions {
  /** Create the home when it does not exist yet (default true). */
  create?: boolean | undefined;
}

/**
 * Host directory of the sandbox home.
 *
 * `home: "session"` (default) is a per-process temp dir under `<tmpdir>/pi`,
 * `"persistent"` is `<agentDir>/sandbox/home` (or `stateDir`), and `"off"`
 * leaves the per-command tmpfs in place. It is never the real `$HOME`: it only
 * holds toolchain caches and installs. Returns `undefined` when disabled or
 * when the directory cannot be created (the sandbox falls back to a tmpfs).
 */
export function sandboxStateHome(
  agentDir: string,
  config: SandboxConfig,
  platform: PlatformInfo,
  options: SandboxHomeOptions = {},
): string | undefined {
  if (!config.enabled || !config.toolchains.enabled || config.toolchains.home === "off") return undefined;
  if (platform.isWindows) return undefined;
  const create = options.create ?? true;
  if (config.toolchains.home === "session") {
    const existing: unknown = Reflect.get(globalThis, SESSION_HOME_KEY);
    if (typeof existing === "string") return existing;
    return create ? sessionSandboxHome() : undefined;
  }
  const base =
    config.toolchains.stateDir !== undefined
      ? expandConfiguredPath(config.toolchains.stateDir, platform.home, platform)
      : join(agentDir, "sandbox");
  const home = join(base, "home");
  if (!create) return existsSync(home) ? home : undefined;
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    return home;
  } catch {
    return undefined;
  }
}

/** Plan the host toolchain mounts and persistent home for one runtime. */
export function sandboxToolchainPlan(agentDir: string, runtime: SandboxRuntime): ToolchainPlan {
  const stateHome = sandboxStateHome(agentDir, runtime.config, runtime.platform);
  const plan = planToolchains({
    platform: runtime.platform,
    home: runtime.home,
    ...(stateHome !== undefined ? { stateHome } : {}),
    settings: {
      ...runtime.config.toolchains,
      extraReadOnly: runtime.config.toolchains.extraReadOnly.map((path) =>
        expandConfiguredPath(path, runtime.home, runtime.platform),
      ),
    },
    exists: (path) => existsSync(path),
    readdir: (path) => {
      try {
        return readdirSync(path);
      } catch {
        return [];
      }
    },
  });
  // Explicit `extraEnv` wins over the guessed toolchain env (e.g. a custom
  // PYTHONPATH that reaches host user packages mounted via extraReadOnly).
  for (const [key, value] of Object.entries(runtime.config.toolchains.extraEnv)) {
    const index = plan.env.findIndex(([existing]) => existing === key);
    if (index >= 0) plan.env[index] = [key, value];
    else plan.env.push([key, value]);
  }
  return plan;
}

/** Create (or reuse) the sandbox runtime for a workspace. */
export async function createSandboxRuntime(
  agentDir: string,
  workspace: string,
  options: SandboxRuntimeOptions = {},
): Promise<SandboxRuntime> {
  const reusable = options.permissions === undefined ? activeSandboxRuntime(workspace) : undefined;
  if (reusable !== undefined) return reusable;
  const platform = options.platform ?? hostPlatform();
  const config = loadSandboxConfig(agentDir);
  const home = platform.home;
  const capabilities = detectCapabilities(platform, fsLookup, {
    extraDirs: bundledBinDirs(agentDir),
    probe: probeHostExecutable,
    ...(config.shellPath !== undefined ? { shellPath: config.shellPath } : {}),
  });
  const permissions = options.permissions ?? loadPermissionStore(agentDir, platform, config);
  const workspaceReal = await realpath(toAbsolutePath(workspace, platform, process.cwd())).catch(() =>
    toAbsolutePath(workspace, platform, process.cwd()),
  );
  // A disabled sandbox extension means "no guard" (documented), so tools that
  // still route through this runtime must be able to reach the workspace.
  if (!config.enabled && options.permissions === undefined) {
    permissions.trustFolder(workspaceReal, "write", "session", "config");
  }
  const policy = await createPathPolicy({
    workspace: workspaceReal,
    home,
    extraReadable: config.files.extraReadable.map((path) => expandConfiguredPath(path, home, platform)),
    extraWritable: config.files.extraWritable.map((path) => expandConfiguredPath(path, home, platform)),
    denyPaths: [
      ...config.files.denyPaths.map((path) => expandConfiguredPath(path, home, platform)),
      ...protectedSecretPaths(platform, { agentDir, home }),
    ],
    platform,
    permissions,
    ...(options.requestAccess !== undefined ? { requestAccess: options.requestAccess } : {}),
  });
  return { config, policy, workspace: workspaceReal, home, user: currentUser(), platform, capabilities };
}

/** Resolve a command on the host PATH (plus the bundled `agent/bin`). */
export function findExecutable(name: string, _user?: string, agentDir?: string): string | undefined {
  const resolved = resolveHostExecutable(name, {
    ...(agentDir !== undefined ? { agentDir } : {}),
    extraDirs: agentDir !== undefined ? [] : bundledBinDirs(defaultAgentDir()),
  });
  return resolved?.path;
}

function defaultAgentDir(): string {
  const fromEnv = process.env["PI_CODING_AGENT_DIR"];
  if (typeof fromEnv === "string" && fromEnv !== "") return fromEnv;
  return join(homedir(), ".pi", "agent");
}

/** Locate bubblewrap (Linux only). */
export function resolveBwrapPath(config: SandboxConfig, user = currentUser()): string | undefined {
  if (!hostPlatform().isLinux) return undefined;
  if (config.bwrapPath !== undefined) {
    try {
      accessSync(config.bwrapPath, fsConstants.X_OK);
      return config.bwrapPath;
    } catch {
      return undefined;
    }
  }
  const found = findExecutable("bwrap", user);
  if (found !== undefined) return found;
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

/**
 * Monotonic per-process counter for transient systemd scope unit names.
 *
 * The counter must be process-wide: pi gives every extension its own copy of
 * this module, and two copies both starting at 1 would emit the same unit name
 * for concurrent commands of the same kind (`systemd-run --unit` fails with
 * "unit already exists").
 */
function nextProcessCounter(): number {
  const key = Symbol.for("pi.sandbox.scope-counter");
  const current: unknown = Reflect.get(globalThis, key);
  const next = (typeof current === "number" ? current : 0) + 1;
  Reflect.set(globalThis, key, next);
  return next;
}

let systemdProbePromise: Promise<boolean> | undefined;

/** Probe (once) whether `systemd-run --user --scope` works on this host. */
function probeSystemdUserScope(): Promise<boolean> {
  systemdProbePromise ??= (async () => {
    if (!hostPlatform().isLinux) return false;
    if (
      !canUseSystemdUserScope(process.env, {
        executableExists: (name) => findExecutable(name) !== undefined,
        pathExists: (path) => existsSync(path),
      })
    ) {
      return false;
    }
    const exe = findExecutable("systemd-run");
    if (exe === undefined) return false;
    const trueBinary = findExecutable("true") ?? findExecutable("echo") ?? "/bin/true";
    return await new Promise<boolean>((resolvePromise) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(ok);
      };
      const child = spawn(exe, buildSystemdProbeArgs(trueBinary), {
        stdio: "ignore",
        env: process.env,
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        done(false);
      }, 3000);
      timer.unref();
      child.once("error", () => {
        done(false);
      });
      child.once("exit", (code) => {
        done(code === 0);
      });
    });
  })();
  return systemdProbePromise;
}

export async function systemdUserScopeAvailable(): Promise<boolean> {
  return await probeSystemdUserScope();
}

export async function resolveProcessBackend(config: ProcessConfig | undefined): Promise<"direct" | "systemd"> {
  if (!config || config.backend === "direct") return "direct";
  if (!hostPlatform().isLinux) return "direct";
  return (await probeSystemdUserScope()) ? "systemd" : "direct";
}

/** Terminate a process tree: process group on POSIX, `taskkill /T` on Windows. */
export function killProcessTree(pid: number | undefined, platform: PlatformInfo, signal: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0) return;
  if (platform.isWindows) {
    const args = ["/PID", String(pid), "/T", ...(signal === "SIGKILL" ? ["/F"] : [])];
    try {
      spawnSync("taskkill.exe", args, { stdio: "ignore", timeout: 2000, windowsHide: true });
    } catch {
      // taskkill missing or already gone
    }
    return;
  }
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
  if (unit === undefined) return;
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
  if (pid !== undefined) activeProcesses.delete(pid);
}

export function activeProcessCount(): number {
  return activeProcesses.size;
}

/**
 * Host git config paths mounted read-only into the sandbox. The sandbox home is
 * a private tmpfs, so without these a sandboxed commit/tag would not see the
 * user's identity, `gpg.format`, signing key, or allowed-signers file, and
 * would silently create unsigned commits.
 */
export function globalGitConfigPaths(home: string, xdgConfigHome = ""): string[] {
  const xdg = xdgConfigHome.trim() !== "" ? xdgConfigHome.trim() : join(home, ".config");
  return [join(home, ".gitconfig"), join(xdg, "git")];
}

/**
 * Common git directory of a linked worktree, or undefined for a normal checkout.
 *
 * `git worktree add` writes a `.git` *file* (`gitdir: <main>/.git/worktrees/<name>`)
 * plus a `commondir` file (`../..`) that points at the primary object/ref store.
 * When pi runs inside the worktree, the sandbox workspace is only the worktree
 * directory, so git would not be able to read objects, refs, config or hooks.
 * The caller mounts this directory read-write when the workspace is trusted for
 * write (read-only otherwise).
 */
export function linkedWorktreeCommonDir(workspace: string, platform: PlatformInfo): string | undefined {
  const dotGit = join(workspace, ".git");
  let dotGitStat: ReturnType<typeof lstatSync> | undefined;
  try {
    dotGitStat = lstatSync(dotGit);
  } catch {
    return undefined;
  }
  if (!dotGitStat.isFile()) return undefined;
  let body: string;
  try {
    body = readFileSync(dotGit, "utf8");
  } catch {
    return undefined;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(body);
  if (match === null) return undefined;
  const gitDir = toAbsolutePath(match[1]?.trim() ?? "", platform, workspace);
  try {
    const common = toAbsolutePath(readFileSync(join(gitDir, "commondir"), "utf8").trim(), platform, gitDir);
    if (existsSync(common)) return common;
  } catch {
    // Older layouts (or a hand-written .git file) may not have `commondir`.
  }
  return existsSync(gitDir) ? gitDir : undefined;
}

function resolveExistingPaths(raw: readonly string[], home: string, platform: PlatformInfo): string[] {
  const out: string[] = [];
  for (const item of raw) {
    const expanded = expandConfiguredPath(item, home, platform);
    if (!existsSync(expanded)) continue;
    try {
      out.push(realpathSync(expanded));
    } catch {
      out.push(expanded);
    }
  }
  return [...new Set(out)];
}

/** Deny paths that live under a mounted root, as bwrap/Seatbelt mask entries. */
export function collectSandboxMasks(runtime: SandboxRuntime, mountedRoots: readonly string[]): MaskEntry[] {
  const masks: MaskEntry[] = [];
  const seen = new Set<string>();
  for (const raw of runtime.config.files.denyPaths) {
    const expanded = expandConfiguredPath(raw, runtime.home, runtime.platform);
    let real = expanded;
    try {
      real = realpathSync(expanded);
    } catch {
      // non-existent path
    }
    const candidate = existsSync(real) ? real : existsSync(expanded) ? expanded : undefined;
    if (candidate === undefined || seen.has(candidate)) continue;
    if (!mountedRoots.some((root) => isInsidePath(candidate, root, runtime.platform))) continue;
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
  cwd?: string | undefined;
  network?: boolean | undefined;
  extraReadOnly?: readonly string[] | undefined;
  extraWritable?: readonly string[] | undefined;
  env?: Record<string, string> | undefined;
  argv?: readonly string[] | undefined;
  shellCommand?: string | undefined;
  /** Force a shell family for `shellCommand` (e.g. "powershell"). */
  shellFamily?: ShellFamily | undefined;
  hostname?: string | undefined;
  kind?: string | undefined;
  runtime?: SandboxRuntime | undefined;
}

export interface SandboxLaunch {
  executable: string;
  args: string[];
  spawnEnv: NodeJS.ProcessEnv;
  backend: SandboxBackend;
  bwrap?: string | undefined;
  unit?: string | undefined;
  runtime: SandboxRuntime;
  /** Pass `windowsVerbatimArguments` (cmd.exe shim wrapping). */
  verbatim: boolean;
  /** True when the backend cannot enforce filesystem isolation (Windows policy/WSL). */
  advisory: boolean;
  description: string;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./@%+=,:-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function linuxSandboxPath(runtime: SandboxRuntime): string {
  const entries = [
    "/run/current-system/sw/bin",
    "/run/wrappers/bin",
    `/etc/profiles/per-user/${runtime.user}/bin`,
    "/nix/var/nix/profiles/default/bin",
    "/usr/local/sbin",
    "/usr/local/bin",
    "/usr/sbin",
    "/usr/bin",
    "/sbin",
    "/bin",
  ];
  for (const root of [...runtime.policy.writableRoots, ...runtime.policy.readableRoots]) {
    entries.unshift(`${root}/bin`);
    entries.unshift(`${root}/node_modules/.bin`);
  }
  const existing = [...new Set(entries)].filter((entry) => existsSync(entry));
  return existing.length > 0 ? existing.join(":") : "/usr/bin:/bin";
}

function hostSandboxPath(runtime: SandboxRuntime): string {
  const source = runtime.platform.env["PATH"] ?? runtime.platform.env["Path"] ?? "";
  const allowedRoots = [
    ...systemReadRoots(runtime.platform, {
      nodeDir: resolve(process.execPath, ".."),
      extra: bundledBinDirs(defaultAgentDir()),
    }),
    ...runtime.policy.writableRoots,
    ...runtime.policy.readableRoots,
  ];
  const entries = (source === "" ? [] : source.split(runtime.platform.pathDelimiter))
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .filter((entry) => allowedRoots.some((root) => isInsidePath(entry, root, runtime.platform)));
  if (entries.length === 0) {
    for (const root of allowedRoots) entries.push(root);
  }
  return [...new Set(entries)].join(runtime.platform.pathDelimiter);
}

let privateTempDirCache: string | undefined;

/**
 * One private temp directory per pi process (created lazily, 0700). Per-call
 * directories would leak an empty directory on every bash command.
 */
function privateTempDir(agentDir: string): string {
  if (privateTempDirCache === undefined) {
    const dir = join(agentDir, "tmp", `sandbox-${process.pid}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    privateTempDirCache = dir;
  }
  return privateTempDirCache;
}

/**
 * Pick the shell for a command. `family` forces a specific shell (the
 * `powershell` tool needs PowerShell while `bash` keeps Git Bash); a
 * configured `shellPath` only wins when its family matches.
 */
function resolveShell(runtime: SandboxRuntime, family?: ShellFamily): ShellChoice | undefined {
  if (family === undefined) return hostShell(runtime.config.shellPath);
  if (runtime.config.shellPath !== undefined) {
    const configured = hostShell(runtime.config.shellPath);
    if (configured?.family === family) return configured;
  }
  // The `powershell` tool prefers PowerShell 7 and falls back to Windows
  // PowerShell 5.1, which ships with every Windows install.
  const order: ShellFamily[] = family === "powershell" ? ["pwsh", "powershell"] : [family];
  return findShell(runtime.platform, fsLookup, {
    prefer: order,
    extraDirs: bundledBinDirs(defaultAgentDir()),
    probe: probeHostExecutable,
  });
}

/** Build all backend-specific launch parameters for one sandboxed command. */
export async function prepareSandboxLaunch(options: SandboxLaunchOptions): Promise<SandboxLaunch> {
  const runtime =
    options.runtime ??
    activeSandboxRuntime(options.workspace) ??
    (await createSandboxRuntime(options.agentDir, options.workspace));
  const platform = runtime.platform;
  const config = runtime.config;

  if (options.argv === undefined && options.shellCommand === undefined) {
    throw new Error("Sandbox: prepareSandboxLaunch requires argv or shellCommand");
  }
  const cwdRaw = options.cwd ?? runtime.workspace;
  const cwd = await realpath(toAbsolutePath(cwdRaw, platform, runtime.workspace)).catch(() => {
    throw new Error(`Sandbox: working directory does not exist: ${cwdRaw}`);
  });
  if (!isInsidePath(cwd, runtime.workspace, platform)) {
    throw new Error(`Sandbox: cwd blocked outside workspace: ${cwdRaw}`);
  }
  if (runtime.policy.permissions.check(runtime.workspace, "read") !== "allowed") {
    throw new Error(
      `Sandbox: folder is not trusted: ${runtime.workspace}\n` +
        "Answer the folder trust prompt, or run /permissions trust to grant access.",
    );
  }

  const requestedNetwork = options.network ?? config.bash.network;
  const networkMode = platform.isLinux
    ? config.network.mode
    : config.network.mode === "allowlist"
      ? "host"
      : config.network.mode;
  const useAllowlistNetwork = requestedNetwork && networkMode === "allowlist" && platform.isLinux;
  const useHostNetwork = requestedNetwork && networkMode === "host";
  const networkAllowed = requestedNetwork && networkMode !== "isolated";

  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const sourceEnv = { ...platform.env, ...(options.env ?? {}) };
  const sshPlan = buildSshForwardingPlan({
    config: config.ssh,
    home: runtime.home,
    sourceEnv,
    uid,
    pathExists: (path) => existsSync(path),
    isSocket: (path) => {
      try {
        return lstatSync(path).isSocket();
      } catch {
        return false;
      }
    },
    realpath: (path) => {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    },
  });

  const bridgeSourcePath = fileURLToPath(new URL("../sandbox/net-bridge.mjs", import.meta.url));
  const nodePath = findExecutable("node") ?? process.execPath;
  const sshBinary = findExecutable("ssh") ?? "ssh";
  const netPlan = useAllowlistNetwork
    ? await prepareAllowlistNetwork(config.network, bridgeSourcePath, { nodePath, sshPath: sshBinary })
    : undefined;

  // A linked worktree (`git worktree add`) lives outside the primary checkout's
  // `.git` directory. Mounting the common object/ref store keeps sandboxed git
  // usable when pi itself runs inside the worktree; it follows the same write
  // trust as the workspace (read-only worktree → read-only common dir).
  const workspaceWritable = runtime.policy.writableRoots.some((root) => samePath(root, runtime.workspace, platform));
  const linkedGitDir = linkedWorktreeCommonDir(runtime.workspace, platform);
  const grantedReadOnly = resolveExistingPaths(
    [
      ...runtime.policy.readableRoots,
      ...globalGitConfigPaths(runtime.home, process.env["XDG_CONFIG_HOME"] ?? ""),
      ...sshPlan.extraReadOnly,
      ...(netPlan?.extraReadOnly ?? []),
      ...(options.extraReadOnly ?? []),
      ...(linkedGitDir !== undefined && !workspaceWritable ? [linkedGitDir] : []),
    ],
    runtime.home,
    platform,
  );
  const grantedWritable = resolveExistingPaths(
    [
      ...runtime.policy.writableRoots,
      ...(options.extraWritable ?? []),
      ...(linkedGitDir !== undefined && workspaceWritable ? [linkedGitDir] : []),
    ],
    runtime.home,
    platform,
  );
  const writableSet = new Set(grantedWritable.map((path) => toAbsolutePath(path, platform)));
  const readOnly = grantedReadOnly.filter((path) => !writableSet.has(toAbsolutePath(path, platform)));

  // Fail closed: the trust gate above accepts any store grant, but only mount
  // roots are actually bound. A workspace missing from both lists would leave
  // bwrap's private home in place, so every sandboxed command (git, gh, checks,
  // LSP) would silently see an empty directory instead of the project.
  if (![...grantedWritable, ...readOnly].some((path) => samePath(path, runtime.workspace, platform))) {
    throw new Error(
      `Sandbox: workspace is not mounted: ${runtime.workspace}\n` +
        "Trust the folder (answer the trust prompt, or run /permissions trust) so sandboxed commands can reach the project.",
    );
  }

  const tempDir = platform.isWindows ? privateTempDir(options.agentDir) : platform.tempDir;
  // Reuse host toolchains and keep caches in a sandbox-owned home (session temp
  // dir by default). These mounts belong to the process sandbox only: they never
  // become file-tool grants, so the deny-by-default path policy is unchanged.
  const toolchains = sandboxToolchainPlan(options.agentDir, runtime);
  const envMap = new Map(
    buildSandboxEnv({
      info: platform,
      user: runtime.user,
      home: runtime.home,
      tempDir,
      sourceEnv,
      overrides: {
        [platform.isWindows ? "Path" : "PATH"]: platform.isLinux ? linuxSandboxPath(runtime) : hostSandboxPath(runtime),
        ...(platform.isWindows ? {} : { SHELL: resolveShell(runtime)?.path ?? "/bin/sh" }),
      },
    }),
  );
  for (const [key, value] of Object.entries(netPlan?.env ?? {})) envMap.set(key, value);
  if (netPlan !== undefined) {
    const currentPath = envMap.get("PATH") ?? "/usr/bin:/bin";
    envMap.set("PATH", `${netPlan.stateDir}/bin:${currentPath}`);
  }
  for (const [key, value] of Object.entries(sshPlan.env)) envMap.set(key, value);
  if (toolchains.home !== undefined) envMap.set("HOME", toolchains.home);
  for (const [key, value] of toolchains.env) envMap.set(key, value);
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (key === "SSH_AUTH_SOCK" && sshPlan.agentSocket !== undefined) {
      envMap.set(key, sshPlan.agentSocket);
    } else {
      envMap.set(key, value);
    }
  }
  // Toolchain bin directories stay first even when a tool passes an explicit
  // PATH (e.g. the LSP server env): reused host toolchains must never be
  // shadowed by a PATH rebuild.
  if (toolchains.path.length > 0) {
    const pathKey = platform.isWindows ? "Path" : "PATH";
    const explicit = (envMap.get(pathKey) ?? "").split(platform.pathDelimiter).filter((entry: string) => entry !== "");
    const merged = [...new Set([...toolchains.path, ...explicit])];
    envMap.set(pathKey, merged.join(platform.pathDelimiter));
  }

  const shell = resolveShell(runtime, options.shellFamily);
  const requestedArgv: readonly string[] =
    options.shellCommand !== undefined
      ? shell !== undefined
        ? shellInvocation(shell, options.shellCommand, platform)
        : platform.isWindows
          ? [platform.env["COMSPEC"] ?? "cmd.exe", "/d", "/s", "/c", options.shellCommand]
          : ["/bin/sh", "-c", options.shellCommand]
      : (options.argv ?? []);

  const masks = collectSandboxMasks(runtime, [
    runtime.workspace,
    ...readOnly,
    ...grantedWritable,
    ...toolchains.mounts.map((mount) => mount.destination),
  ]);
  const sshConfigTarget = sshPlan.maskSystemSshConfig
    ? resolveSystemSshConfigMask(
        (path) => existsSync(path),
        (path) => realpathSync(path),
      )
    : undefined;
  if (sshConfigTarget !== undefined && !masks.some((mask) => mask.path === sshConfigTarget)) {
    masks.push({ path: sshConfigTarget, kind: "file" });
  }

  const systemRoots = systemReadRoots(platform, {
    nodeDir: resolve(process.execPath, ".."),
    extra: platform.isLinux ? [...(netPlan?.extraReadOnly ?? [])] : bundledBinDirs(defaultAgentDir()),
  });

  if (platform.isLinux) {
    const bwrap = resolveBwrapPath(config, runtime.user);
    if (bwrap === undefined) {
      throw new Error(
        "Sandbox: bubblewrap (bwrap) not found. Install bubblewrap (e.g. apt/pacman/dnf) or set bwrapPath in agent/sandbox.json.",
      );
    }
    let argv = [...requestedArgv];
    if (netPlan !== undefined) {
      const proxyCommand = `${shellQuote(nodePath)} ${shellQuote(netPlan.bridgePath)} ssh-proxy ${shellQuote(netPlan.socketPath)} %h %p`;
      const proxyOption = shellQuote(`ProxyCommand=${proxyCommand}`);
      const current = envMap.get("GIT_SSH_COMMAND") ?? "ssh -F /dev/null -o BatchMode=yes";
      if (!/ProxyCommand/i.test(current)) envMap.set("GIT_SSH_COMMAND", `${current} -o ${proxyOption}`);
      argv = [nodePath, netPlan.bridgePath, "proxy", netPlan.socketPath, String(netPlan.proxyPort), "--", ...argv];
    }
    const env = [...envMap.entries()].sort(([a], [b]) => a.localeCompare(b));
    const args = buildBwrapArgs({
      workspace: runtime.workspace,
      cwd,
      home: runtime.home,
      ...(toolchains.homeMount !== undefined ? { homeMount: toolchains.homeMount } : {}),
      systemRoots,
      readableRoots: readOnly,
      writableRoots: grantedWritable,
      fileMounts: [...(netPlan?.fileMounts ?? []), ...toolchains.mounts],
      masks,
      env,
      argv,
      network: useHostNetwork,
      hostname: options.hostname ?? "pi-tool",
    });
    const spawnEnv: NodeJS.ProcessEnv = { PATH: platform.env["PATH"] ?? "/usr/bin:/bin" };
    let executable = bwrap;
    let finalArgs = args;
    let unit: string | undefined;
    let backend: SandboxBackend = "bwrap";
    if ((await resolveProcessBackend(config.process)) === "systemd") {
      const systemdRun = findExecutable("systemd-run");
      if (systemdRun !== undefined) {
        backend = "bwrap";
        unit = makeScopeUnit(options.kind ?? "tool", process.pid, nextProcessCounter());
        executable = systemdRun;
        finalArgs = buildSystemdScopeArgs({
          unit,
          description: `pi ${options.kind ?? "tool"} sandbox`,
          config: config.process,
          argv: [bwrap, ...args],
        });
        for (const key of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "HOME", "USER", "LOGNAME"]) {
          const value = process.env[key];
          if (value !== undefined && value !== "") spawnEnv[key] = value;
        }
      }
    }
    return {
      executable,
      args: finalArgs,
      spawnEnv,
      backend,
      bwrap,
      ...(unit !== undefined ? { unit } : {}),
      runtime,
      verbatim: false,
      advisory: false,
      description: unit !== undefined ? "bubblewrap + systemd user scope" : "bubblewrap",
    };
  }

  if (platform.isMacOS) {
    const sandboxExec = runtime.capabilities.sandboxExec;
    if (sandboxExec === undefined) {
      throw new Error(
        "Sandbox: sandbox-exec not found. macOS ships it in /usr/bin; check that the system volume is intact.",
      );
    }
    const profile = buildSeatbeltProfile({
      workspace: runtime.workspace,
      systemRoots: [...SEATBELT_RUNTIME_ROOTS, ...systemRoots],
      readableRoots: [
        ...readOnly,
        ...toolchains.mounts.map((mount) => mount.source),
        ...(toolchains.stateDir !== undefined ? [toolchains.stateDir] : []),
      ],
      writableRoots: [...grantedWritable, ...(toolchains.stateDir !== undefined ? [toolchains.stateDir] : [])],
      denyPaths: [
        ...masks.map((mask) => mask.path),
        ...protectedSecretPaths(platform, { agentDir: options.agentDir, home: runtime.home }),
      ],
      tempDir,
      network: networkAllowed,
    });
    return {
      executable: sandboxExec,
      args: buildSeatbeltArgs(profile, requestedArgv, sandboxExec),
      spawnEnv: Object.fromEntries(envMap),
      backend: "seatbelt",
      runtime,
      verbatim: false,
      advisory: false,
      description: "seatbelt (sandbox-exec)",
    };
  }

  if (!platform.isWindows) {
    throw new Error(`Sandbox: no process-sandbox backend for ${platform.os}.`);
  }

  // Windows: either delegate into WSL (real VM boundary, no bwrap dependency)
  // or run with a hardened policy: cleared env, private temp, trust gate.
  if (config.windows.backend === "wsl" && runtime.capabilities.wsl !== undefined) {
    const wsl = buildWslLaunch({
      wslExe: runtime.capabilities.wsl,
      ...(config.windows.distro !== undefined ? { distro: config.windows.distro } : {}),
      workspace: runtime.workspace,
      cwd,
      argv: requestedArgv,
      env: [...envMap.entries()].filter(([key]) => key !== "Path" && key !== "PATH"),
      ...(config.windows.mountRoot !== undefined ? { mountRoot: config.windows.mountRoot } : {}),
    });
    return {
      executable: wsl.file,
      args: wsl.args,
      spawnEnv: Object.fromEntries(envMap),
      backend: "wsl",
      runtime,
      verbatim: false,
      advisory: true,
      description: "WSL delegation (process isolation; Windows drives stay visible)",
    };
  }

  const launch = planProcessLaunch(requestedArgv, platform, fsLookup, {
    extraDirs: bundledBinDirs(options.agentDir),
  });
  return {
    executable: launch.file,
    args: launch.args,
    spawnEnv: Object.fromEntries(envMap),
    backend: "windows",
    runtime,
    verbatim: launch.verbatim,
    advisory: true,
    description: "Windows policy (cleared env, private temp, trust gate; no filesystem sandbox)",
  };
}

export interface RunSandboxOptions {
  agentDir: string;
  workspace: string;
  cwd?: string | undefined;
  network?: boolean | undefined;
  extraReadOnly?: readonly string[] | undefined;
  extraWritable?: readonly string[] | undefined;
  env?: Record<string, string> | undefined;
  argv?: readonly string[] | undefined;
  shellCommand?: string | undefined;
  shellFamily?: ShellFamily | undefined;
  timeoutSec?: number | undefined;
  maxOutputBytes?: number | undefined;
  signal?: AbortSignal | undefined;
  runtime?: SandboxRuntime | undefined;
  kind?: string | undefined;
  onData?: ((chunk: Buffer, stream: "stdout" | "stderr") => void) | undefined;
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
  error?: string | undefined;
  /** Backend used for the run (absent when preparation failed). */
  backend?: SandboxBackend | undefined;
  /** True when the backend could not enforce filesystem isolation. */
  advisory?: boolean | undefined;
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

function displayCommand(options: RunSandboxOptions): string {
  if (options.shellCommand !== undefined) return options.shellCommand;
  return (options.argv ?? []).join(" ");
}

export async function runSandboxed(options: RunSandboxOptions): Promise<RunResult> {
  const timeoutSec = options.timeoutSec ?? 120;
  const maxOutputBytes = Math.max(1024, options.maxOutputBytes ?? 64 * 1024);
  const started = Date.now();
  const command = displayCommand(options);
  const fail = (error: string, extra: Partial<RunResult> = {}): RunResult => ({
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
    error,
    ...extra,
  });

  if (options.argv === undefined && options.shellCommand === undefined) {
    throw new Error("runSandboxed requires argv or shellCommand");
  }
  if (options.signal?.aborted) return fail("aborted", { aborted: true, durationMs: 0 });
  if (!Number.isFinite(timeoutSec) || timeoutSec < 0) {
    return fail("Invalid timeout; use a positive number of seconds or 0 for no timeout.", { durationMs: 0 });
  }

  let launch: SandboxLaunch;
  try {
    launch = await prepareSandboxLaunch({
      agentDir: options.agentDir,
      workspace: options.workspace,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.network !== undefined ? { network: options.network } : {}),
      ...(options.extraReadOnly !== undefined ? { extraReadOnly: options.extraReadOnly } : {}),
      ...(options.extraWritable !== undefined ? { extraWritable: options.extraWritable } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.argv !== undefined ? { argv: options.argv } : {}),
      ...(options.shellCommand !== undefined ? { shellCommand: options.shellCommand } : {}),
      ...(options.shellFamily !== undefined ? { shellFamily: options.shellFamily } : {}),
      ...(options.kind !== undefined ? { kind: options.kind } : {}),
      ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
    });
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }

  const platform = launch.runtime.platform;
  return await new Promise<RunResult>((resolvePromise) => {
    const child = spawn(launch.executable, launch.args, {
      stdio: ["ignore", "pipe", "pipe"],
      detached: !platform.isWindows,
      env: launch.spawnEnv,
      cwd: platform.isWindows ? (options.cwd ?? launch.runtime.workspace) : undefined,
      windowsHide: platform.isWindows,
      windowsVerbatimArguments: launch.verbatim,
    });
    const graceMs = launch.runtime.config.process.graceMs;
    const killTree = (sig: NodeJS.Signals) => {
      killProcessTree(child.pid, platform, sig);
      signalSystemdUnit(launch.unit, sig);
    };
    if (child.pid !== undefined) registerActiveProcess(child.pid, { kill: killTree });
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
        const waiter = (value: boolean) => {
          clearTimeout(timer);
          exitWaiters.delete(waiter);
          resolveWait(value);
        };
        const timer = setTimeout(
          () => {
            waiter(false);
          },
          Math.max(0, ms),
        );
        exitWaiters.add(waiter);
      });
    };

    const append = (current: Buffer, chunk: Buffer): Buffer => {
      const next = current.length === 0 ? chunk : Buffer.concat([current, chunk]);
      totalBytes += chunk.length;
      if (next.length > hardCap) return next.subarray(next.length - hardCap);
      return next;
    };
    const cleanup = () => {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      if (options.signal !== undefined) options.signal.removeEventListener("abort", onAbort);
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
        backend: launch.backend,
        advisory: launch.advisory,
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
        signalProcess: (sig) => {
          killTree(sig);
        },
        signalUnit: (sig) => {
          signalSystemdUnit(launch.unit, sig);
        },
        waitExited,
      }).then(() => {
        if (settled) return;
        const fallback = setTimeout(() => {
          if (settled) return;
          finish({
            ok: false,
            exitCode: null,
            signal: platform.isWindows ? null : "SIGKILL",
            timedOut,
            aborted,
            stdout: stdoutBuf.toString("utf8"),
            stderr: stderrBuf.toString("utf8"),
            combined: "",
            truncated: totalBytes > maxOutputBytes,
            error: aborted ? "aborted" : `timeout after ${String(timeoutSec)}s`,
          });
        }, 500);
        fallback.unref();
      });
    };
    const onAbort = () => {
      terminate("abort");
    };

    if (options.signal !== undefined) {
      options.signal.addEventListener("abort", onAbort, { once: true });
      if (options.signal.aborted) onAbort();
    }
    if (timeoutSec > 0) {
      timeoutHandle = setTimeout(() => {
        terminate("timeout");
      }, timeoutSec * 1000);
    }

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf = append(stdoutBuf, chunk);
      options.onData?.(chunk, "stdout");
    });
    child.stderr.on("data", (chunk: Buffer) => {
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
      const signalNumber = signal === null ? undefined : osConstants.signals[signal];
      const exitCode = code ?? (signalNumber !== undefined ? 128 + signalNumber : null);
      const error = aborted ? "aborted" : timedOut ? `timeout after ${String(timeoutSec)}s` : undefined;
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
  backend: SandboxBackend;
}> {
  const launch = await prepareSandboxLaunch(options);
  const platform = launch.runtime.platform;
  const child = spawn(launch.executable, launch.args, {
    stdio: ["pipe", "pipe", "pipe"],
    detached: !platform.isWindows,
    env: launch.spawnEnv,
    windowsHide: platform.isWindows,
    cwd: platform.isWindows ? (options.cwd ?? launch.runtime.workspace) : undefined,
    windowsVerbatimArguments: launch.verbatim,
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
      const waiter = (value: boolean) => {
        clearTimeout(timer);
        exitWaiters.delete(waiter);
        resolveWait(value);
      };
      const timer = setTimeout(
        () => {
          waiter(false);
        },
        Math.max(0, ms),
      );
      exitWaiters.add(waiter);
    });
  };
  const killTree = (sig: NodeJS.Signals) => {
    killProcessTree(child.pid, platform, sig);
    signalSystemdUnit(launch.unit, sig);
  };
  const forceKill = () => {
    killTree("SIGKILL");
  };
  if (child.pid !== undefined) registerActiveProcess(child.pid, { kill: killTree });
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
      signalProcess: (sig) => {
        killTree(sig);
      },
      signalUnit: (sig) => {
        signalSystemdUnit(launch.unit, sig);
      },
      waitExited,
    });
  };
  return {
    child,
    kill,
    forceKill,
    ...(launch.unit !== undefined ? { unit: launch.unit } : {}),
    backend: launch.backend,
  };
}
