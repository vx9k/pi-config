// guard.ts — path policy for file tools (pure Node, no pi imports).
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

export interface SandboxPathPolicy {
  readableRoots: string[];
  writableRoots: string[];
  denyLexical: string[];
  denyCanonical: string[];
}

export interface PathPolicyOptions {
  workspace: string;
  home: string;
  extraReadable: readonly string[];
  extraWritable: readonly string[];
  denyPaths: readonly string[];
}

export function expandTilde(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return resolve(home, path.slice(2));
  return path;
}

/** Expand `~` and `$VAR` / `${VAR}` references from the provided environment. */
export function expandHomeAndEnv(path: string, home: string, env: Record<string, string | undefined>): string {
  const withHome = expandTilde(path, home);
  return withHome.replace(
    /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g,
    (match: string, braced: string | undefined, bare: string | undefined) => {
      const name = braced ?? bare;
      const value = name === undefined ? undefined : env[name];
      return value !== undefined && value !== "" ? value : match;
    },
  );
}

export function isInside(candidate: string, root: string): boolean {
  const c = resolve(candidate);
  const r = resolve(root);
  if (c === r) return true;
  const prefix = r.endsWith(sep) ? r : r + sep;
  return c.startsWith(prefix);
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

function resolveFrom(base: string, path: string, home: string): string {
  const expanded = expandTilde(path, home);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded);
}

export async function createPathPolicy(options: PathPolicyOptions): Promise<SandboxPathPolicy> {
  const home = resolve(options.home);
  const workspace = await canonicalOrResolved(resolve(options.workspace));
  const readableRoots: string[] = [workspace];
  const writableRoots: string[] = [workspace];

  for (const root of options.extraReadable) {
    const abs = resolveFrom(workspace, root, home);
    readableRoots.push(await canonicalOrResolved(abs));
  }
  for (const root of options.extraWritable) {
    const abs = resolveFrom(workspace, root, home);
    writableRoots.push(await canonicalOrResolved(abs));
  }

  const denyLexical = unique(options.denyPaths.map((p) => resolveFrom(home, p, home)));
  const denyCanonical: string[] = [];
  for (const denied of denyLexical) {
    denyCanonical.push(await canonicalOrResolved(denied));
  }

  return {
    readableRoots: unique(readableRoots),
    writableRoots: unique(writableRoots),
    denyLexical,
    denyCanonical: unique(denyCanonical),
  };
}

function isDenied(candidate: string, policy: SandboxPathPolicy): boolean {
  return [...policy.denyLexical, ...policy.denyCanonical].some((denied) => isInside(candidate, denied));
}

function isAllowed(candidate: string, roots: readonly string[]): boolean {
  return roots.some((root) => isInside(candidate, root));
}

function blocked(rawPath: string, mode: "read" | "write"): Error {
  return new Error(
    `Sandbox: ${mode} blocked for "${rawPath}" (outside allowed ${mode === "read" ? "readable" : "writable"} roots or protected path).`,
  );
}

export async function resolveReadPath(rawPath: string, policy: SandboxPathPolicy): Promise<string> {
  const abs = resolve(rawPath);
  if (isDenied(abs, policy)) throw blocked(rawPath, "read");
  const real = await realpath(abs);
  if (isDenied(real, policy)) throw blocked(rawPath, "read");
  if (!isAllowed(real, policy.readableRoots)) throw blocked(rawPath, "read");
  return real;
}

/** Resolve an existing or not-yet-existing directory for recursive mkdir. */
export async function resolveWritableDir(rawDir: string, policy: SandboxPathPolicy): Promise<string> {
  const abs = resolve(rawDir);
  if (isDenied(abs, policy)) throw blocked(rawDir, "write");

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
      // Dangling symlink.
      throw blocked(rawDir, "write");
    }
    if (isDenied(real, policy)) throw blocked(rawDir, "write");
    if (!isAllowed(real, policy.writableRoots)) throw blocked(rawDir, "write");
    return real;
  }

  // Walk up to the nearest existing ancestor and canonicalize it, then append
  // the non-existent suffix. This catches symlink escapes in existing parents.
  let ancestor = dirname(abs);
  while (true) {
    let stat;
    try {
      stat = await lstat(ancestor);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw err;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw blocked(rawDir, "write");
      ancestor = parent;
      continue;
    }
    if (!stat) throw blocked(rawDir, "write");
    let realAncestor: string;
    try {
      realAncestor = await realpath(ancestor);
    } catch {
      throw blocked(rawDir, "write");
    }
    if (isDenied(realAncestor, policy)) throw blocked(rawDir, "write");
    if (!isAllowed(realAncestor, policy.writableRoots)) throw blocked(rawDir, "write");
    const suffix = relative(ancestor, abs);
    const candidate = resolve(realAncestor, suffix);
    if (isDenied(candidate, policy)) throw blocked(rawDir, "write");
    if (!isAllowed(candidate, policy.writableRoots)) throw blocked(rawDir, "write");
    return candidate;
  }
}

export async function resolveWritePath(rawPath: string, policy: SandboxPathPolicy): Promise<string> {
  const abs = resolve(rawPath);
  if (isDenied(abs, policy)) throw blocked(rawPath, "write");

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
      // Dangling symlink: refuse to write through it.
      throw blocked(rawPath, "write");
    }
    if (isDenied(real, policy)) throw blocked(rawPath, "write");
    if (!isAllowed(real, policy.writableRoots)) throw blocked(rawPath, "write");
    return real;
  }

  const parent = await resolveWritableDir(dirname(abs), policy);
  const candidate = resolve(parent, basename(abs));
  if (isDenied(candidate, policy)) throw blocked(rawPath, "write");
  if (!isAllowed(candidate, policy.writableRoots)) throw blocked(rawPath, "write");
  return candidate;
}
