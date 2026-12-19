// store.ts — SQLite-backed epistemic memory (node:sqlite, no dependencies).
//
// Scoping is explicit: `global`, `repo:<id>`, `worktree:<id>`. Writes are
// curated (tools/verification), never every turn. Facts are anchored to file
// hashes and git SHAs; contradictions create edges instead of overwriting.

import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { hashId } from "../../shared/keys.ts";
import { freshnessOf } from "./freshness.ts";
import { assertNoSecret } from "./secret.ts";
import {
  isEdgeKind,
  isMemoryKind,
  isValidNamespace,
  type Contradiction,
  type MemoryEdge,
  type MemoryEdgeKind,
  type MemoryNode,
  type MemoryQuery,
  type MemoryQueryResult,
  type MemoryStatus,
  type MemoryWriteInput,
} from "./types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  file_path TEXT,
  file_hash TEXT,
  symbol_id TEXT,
  git_sha TEXT,
  checkpoint_id TEXT,
  status TEXT NOT NULL,
  confidence REAL NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  verified_at INTEGER
);
CREATE INDEX IF NOT EXISTS nodes_ns ON nodes(namespace, kind);
CREATE INDEX IF NOT EXISTS nodes_file ON nodes(namespace, file_path);
CREATE TABLE IF NOT EXISTS edges (
  from_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  to_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (from_id, to_id, kind)
);
CREATE INDEX IF NOT EXISTS edges_kind ON edges(kind);
`;

export interface MemoryWriteResult {
  node: MemoryNode;
  contradiction: boolean;
  warnings: string[];
}

export interface MemoryStats {
  nodes: number;
  edges: number;
  byKind: Record<string, number>;
  byStatus: Record<string, number>;
}

function str(row: Record<string, SQLOutputValue>, key: string): string | undefined {
  const value = row[key];
  return typeof value === "string" ? value : undefined;
}

function num(row: Record<string, SQLOutputValue>, key: string): number | undefined {
  const value = row[key];
  return typeof value === "number" ? value : undefined;
}

function rowToNode(row: Record<string, SQLOutputValue>): MemoryNode | undefined {
  const id = str(row, "id");
  const namespace = str(row, "namespace");
  const kind = str(row, "kind");
  const title = str(row, "title");
  const body = str(row, "body");
  const status = str(row, "status");
  if (!id || !namespace || !kind || !title || !body || !status || !isMemoryKind(kind)) return undefined;
  return {
    id,
    namespace,
    kind,
    title,
    body,
    status: status as MemoryStatus,
    confidence: num(row, "confidence") ?? 0.7,
    weight: num(row, "confidence") ?? 0.7,
    createdAt: num(row, "created_at") ?? 0,
    updatedAt: num(row, "updated_at") ?? 0,
    anchor: {
      ...(str(row, "file_path") !== undefined ? { filePath: str(row, "file_path") } : {}),
      ...(str(row, "file_hash") !== undefined ? { fileHash: str(row, "file_hash") } : {}),
      ...(str(row, "symbol_id") !== undefined ? { symbolId: str(row, "symbol_id") } : {}),
      ...(str(row, "git_sha") !== undefined ? { gitSha: str(row, "git_sha") } : {}),
    },
    ...(str(row, "checkpoint_id") !== undefined ? { checkpointId: str(row, "checkpoint_id") } : {}),
    ...(num(row, "verified_at") !== undefined ? { verifiedAt: num(row, "verified_at") } : {}),
  };
}

export interface MemoryStoreOptions {
  agentDir: string;
  now?: (() => number) | undefined;
}

export class MemoryStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(options: MemoryStoreOptions) {
    const dir = join(options.agentDir, "memory");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "epistemic.db");
    this.now = options.now ?? (() => Date.now());
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode=WAL;");
    this.db.exec("PRAGMA foreign_keys=ON;");
    this.db.exec("PRAGMA busy_timeout=3000;");
    this.db.exec(SCHEMA);
    try {
      chmodSync(path, 0o600);
    } catch {
      // Best effort on platforms without POSIX modes.
    }
  }

  close(): void {
    this.db.close();
  }

  private get(id: string): MemoryNode | undefined {
    const row = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(id);
    return row ? rowToNode(row) : undefined;
  }

  private insertEdge(from: string, to: string, kind: MemoryEdgeKind, at: number): void {
    this.db
      .prepare("INSERT OR IGNORE INTO edges (from_id, to_id, kind, created_at) VALUES (?, ?, ?, ?)")
      .run(from, to, kind, at);
  }

  /** Curated write with contradiction detection. */
  write(input: MemoryWriteInput): MemoryWriteResult {
    if (!isValidNamespace(input.namespace)) throw new Error(`memory: invalid namespace "${input.namespace}".`);
    if (!isMemoryKind(input.kind)) throw new Error(`memory: invalid kind "${String(input.kind)}".`);
    const title = input.title.trim().slice(0, 240);
    const body = input.body.trim().slice(0, 8000);
    if (title === "" || body === "") throw new Error("memory_write requires a non-empty title and body.");
    assertNoSecret(`${title}\n${body}`);
    const now = this.now();
    const anchor = input.anchor ?? {};
    const baseId = hashId(
      `${input.namespace}|${input.kind}|${title}|${anchor.filePath ?? ""}|${anchor.symbolId ?? ""}`,
      20,
    );
    const existing = this.get(baseId);
    if (existing && input.replaceExisting === true) {
      this.db
        .prepare(
          "UPDATE nodes SET body = ?, status = ?, confidence = ?, updated_at = ?, verified_at = ?, checkpoint_id = ?, git_sha = ? WHERE id = ?",
        )
        .run(
          body,
          input.status ?? existing.status,
          input.confidence ?? existing.confidence,
          now,
          now,
          input.checkpointId ?? existing.checkpointId ?? null,
          anchor.gitSha ?? existing.anchor.gitSha ?? null,
          existing.id,
        );
      return { node: this.get(existing.id) ?? existing, contradiction: false, warnings: [] };
    }
    if (existing) {
      if (existing.body === body) {
        this.db
          .prepare("UPDATE nodes SET updated_at = ?, verified_at = ?, confidence = ? WHERE id = ?")
          .run(now, now, Math.max(existing.confidence, input.confidence ?? existing.confidence), existing.id);
        return { node: this.get(baseId) ?? existing, contradiction: false, warnings: [] };
      }
      const conflictingId = hashId(`${baseId}|${body}`, 20);
      const duplicate = this.get(conflictingId);
      if (duplicate) {
        this.db.prepare("UPDATE nodes SET updated_at = ?, verified_at = ? WHERE id = ?").run(now, now, duplicate.id);
        return { node: duplicate, contradiction: true, warnings: ["a matching contradiction already exists"] };
      }
      const node: MemoryNode = {
        id: conflictingId,
        namespace: input.namespace,
        kind: input.kind,
        title,
        body,
        anchor,
        status: input.status ?? "unverified",
        confidence: input.confidence ?? 0.7,
        weight: input.confidence ?? 0.7,
        ...(input.checkpointId !== undefined ? { checkpointId: input.checkpointId } : {}),
        createdAt: now,
        updatedAt: now,
      };
      this.insertNode(node);
      this.insertEdge(node.id, existing.id, "contradicts", now);
      return {
        node,
        contradiction: true,
        warnings: [
          `contradicts existing memory ${existing.id} (${existing.title}); both are kept, not overwritten`,
        ],
      };
    }
    const node: MemoryNode = {
      id: baseId,
      namespace: input.namespace,
      kind: input.kind,
      title,
      body,
      anchor,
      status: input.status ?? "active",
      confidence: input.confidence ?? 0.7,
      weight: input.confidence ?? 0.7,
      ...(input.checkpointId !== undefined ? { checkpointId: input.checkpointId } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.insertNode(node);
    return { node, contradiction: false, warnings: [] };
  }

  private insertNode(node: MemoryNode): void {
    this.db
      .prepare(
        `INSERT INTO nodes
          (id, namespace, kind, title, body, file_path, file_hash, symbol_id, git_sha, checkpoint_id,
           status, confidence, created_at, updated_at, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        node.id,
        node.namespace,
        node.kind,
        node.title,
        node.body,
        node.anchor.filePath ?? null,
        node.anchor.fileHash ?? null,
        node.anchor.symbolId ?? null,
        node.anchor.gitSha ?? null,
        node.checkpointId ?? null,
        node.status,
        node.confidence,
        node.createdAt,
        node.updatedAt,
        node.verifiedAt ?? null,
      );
  }

  link(from: string, to: string, kind: MemoryEdgeKind): { from: MemoryNode; to: MemoryNode } {
    if (!isEdgeKind(kind)) throw new Error(`memory_link: invalid edge kind "${String(kind)}".`);
    const source = this.get(from);
    const target = this.get(to);
    if (!source || !target) throw new Error("memory_link: both ids must exist.");
    if (source.namespace !== target.namespace) throw new Error("memory_link: nodes are in different namespaces.");
    this.insertEdge(source.id, target.id, kind, this.now());
    return { from: source, to: target };
  }

  edgesFor(ids: readonly string[]): MemoryEdge[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT * FROM edges WHERE from_id IN (${placeholders}) OR to_id IN (${placeholders})`)
      .all(...([...ids, ...ids] as SQLInputValue[]));
    const edges: MemoryEdge[] = [];
    for (const row of rows) {
      const from = str(row, "from_id");
      const to = str(row, "to_id");
      const kind = str(row, "kind");
      if (!from || !to || !kind || !isEdgeKind(kind)) continue;
      edges.push({ from, to, kind, createdAt: num(row, "created_at") ?? 0 });
    }
    return edges.sort(
      (a, b) => a.kind.localeCompare(b.kind) || a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
    );
  }

  /** Token-bounded, deterministic retrieval with freshness marking. */
  query(query: MemoryQuery): MemoryQueryResult {
    const namespaces = query.namespaces.filter((namespace) => isValidNamespace(namespace));
    if (namespaces.length === 0) return { nodes: [], contradictions: [], warnings: [], truncated: false };
    const placeholders = namespaces.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT * FROM nodes WHERE namespace IN (${placeholders})`)
      .all(...(namespaces as SQLInputValue[]));
    const now = query.freshness?.now ?? this.now();
    const halfLife = query.freshness?.halfLifeDays;
    const text = query.text?.trim().toLowerCase();
    const kinds = query.kinds && query.kinds.length > 0 ? new Set(query.kinds) : undefined;
    const files = query.files?.map((file) => file.replace(/\\/g, "/"));
    const nodes: MemoryNode[] = [];
    for (const row of rows) {
      const node = rowToNode(row);
      if (!node) continue;
      if (kinds && !kinds.has(node.kind)) continue;
      if (query.symbolId !== undefined && node.anchor.symbolId !== query.symbolId) continue;
      if (files && files.length > 0) {
        const filePath = node.anchor.filePath?.replace(/\\/g, "/");
        if (filePath === undefined) continue;
        if (!files.some((file) => filePath === file || filePath.endsWith(`/${file}`) || file.endsWith(`/${filePath}`))) continue;
      }
      if (text !== undefined && text !== "") {
        const haystack = `${node.title}\n${node.body}`.toLowerCase();
        if (!haystack.includes(text)) continue;
      }
      const freshness = freshnessOf(node, {
        currentGitSha: query.freshness?.currentGitSha,
        fileHashes: query.freshness?.fileHashes,
        now,
        halfLifeDays: halfLife,
      });
      if (freshness.status !== node.status) {
        this.db.prepare("UPDATE nodes SET status = ? WHERE id = ?").run(freshness.status, node.id);
        node.status = freshness.status;
      }
      node.weight = freshness.weight;
      nodes.push(node);
    }
    nodes.sort(
      (a, b) =>
        b.weight - a.weight ||
        b.updatedAt - a.updatedAt ||
        a.id.localeCompare(b.id),
    );
    const maxChars = Math.max(200, query.maxChars ?? 4000);
    const limit = Math.max(1, Math.min(200, query.limit ?? 20));
    const selected: MemoryNode[] = [];
    let chars = 0;
    let truncated = false;
    for (const node of nodes) {
      if (selected.length >= limit) {
        truncated = true;
        break;
      }
      const cost = node.title.length + node.body.length + 24;
      if (selected.length > 0 && chars + cost > maxChars) {
        truncated = true;
        break;
      }
      selected.push(node);
      chars += cost;
    }
    const warnings: string[] = [];
    for (const node of selected) {
      if (node.status === "stale") warnings.push(`stale: ${node.id} (${node.title})`);
      if (node.status === "rolled_back") warnings.push(`rolled back: ${node.id} (${node.title})`);
    }
    const idSet = new Set(selected.map((node) => node.id));
    const contradictions: Contradiction[] = [];
    for (const edge of this.edgesFor(selected.map((node) => node.id))) {
      if (edge.kind !== "contradicts") continue;
      const otherId = idSet.has(edge.from) ? edge.to : edge.from;
      const a = selected.find((node) => node.id === edge.from);
      const b = selected.find((node) => node.id === edge.to) ?? this.get(otherId);
      if (a && b) {
        contradictions.push({ a, b });
        warnings.push(`contradiction: ${a.id} vs ${b.id}`);
      }
    }
    return { nodes: selected, contradictions, warnings, truncated };
  }

  /** Flag nodes written after a checkpoint as rolled back/unverified. */
  markRolledBack(since: number): number {
    const result = this.db
      .prepare("UPDATE nodes SET status = 'rolled_back', updated_at = ? WHERE created_at > ? AND status != 'rolled_back'")
      .run(this.now(), since);
    return Number(result.changes);
  }

  prune(options: { olderThanDays: number; statuses?: readonly MemoryStatus[] }): number {
    const cutoff = this.now() - Math.max(0, options.olderThanDays) * 86_400_000;
    const statuses = options.statuses ?? ["stale", "rolled_back"];
    const placeholders = statuses.map(() => "?").join(",");
    const result = this.db
      .prepare(`DELETE FROM nodes WHERE status IN (${placeholders}) AND updated_at < ?`)
      .run(...([...statuses, cutoff] as SQLInputValue[]));
    return Number(result.changes);
  }

  stats(namespaces?: readonly string[]): MemoryStats {
    const filter =
      namespaces && namespaces.length > 0
        ? ` WHERE namespace IN (${namespaces.map(() => "?").join(",")})`
        : "";
    const params = (namespaces ?? []) as SQLInputValue[];
    const rows = this.db.prepare(`SELECT kind, status, COUNT(*) AS count FROM nodes${filter} GROUP BY kind, status`).all(...params);
    const stats: MemoryStats = { nodes: 0, edges: 0, byKind: {}, byStatus: {} };
    for (const row of rows) {
      const kind = str(row, "kind");
      const status = str(row, "status");
      const count = num(row, "count") ?? 0;
      if (!kind || !status) continue;
      stats.byKind[kind] = (stats.byKind[kind] ?? 0) + count;
      stats.byStatus[status] = (stats.byStatus[status] ?? 0) + count;
      stats.nodes += count;
    }
    const edges = this.db.prepare("SELECT COUNT(*) AS count FROM edges").get();
    stats.edges = edges ? (num(edges, "count") ?? 0) : 0;
    return stats;
  }

  exportAll(namespaces: readonly string[]): { nodes: MemoryNode[]; edges: MemoryEdge[] } {
    const placeholders = namespaces.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT * FROM nodes WHERE namespace IN (${placeholders}) ORDER BY id`)
      .all(...(namespaces as SQLInputValue[]));
    const nodes: MemoryNode[] = [];
    for (const row of rows) {
      const node = rowToNode(row);
      if (node) nodes.push(node);
    }
    const edges = this.edgesFor(nodes.map((node) => node.id));
    return { nodes, edges };
  }
}

/** Default store path for docs/status. */
export function memoryStorePath(agentDir: string): string {
  return join(agentDir, "memory", "epistemic.db");
}
