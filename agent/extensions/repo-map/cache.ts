// cache.ts — per-file AST summaries cached by (path, mtime, size).
//
// One JSON file per (repo namespace, worktree) under agent/repo-map. Parsed
// summaries are pure data; no file bodies are stored. Writes are atomic.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ParsedFile, ParsedSymbol } from "./symbols.ts";

export interface FileSummary extends ParsedFile {
  path: string;
  mtimeMs: number;
  size: number;
}

interface CacheDocument {
  version: 1;
  namespace: string;
  worktreeId: string;
  entries: Record<string, FileSummary>;
}

export function repoMapCachePath(agentDir: string, namespace: string, worktreeId: string): string {
  return join(agentDir, "repo-map", `${namespace}-${worktreeId}.json`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseSymbol(value: unknown): ParsedSymbol | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value["name"] !== "string" || typeof value["kind"] !== "string" || typeof value["signature"] !== "string") {
    return undefined;
  }
  if (typeof value["line"] !== "number") return undefined;
  return {
    name: value["name"],
    kind: value["kind"] as ParsedSymbol["kind"],
    line: value["line"],
    signature: value["signature"],
    ...(typeof value["container"] === "string" ? { container: value["container"] } : {}),
    exported: value["exported"] === true,
  };
}

function parseSummary(value: unknown): FileSummary | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value["path"] !== "string" || typeof value["mtimeMs"] !== "number" || typeof value["size"] !== "number") {
    return undefined;
  }
  const symbols: ParsedSymbol[] = [];
  if (Array.isArray(value["symbols"])) {
    for (const raw of value["symbols"]) {
      const symbol = parseSymbol(raw);
      if (symbol) symbols.push(symbol);
    }
  }
  const imports = Array.isArray(value["imports"])
    ? value["imports"].filter((entry): entry is string => typeof entry === "string")
    : [];
  const refs: Record<string, number> = {};
  if (isRecord(value["refs"])) {
    for (const [key, count] of Object.entries(value["refs"])) {
      if (typeof count === "number") refs[key] = count;
    }
  }
  return { path: value["path"], mtimeMs: value["mtimeMs"], size: value["size"], symbols, imports, refs };
}

export class RepoMapCache {
  private readonly filePath: string;
  private readonly entries: Map<string, FileSummary>;
  private dirty = false;

  private constructor(filePath: string, entries: Map<string, FileSummary>) {
    this.filePath = filePath;
    this.entries = entries;
  }

  static async load(
    agentDir: string,
    namespace: string,
    worktreeId: string,
  ): Promise<RepoMapCache> {
    const filePath = repoMapCachePath(agentDir, namespace, worktreeId);
    try {
      const raw = JSON.parse(await readFile(filePath, "utf8")) as unknown;
      const entries = new Map<string, FileSummary>();
      if (isRecord(raw) && raw["version"] === 1 && isRecord(raw["entries"])) {
        for (const [path, value] of Object.entries(raw["entries"])) {
          const summary = parseSummary(value);
          if (summary) entries.set(path, summary);
        }
      }
      return new RepoMapCache(filePath, entries);
    } catch {
      return new RepoMapCache(filePath, new Map());
    }
  }

  get(path: string, mtimeMs: number, size: number): FileSummary | undefined {
    const entry = this.entries.get(path);
    if (!entry) return undefined;
    if (entry.mtimeMs !== mtimeMs || entry.size !== size) return undefined;
    return entry;
  }

  set(summary: FileSummary): void {
    this.entries.set(summary.path, summary);
    this.dirty = true;
  }

  /** Drop entries for files that no longer exist. */
  prune(paths: ReadonlySet<string>): void {
    for (const path of [...this.entries.keys()]) {
      if (!paths.has(path)) {
        this.entries.delete(path);
        this.dirty = true;
      }
    }
  }

  get size(): number {
    return this.entries.size;
  }

  async save(namespace: string, worktreeId: string): Promise<void> {
    if (!this.dirty) return;
    const document: CacheDocument = {
      version: 1,
      namespace,
      worktreeId,
      entries: Object.fromEntries([...this.entries.entries()].sort(([a], [b]) => a.localeCompare(b))),
    };
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temp = `${this.filePath}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(document), { encoding: "utf8", mode: 0o600 });
    await rename(temp, this.filePath);
    this.dirty = false;
  }
}
