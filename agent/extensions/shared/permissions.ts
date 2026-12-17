// permissions.ts — deny-by-default filesystem permissions and folder trust.
//
// The sandbox starts with **no** user paths. Access is granted at runtime:
//   • folder trust ("Do you trust this folder?") grants the workspace,
//   • a per-path prompt grants read or write for one path,
//   • `/permissions allow <path>` grants from the command line.
//
// Grants are in-memory for the session or persisted (`permissions-state.json`,
// git-ignored). Credential paths are hard-denied and can never be granted. All
// matching is case-aware per platform, so a grant cannot be bypassed by changing
// path case on Windows or macOS.
import {
  isInsidePath as isInsidePlatformPath,
  normalizePathForCompare,
  samePath as samePlatformPath,
  type PlatformInfo,
} from "./platform.ts";

export type AccessMode = "read" | "write";
export type GrantScope = "session" | "always";
export type GrantSource = "trust" | "prompt" | "config" | "pi" | "cli";
export type AccessDecision = "allowed" | "denied" | "protected";

export interface PermissionGrant {
  path: string;
  mode: AccessMode;
  scope: GrantScope;
  source: GrantSource;
  addedAt: string;
}

export interface TrustedFolder {
  path: string;
  access: AccessMode;
  scope: GrantScope;
  source: "prompt" | "pi" | "config";
  trustedAt: string;
}

export interface PermissionStateFile {
  version: 1;
  folders: TrustedFolder[];
  grants: PermissionGrant[];
}

export type PermissionPlatform = Pick<PlatformInfo, "isWindows" | "caseInsensitive" | "pathSeparator">;

export interface PermissionStoreOptions {
  platform: PermissionPlatform;
  home: string;
  /** Paths that can never be granted (pi secrets, SSH keys, cloud credentials). */
  protectedPaths: readonly string[];
  /** Roots that may never be granted wholesale (`/`, `C:\`, `$HOME`, `C:\Users`). */
  forbiddenRoots?: readonly string[] | undefined;
  maxGrants?: number | undefined;
  /** Clock injection for deterministic tests. */
  now?: (() => Date) | undefined;
}

export const MAX_GRANTS_DEFAULT = 200;

const SOURCES: readonly GrantSource[] = ["trust", "prompt", "config", "pi", "cli"];
const FOLDER_SOURCES: readonly TrustedFolder["source"][] = ["prompt", "pi", "config"];

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function accessMode(value: unknown): AccessMode | undefined {
  return value === "read" || value === "write" ? value : undefined;
}

function grantScope(value: unknown): GrantScope | undefined {
  return value === "session" || value === "always" ? value : undefined;
}

function text(value: unknown, max = 4096): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > max) return undefined;
  return trimmed;
}

/** Parse a persisted permissions state file, dropping anything invalid. */
export function parsePermissionState(raw: unknown): PermissionStateFile {
  const root = asRecord(raw);
  const folders: TrustedFolder[] = [];
  const grants: PermissionGrant[] = [];
  const folderList = Array.isArray(root["folders"]) ? root["folders"] : [];
  for (const entry of folderList) {
    const item = asRecord(entry);
    const path = text(item["path"]);
    const access = accessMode(item["access"]);
    const scope = grantScope(item["scope"]);
    const source = item["source"];
    if (path === undefined || access === undefined || scope === undefined) continue;
    if (typeof source !== "string" || !(FOLDER_SOURCES as readonly string[]).includes(source)) continue;
    folders.push({
      path,
      access,
      scope,
      source: source as TrustedFolder["source"],
      trustedAt: text(item["trustedAt"], 64) ?? new Date(0).toISOString(),
    });
  }
  const grantList = Array.isArray(root["grants"]) ? root["grants"] : [];
  for (const entry of grantList) {
    const item = asRecord(entry);
    const path = text(item["path"]);
    const mode = accessMode(item["mode"]);
    const scope = grantScope(item["scope"]);
    const source = item["source"];
    if (path === undefined || mode === undefined || scope === undefined) continue;
    if (typeof source !== "string" || !(SOURCES as readonly string[]).includes(source)) continue;
    grants.push({
      path,
      mode,
      scope,
      source: source as GrantSource,
      addedAt: text(item["addedAt"], 64) ?? new Date(0).toISOString(),
    });
  }
  return { version: 1, folders, grants };
}

