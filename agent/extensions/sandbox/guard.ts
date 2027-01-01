// guard.ts — permission-aware path policy for pi's file tools.
//
// The policy starts empty: the workspace is only readable when its folder is
// trusted, and any other path needs a runtime grant (prompt, `/permissions`, or
// the `permissions-state.json` file). Credential paths are hard-denied.
//
// Path semantics come from `shared/platform.ts`, so Windows drives, UNC paths,
// alternate data streams, reserved device names, case-insensitive comparison,
// and symlink/junction escapes are handled on every host.
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, relative, resolve, win32 } from "node:path";
import {
  hasWindowsTrailingAlias,
  isAbsolutePath,
  isInsidePath,
  isWindowsReservedName,
  samePath,
  toAbsolutePath,
  windowsAlternateDataStream,
  type PlatformInfo,
} from "../shared/platform.ts";
import { hostPlatform } from "../shared/runtime.ts";
import {
  PermissionStore,
  permissionDeniedMessage,
  type AccessDecision,
  type AccessMode,
} from "../shared/permissions.ts";

export type RequestAccess = (path: string, mode: AccessMode, kind: "file" | "dir") => Promise<boolean>;

export interface SandboxPathPolicy {
  /** Static roots granted by configuration (never user data on a fresh config). */
  readableRoots: string[];
  writableRoots: string[];
  /** Lexical deny paths (as configured) and their canonical forms. */
  denyLexical: string[];
  denyCanonical: string[];
  /** Dynamic grants: trusted folders plus session/persisted path grants. */
  permissions: PermissionStore;
  platform: PlatformInfo;
  /** Ask the user for a grant. Undefined in non-interactive contexts. */
  requestAccess?: RequestAccess | undefined;
}

export interface PathPolicyOptions {
  workspace: string;
  home: string;
  extraReadable: readonly string[];
  extraWritable: readonly string[];
  denyPaths: readonly string[];
  platform?: PlatformInfo | undefined;
  permissions?: PermissionStore | undefined;
  requestAccess?: RequestAccess | undefined;
}

export function expandTilde(path: string, home: string, platform: PlatformInfo = hostPlatform()): string {
  if (path === "~") return home;
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    return `${home}${platform.pathSeparator}${path.slice(2)}`;
  }
  return path;
}

/** Expand `~` and `$VAR` / `%VAR%` references from the provided environment. */
export function expandHomeAndEnv(
  path: string,
  home: string,
  env: Record<string, string | undefined>,
  platform: PlatformInfo = hostPlatform(),
): string {
  const withHome = expandTilde(path, home, platform);
  const withPercent = withHome.replace(/%([A-Za-z_][A-Za-z0-9_()]*?)%/g, (match, name: string) => {
    const value = env[name] ?? env[name.toUpperCase()];
    return value !== undefined && value !== "" ? value : match;
  });
  return withPercent.replace(
    /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g,
    (match, braced: string | undefined, bare: string | undefined) => {
      const name = braced ?? bare;
      const value = name === undefined ? undefined : env[name];
      return value !== undefined && value !== "" ? value : match;
    },
  );
}

/** Is `candidate` inside `root` (or equal), using platform case rules? */
export function isInside(candidate: string, root: string, platform: PlatformInfo = hostPlatform()): boolean {
  return isInsidePath(candidate, root, platform);
}

function unique(paths: string[]): string[] {
  return [...new Set(paths)];
}

