// keys.ts — canonical cache/context keys shared by repo-map, checkpoints,
// sub-agents and epistemic memory.
//
// Every persisted or correlated artefact uses the same identity:
//   (repo_namespace, worktree_id, git_sha, file_path, symbol_id)
// Paths are workspace-relative POSIX paths; ids are short stable hashes.
// Deterministic ordering helpers live here too so injected blocks and cache
// filenames do not depend on map/readdir order.

import { createHash } from "node:crypto";
import { relative } from "node:path";

export interface RepoIdentity {
  /** Stable repo identity (remote URL, else root path). */
  namespace: string;
  /** Stable identity of this checkout/worktree. */
  worktreeId: string;
  /** HEAD at the time the identity was resolved, or null outside git. */
  gitSha: string | null;
  /** Absolute workspace root. */
  root: string;
}

export interface CanonicalKey {
  namespace: string;
  worktreeId: string;
  gitSha: string | null;
  filePath: string;
  symbolId: string | null;
}

export function hashId(input: string, length = 12): string {
  return createHash("sha256").update(input).digest("hex").slice(0, Math.max(4, length));
}

/** Workspace-relative POSIX path; keeps `..` for outside paths (never used for writes). */
export function relativePosix(root: string, filePath: string): string {
  const rel = relative(root, filePath);
  return rel.split(/[\\/]/).join("/");
}

export function isRelativeInside(relPath: string): boolean {
  return relPath !== "" && !relPath.startsWith("../") && !relPath.startsWith("/") && !/^[A-Za-z]:\//.test(relPath);
}

/** Normalize a remote URL so https/ssh/scp forms of the same repo collapse. */
export function normalizeRemoteUrl(url: string): string {
  return url
    .trim()
    .replace(/^git\+/, "")
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/^[^@/]+@([^/:]+):/, "$1/")
    .replace(/^[^@/]+@([^/]+)\//, "$1/")
    .replace(/^\.\//, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

export function repoIdentity(input: {
  root: string;
  remoteUrl?: string | null | undefined;
  gitSha?: string | null | undefined;
  worktreePath?: string | undefined;
}): RepoIdentity {
  const remote = input.remoteUrl && input.remoteUrl.trim() !== "" ? normalizeRemoteUrl(input.remoteUrl) : "";
  const namespace = hashId(remote !== "" ? `remote:${remote}` : `root:${input.root}`, 16);
  const worktreeId = hashId(`worktree:${input.worktreePath ?? input.root}`, 16);
  return {
    namespace,
    worktreeId,
    gitSha: input.gitSha ?? null,
    root: input.root,
  };
}

export function canonicalKey(
  identity: Pick<RepoIdentity, "namespace" | "worktreeId" | "gitSha">,
  filePath: string,
  symbolId?: string | null,
): CanonicalKey {
  return {
    namespace: identity.namespace,
    worktreeId: identity.worktreeId,
    gitSha: identity.gitSha,
    filePath,
    symbolId: symbolId ?? null,
  };
}

export function keyString(key: CanonicalKey): string {
  return [key.namespace, key.worktreeId, key.gitSha ?? "-", key.filePath, key.symbolId ?? "-"].join("|");
}

export function compareCanonicalKeys(a: CanonicalKey, b: CanonicalKey): number {
  return (
    a.namespace.localeCompare(b.namespace) ||
    a.worktreeId.localeCompare(b.worktreeId) ||
    (a.gitSha ?? "").localeCompare(b.gitSha ?? "") ||
    a.filePath.localeCompare(b.filePath) ||
    (a.symbolId ?? "").localeCompare(b.symbolId ?? "")
  );
}

/** Sort by a string key deterministically (stable on ties). */
export function stableSortBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  return items
    .map((item, index) => ({ item, index, value: key(item) }))
    .sort((a, b) => a.value.localeCompare(b.value) || a.index - b.index)
    .map((entry) => entry.item);
}

/** Stable JSON value ordering for cache keys and snapshots. */
export function canonicalJson(value: unknown): string {
  const sort = (input: unknown, stack: WeakSet<object>): unknown => {
    if (Array.isArray(input)) return input.map((item) => sort(item, stack));
    if (input === null || typeof input !== "object") return input;
    if (stack.has(input)) throw new TypeError("Converting circular structure to JSON");
    stack.add(input);
    const record = input as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) out[key] = sort(record[key], stack);
    stack.delete(input);
    return out;
  };
  const encoded: unknown = JSON.stringify(sort(value, new WeakSet<object>()));
  return typeof encoded === "string" ? encoded : "null";
}

/** Short id for a symbol within its file: stable across line shifts where possible. */
export function symbolId(kind: string, name: string, container?: string | null): string {
  return hashId(`${kind}:${container ?? ""}:${name}`, 10);
}