/** Parse persisted state JSON, tolerating the UTF-8 BOM PowerShell 5.1 writes. */
export function parsePermissionStateText(text: string): PermissionStateFile {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return parsePermissionState(JSON.parse(body));
}

/** Write grant mode that satisfies a requested mode (`write` implies `read`). */
export function modeSatisfies(granted: AccessMode, requested: AccessMode): boolean {
  if (granted === "write") return true;
  return requested === "read";
}

function rootOf(path: string, options: Pick<PermissionStoreOptions, "platform">): string {
  if (options.platform.isWindows) {
    const normalized = path.replace(/\//g, "\\");
    const drive = /^([A-Za-z]:)/.exec(normalized);
    return drive ? `${drive[1] ?? "C:"}\\` : normalized;
  }
  return "/";
}

/** Options needed to decide whether a path is too broad to grant. */
export type ForbiddenRootOptions = Pick<PermissionStoreOptions, "platform" | "forbiddenRoots">;

/**
 * True for `/` and drive roots. `$HOME` is deliberately *not* forbidden: pi is
 * often started from the home directory, and the user answers an explicit trust
 * prompt for it (with a stronger warning) like any other folder.
 */
export function isForbiddenRoot(path: string, options: ForbiddenRootOptions): boolean {
  const forbidden = [...(options.forbiddenRoots ?? []), rootOf(path, options)];
  return forbidden.some((root) => samePlatformPath(path, root, options.platform));
}

export class PermissionStore {
  private readonly options: PermissionStoreOptions;
  private readonly alwaysFolders: TrustedFolder[];
  private readonly sessionFolders: TrustedFolder[];
  private readonly alwaysGrants: PermissionGrant[];
  private readonly sessionGrants: PermissionGrant[];

  constructor(options: PermissionStoreOptions, state?: PermissionStateFile) {
    this.options = options;
    const parsed = state ?? { version: 1, folders: [], grants: [] };
    this.alwaysFolders = parsed.folders.filter((folder) => folder.scope === "always");
    this.sessionFolders = parsed.folders.filter((folder) => folder.scope === "session");
    this.alwaysGrants = parsed.grants.filter((grant) => grant.scope === "always");
    this.sessionGrants = parsed.grants.filter((grant) => grant.scope === "session");
  }

  private now(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }

  /** Every folder that currently grants access. */
  folders(): readonly TrustedFolder[] {
    return [...this.alwaysFolders, ...this.sessionFolders];
  }

  /** Every grant that currently applies (persisted first). */
  grants(): readonly PermissionGrant[] {
    return [...this.alwaysGrants, ...this.sessionGrants];
  }

  /** True when a trusted folder contains this path (or is the path). */
  isTrustedFolder(path: string): boolean {
    return this.folders().some((folder) => isInsidePlatformPath(path, folder.path, this.options.platform));
  }

  /** Widest access granted by a trusted folder containing `path`. */
  folderAccess(path: string): AccessMode | undefined {
    let best: AccessMode | undefined;
    for (const folder of this.folders()) {
      if (!isInsidePlatformPath(path, folder.path, this.options.platform)) continue;
      if (folder.access === "write") return "write";
      best = "read";
    }
    return best;
  }

  /** Is this path one of the hard-denied credential locations? */
  isProtected(path: string): boolean {
    return this.options.protectedPaths.some((protectedPath) =>
      isInsidePlatformPath(path, protectedPath, this.options.platform),
    );
  }

  /** Is this path too broad to grant (root, home, user profile)? */
  isForbidden(path: string): boolean {
    return isForbiddenRoot(path, this.options);
  }

  /**
   * Can the current grants satisfy `path` for `mode`? Protected paths always
   * win over grants, including grants that were persisted before the path
   * became protected.
   */
  check(path: string, mode: AccessMode): AccessDecision {
    if (this.isProtected(path)) return "protected";
    const folders = this.folderAccess(path);
    if (folders !== undefined && modeSatisfies(folders, mode)) return "allowed";
    const satisfied = this.grants().some(
      (grant) => modeSatisfies(grant.mode, mode) && isInsidePlatformPath(path, grant.path, this.options.platform),
    );
    return satisfied ? "allowed" : "denied";
  }

  /** Grant access to a folder, replacing a narrower grant for the same path. */
  trustFolder(
    path: string,
    access: AccessMode,
    scope: GrantScope,
    source: TrustedFolder["source"],
  ): TrustedFolder | undefined {
    if (this.isProtected(path) || this.isForbidden(path)) return undefined;
    const existingIndex = this.folderListFor(scope).findIndex((folder) =>
      samePlatformPath(folder.path, path, this.options.platform),
    );
    const folder: TrustedFolder = { path, access, scope, source, trustedAt: this.now() };
    if (existingIndex === -1) {
      this.folderListFor(scope).push(folder);
    } else {
      this.folderListFor(scope)[existingIndex] = folder;
    }
    return folder;
  }

  /** Grant one path (file or directory) for the given scope. */
  grant(path: string, mode: AccessMode, scope: GrantScope, source: GrantSource): PermissionGrant | undefined {
    if (this.isProtected(path) || this.isForbidden(path)) return undefined;
    const list = scope === "always" ? this.alwaysGrants : this.sessionGrants;
    const max = this.options.maxGrants ?? MAX_GRANTS_DEFAULT;
    const existingIndex = list.findIndex((grant) => samePlatformPath(grant.path, path, this.options.platform));
    if (existingIndex === -1 && this.grants().length >= max) return undefined;
    const grant: PermissionGrant = { path, mode, scope, source, addedAt: this.now() };
    if (existingIndex === -1) {
      list.push(grant);
    } else {
      const existing = list[existingIndex];
      // Never downgrade an existing wider grant.
      if (existing?.mode === "write") return existing;
      list[existingIndex] = grant;
    }
    return grant;
  }

  /** Promote a session grant to a persisted one. */
  remember(path: string): boolean {
    const grant = [...this.grants()].find(
      (entry) => samePlatformPath(entry.path, path, this.options.platform),
    );
    if (grant === undefined || grant.scope === "always") return grant !== undefined;
    const created = this.grant(grant.path, grant.mode, "always", grant.source);
    if (created === undefined) return false;
    this.revokeSession(grant.path);
    return true;
  }

  /** Remove a grant or trusted folder, including anything beneath it. */
  revoke(path: string): boolean {
    const before = this.grants().length + this.folders().length;
    const keep = (entry: { path: string }) =>
      !isInsidePlatformPath(path, entry.path, this.options.platform) &&
      !isInsidePlatformPath(entry.path, path, this.options.platform);
    this.removeWhere(this.alwaysFolders, keep);
    this.removeWhere(this.sessionFolders, keep);
    this.removeWhere(this.alwaysGrants, keep);
    this.removeWhere(this.sessionGrants, keep);
    return this.grants().length + this.folders().length !== before;
  }

  /** Drop all session-scoped grants and folder trust (e.g. on `/permissions reset`). */
  clearSession(): void {
    this.sessionFolders.length = 0;
    this.sessionGrants.length = 0;
  }

  /** Serialize persisted state (session grants are intentionally dropped). */
  toJSON(): PermissionStateFile {
    return {
      version: 1,
      folders: this.alwaysFolders.map((folder) => ({ ...folder })),
      grants: this.alwaysGrants.map((grant) => ({ ...grant })),
    };
  }

  /** Normalized key for de-duplicating prompts across parallel tool calls. */
  key(path: string, mode: AccessMode): string {
    return `${mode}:${normalizePathForCompare(path, this.options.platform)}`;
  }

  private folderListFor(scope: GrantScope): TrustedFolder[] {
    return scope === "always" ? this.alwaysFolders : this.sessionFolders;
  }

  private removeWhere<T extends { path: string }>(list: T[], keep: (entry: T) => boolean): void {
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const entry = list[index];
      if (entry !== undefined && !keep(entry)) list.splice(index, 1);
    }
  }

  private revokeSession(path: string): void {
    this.removeWhere(this.sessionGrants, (grant) => !samePlatformPath(grant.path, path, this.options.platform));
  }
}

/** Human-readable explanation for a denied access attempt. */
export function permissionDeniedMessage(path: string, mode: AccessMode, decision: AccessDecision): string {
  if (decision === "protected") {
    return `Sandbox: ${mode} blocked for "${path}" (protected credential path).`;
  }
  return (
    `Sandbox: ${mode} blocked for "${path}" (no permission grant).\n` +
    `Grant it with /permissions allow ${mode === "write" ? "--write " : ""}"${path}" or answer the permission prompt.`
  );
}

/** One-line summary used by `/permissions list`. */
export function describeGrant(grant: PermissionGrant): string {
  return `${grant.mode.padEnd(5)} ${grant.scope.padEnd(7)} ${grant.path} (${grant.source})`;
}
