// lock.ts — read-only test lock + hash integrity checks. Pure.

import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { isTestPath } from "./scan.ts";

export interface TestLock {
  /** Workspace-relative normalized paths, sorted. */
  paths: string[];
  /** path → sha256 (full hex). */
  hashes: Record<string, string>;
}

export interface LockChange {
  path: string;
  kind: "missing" | "modified";
}

export function sha256(text: string | Uint8Array): string {
  return createHash("sha256").update(text).digest("hex");
}

export function normalizeWorkspacePath(workspace: string, raw: string): string | undefined {
  const cleaned = raw.trim().replace(/^@/, "");
  if (cleaned === "") return undefined;
  const absolute = isAbsolute(cleaned) ? resolve(cleaned) : resolve(workspace, cleaned);
  const rel = relative(workspace, absolute).split("\\").join("/");
  if (rel === "" || rel.startsWith("../") || rel.startsWith("/") || /^[A-Za-z]:\//.test(rel)) return undefined;
  return rel;
}

export function lockTests(files: ReadonlyMap<string, string>): TestLock {
  const paths = [...files.keys()].map((path) => path.replace(/\\/g, "/")).sort();
  const hashes: Record<string, string> = {};
  for (const path of paths) hashes[path] = sha256(files.get(path) ?? "");
  return { paths, hashes };
}

export function verifyTestLock(lock: TestLock, current: ReadonlyMap<string, string>): LockChange[] {
  const changes: LockChange[] = [];
  for (const path of lock.paths) {
    const content = current.get(path);
    if (content === undefined) changes.push({ path, kind: "missing" });
    else if (sha256(content) !== lock.hashes[path]) changes.push({ path, kind: "modified" });
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path) || a.kind.localeCompare(b.kind));
}

export function isLockedPath(lock: TestLock | undefined, path: string): boolean {
  if (!lock) return false;
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  return lock.paths.includes(normalized) || lock.paths.some((entry) => entry.endsWith(`/${normalized}`));
}

export function shouldLock(path: string): boolean {
  return isTestPath(path) || /\.snap$/i.test(path);
}

const MUTATING_BASH_RE =
  /(?:^|[;&|]\s*)(?:sed\s+-i|perl\s+-[a-zA-Z]*i|rm\b|mv\b|cp\b|tee\b|truncate\b|dd\b|git\s+(?:checkout|restore|reset|clean|apply)\b|patch\b|install\b)/;

/** True when a shell command can mutate a locked test path. */
export function bashTouchesLocked(command: string, lock: TestLock | undefined): boolean {
  if (!lock || lock.paths.length === 0) return false;
  if (!MUTATING_BASH_RE.test(command)) return false;
  for (const path of lock.paths) {
    const base = path.split("/").at(-1) ?? path;
    if (command.includes(path) || (base.length > 3 && command.includes(base))) return true;
  }
  // Broad destructive commands can remove test files without naming them.
  return /\bgit\s+(?:clean|reset\s+--hard)\b|\brm\s+-[a-zA-Z]*r[a-zA-Z]*\s+(?:\.|test|tests|__tests__)\b/.test(command);
}

export function bashIsMutating(command: string): boolean {
  return MUTATING_BASH_RE.test(command);
}

/** Paths under test directories that a command names explicitly. */
export function namedTestPaths(command: string, workspace: string): string[] {
  const found: string[] = [];
  for (const raw of command.split(/\s+/)) {
    const token = raw.replace(/^['"]|['"]$/g, "");
    if (!/[/.]/.test(token)) continue;
    const rel = normalizeWorkspacePath(workspace, token);
    if (rel !== undefined && isTestPath(rel) && !found.includes(rel)) found.push(rel);
  }
  return found.sort();
}