async function canonicalOrResolved(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

function resolveFrom(base: string, path: string, home: string, platform: PlatformInfo): string {
  const expanded = expandTilde(path, home, platform);
  return isAbsolutePath(expanded, platform)
    ? toAbsolutePath(expanded, platform)
    : toAbsolutePath(expanded, platform, base);
}

/**
 * Widest access the store already grants for the workspace itself.
 *
 * Folder trust is the primary source, but a persisted path grant that covers
 * the workspace (an "Always allow" on the project directory) also passes
 * `check()`. If the roots ignored that, the preflight trust gate would accept
 * the folder while the mount list stayed empty: the sandbox then runs with an
 * empty workspace instead of the project.
 */
function workspaceAccess(permissions: PermissionStore, workspace: string): AccessMode | undefined {
  const folder = permissions.folderAccess(workspace);
  if (folder !== undefined) return folder;
  if (permissions.check(workspace, "write") === "allowed") return "write";
  if (permissions.check(workspace, "read") === "allowed") return "read";
  return undefined;
}

/**
 * Build the path policy. User paths are empty by default: `extraReadable` and
 * `extraWritable` come from explicit configuration, while the workspace is only
 * added when its folder is trusted. Everything else is granted at runtime.
 */
export async function createPathPolicy(options: PathPolicyOptions): Promise<SandboxPathPolicy> {
  const platform = options.platform ?? hostPlatform();
  const home = toAbsolutePath(options.home, platform);
  const workspace = await canonicalOrResolved(toAbsolutePath(options.workspace, platform, home));
  const permissions =
    options.permissions ??
    new PermissionStore({
      platform: {
        isWindows: platform.isWindows,
        caseInsensitive: platform.caseInsensitive,
        pathSeparator: platform.pathSeparator,
      },
      home,
      protectedPaths: [],
    });

  const readableRoots: string[] = [];
  const writableRoots: string[] = [];

  const trusted = workspaceAccess(permissions, workspace);
  if (trusted !== undefined) {
    readableRoots.push(workspace);
    if (trusted === "write") writableRoots.push(workspace);
  }

  for (const root of options.extraReadable) {
    const abs = resolveFrom(workspace, root, home, platform);
    readableRoots.push(await canonicalOrResolved(abs));
  }
  for (const root of options.extraWritable) {
    const abs = resolveFrom(workspace, root, home, platform);
    writableRoots.push(await canonicalOrResolved(abs));
  }

  const denyLexical = unique(options.denyPaths.map((p) => resolveFrom(home, p, home, platform)));
  const denyCanonical: string[] = [];
  for (const denied of denyLexical) {
    denyCanonical.push(await canonicalOrResolved(denied));
  }

  return {
    readableRoots: unique(
      readableRoots.filter((root) => !permissions.isProtected(root) && !permissions.isForbidden(root)),
    ),
    writableRoots: unique(
      writableRoots.filter((root) => !permissions.isProtected(root) && !permissions.isForbidden(root)),
    ),
    denyLexical,
    denyCanonical: unique(denyCanonical),
    permissions,
    platform,
    ...(options.requestAccess !== undefined ? { requestAccess: options.requestAccess } : {}),
  };
}

function isDenied(candidate: string, policy: SandboxPathPolicy): boolean {
  return [...policy.denyLexical, ...policy.denyCanonical].some((denied) =>
    isInsidePath(candidate, denied, policy.platform),
  );
}

function rootAllows(candidate: string, roots: readonly string[], policy: SandboxPathPolicy): boolean {
  return roots.some((root) => isInsidePath(candidate, root, policy.platform));
}

/** Reject Windows path shapes that alias or escape the intended file. */
export function pathShapeError(rawPath: string, platform: PlatformInfo): string | undefined {
  if (!platform.isWindows) return undefined;
  const stream = windowsAlternateDataStream(rawPath);
  if (stream !== undefined) return "Windows alternate data streams are not allowed";
  const leaf = win32.basename(rawPath.replace(/\//g, "\\"));
  if (isWindowsReservedName(leaf)) return `"${leaf}" is a reserved Windows device name`;
  if (hasWindowsTrailingAlias(leaf)) return "Windows strips trailing dots and spaces from file names";
  return undefined;
}

function validatePlatformPath(rawPath: string, mode: AccessMode, policy: SandboxPathPolicy): void {
  const reason = pathShapeError(rawPath, policy.platform);
  if (reason !== undefined) throw blocked(rawPath, mode, reason);
}

function blocked(rawPath: string, mode: AccessMode, reason: string): Error {
  return new Error(`Sandbox: ${mode} blocked for "${rawPath}" (${reason}).`);
}

function denied(rawPath: string, mode: AccessMode, decision: AccessDecision): Error {
  return new Error(permissionDeniedMessage(rawPath, mode, decision));
}

function staticDecision(candidate: string, mode: AccessMode, policy: SandboxPathPolicy): AccessDecision {
  const dynamic = policy.permissions.check(candidate, mode);
  if (dynamic === "protected") return "protected";
  if (dynamic === "allowed") return "allowed";
  const roots = mode === "read" ? policy.readableRoots : policy.writableRoots;
  return rootAllows(candidate, roots, policy) ? "allowed" : "denied";
}

/**
 * Ensure `candidate` may be accessed for `mode`, asking the user for a grant
 * when nothing covers it. Throws a descriptive error when access is refused.
 */
export async function ensureAccess(
  rawPath: string,
  candidate: string,
  mode: AccessMode,
  kind: "file" | "dir",
  policy: SandboxPathPolicy,
): Promise<void> {
  const decision = staticDecision(candidate, mode, policy);
  if (decision === "allowed") return;
  if (decision === "protected") throw denied(rawPath, mode, decision);
  const request = policy.requestAccess;
  if (request === undefined) throw denied(rawPath, mode, "denied");
  const granted = await request(candidate, mode, kind);
  if (!granted) throw denied(rawPath, mode, "denied");
  const after = staticDecision(candidate, mode, policy);
  if (after !== "allowed") throw denied(rawPath, mode, after);
}

/** Resolve an existing path for reading, enforcing permissions. */
export async function resolveReadPath(rawPath: string, policy: SandboxPathPolicy): Promise<string> {
  const abs = toAbsolutePath(rawPath, policy.platform, process.cwd());
  validatePlatformPath(abs, "read", policy);
  if (isDenied(abs, policy)) throw blocked(rawPath, "read", "inside a denied path");

  const real = await realpath(abs);
  if (isDenied(real, policy)) throw blocked(rawPath, "read", "inside a denied path");
  await ensureAccess(rawPath, real, "read", "file", policy);
  return real;
}

/**
 * Resolve an existing or not-yet-existing directory for recursive mkdir. The
 * nearest existing ancestor is canonicalized so symlink/junction escapes are
 * caught before a grant is requested for the new path.
 */
export async function resolveWritableDir(rawDir: string, policy: SandboxPathPolicy): Promise<string> {
  const abs = toAbsolutePath(rawDir, policy.platform, process.cwd());
  validatePlatformPath(abs, "write", policy);
  if (isDenied(abs, policy)) throw blocked(rawDir, "write", "inside a denied path");

  let existing;
  try {
    existing = await lstat(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw err;
    existing = undefined;
  }

  if (existing) {
    let real: string;
    try {
      real = await realpath(abs);
    } catch {
      throw blocked(rawDir, "write", "dangling symlink");
    }
    if (isDenied(real, policy)) throw blocked(rawDir, "write", "inside a denied path");
    await ensureAccess(rawDir, real, "write", "dir", policy);
    return real;
  }

  let ancestor = dirname(abs);
  while (true) {
    try {
      await lstat(ancestor);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw err;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw blocked(rawDir, "write", "no existing ancestor");
      ancestor = parent;
      continue;
    }
    let realAncestor: string;
    try {
      realAncestor = await realpath(ancestor);
    } catch {
      throw blocked(rawDir, "write", "dangling symlink in parent path");
    }
    if (isDenied(realAncestor, policy)) throw blocked(rawDir, "write", "inside a denied path");
    const suffix = relative(ancestor, abs);
    const candidate = suffix === "" ? realAncestor : resolve(realAncestor, suffix);
    if (isDenied(candidate, policy)) throw blocked(rawDir, "write", "inside a denied path");
    await ensureAccess(rawDir, candidate, "write", "dir", policy);
    return candidate;
  }
}

/** Resolve a file path for writing (existing file or new leaf in a writable dir). */
export async function resolveWritePath(rawPath: string, policy: SandboxPathPolicy): Promise<string> {
  const abs = toAbsolutePath(rawPath, policy.platform, process.cwd());
  validatePlatformPath(abs, "write", policy);
  if (isDenied(abs, policy)) throw blocked(rawPath, "write", "inside a denied path");

  let existing;
  try {
    existing = await lstat(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw err;
    existing = undefined;
  }

  if (existing) {
    let real: string;
    try {
      real = await realpath(abs);
    } catch {
      throw blocked(rawPath, "write", "dangling symlink");
    }
    if (isDenied(real, policy)) throw blocked(rawPath, "write", "inside a denied path");
    await ensureAccess(rawPath, real, "write", "file", policy);
    return real;
  }

  const parent = await resolveWritableDir(dirname(abs), policy);
  const candidate = resolve(parent, basename(abs));
  if (isDenied(candidate, policy)) throw blocked(rawPath, "write", "inside a denied path");
  await ensureAccess(rawPath, candidate, "write", "file", policy);
  return candidate;
}

/** True when two paths address the same file (exported for tests/diagnostics). */
export function pathsEqual(a: string, b: string, platform: PlatformInfo = hostPlatform()): boolean {
  return samePath(a, b, platform);
}
