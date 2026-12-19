// types.ts — epistemic memory model (pure types + helpers).

export type MemoryKind = "fact" | "decision" | "episode" | "pref";
export type MemoryEdgeKind = "supports" | "contradicts" | "supersedes" | "depends_on";
export type MemoryStatus = "active" | "stale" | "rolled_back" | "unverified";

export interface MemoryAnchor {
  filePath?: string | undefined;
  fileHash?: string | undefined;
  symbolId?: string | undefined;
  gitSha?: string | null | undefined;
}

export interface MemoryNode {
  id: string;
  namespace: string;
  kind: MemoryKind;
  title: string;
  body: string;
  anchor: MemoryAnchor;
  status: MemoryStatus;
  confidence: number;
  /** Runtime freshness weight (not persisted as authoritative). */
  weight: number;
  checkpointId?: string | undefined;
  createdAt: number;
  updatedAt: number;
  verifiedAt?: number | undefined;
}

export interface MemoryEdge {
  from: string;
  to: string;
  kind: MemoryEdgeKind;
  createdAt: number;
}

export interface MemoryWriteInput {
  namespace: string;
  kind: MemoryKind;
  title: string;
  body: string;
  confidence?: number | undefined;
  anchor?: MemoryAnchor | undefined;
  checkpointId?: string | undefined;
  status?: MemoryStatus | undefined;
  /** Episodes/verifications update in place instead of creating contradictions. */
  replaceExisting?: boolean | undefined;
}

export interface QueryFreshness {
  currentGitSha?: string | null | undefined;
  fileHashes?: Readonly<Record<string, string>> | undefined;
  now?: number | undefined;
  halfLifeDays?: number | undefined;
}

export interface MemoryQuery {
  namespaces: readonly string[];
  text?: string | undefined;
  kinds?: readonly MemoryKind[] | undefined;
  files?: readonly string[] | undefined;
  symbolId?: string | undefined;
  limit?: number | undefined;
  maxChars?: number | undefined;
  freshness?: QueryFreshness | undefined;
}

export interface Contradiction {
  a: MemoryNode;
  b: MemoryNode;
}

export interface MemoryQueryResult {
  nodes: MemoryNode[];
  contradictions: Contradiction[];
  warnings: string[];
  truncated: boolean;
}

export const MEMORY_KINDS: readonly MemoryKind[] = ["fact", "decision", "episode", "pref"];

export function isMemoryKind(value: unknown): value is MemoryKind {
  return value === "fact" || value === "decision" || value === "episode" || value === "pref";
}

export function isEdgeKind(value: unknown): value is MemoryEdgeKind {
  return value === "supports" || value === "contradicts" || value === "supersedes" || value === "depends_on";
}

const NAMESPACE = /^(global|repo:[a-f0-9]{4,64}|worktree:[a-f0-9]{4,64})$/;

export function isValidNamespace(value: string): boolean {
  return NAMESPACE.test(value);
}

/** Whether a node belongs to the requested namespace set (exact match only). */
export function inNamespaces(node: MemoryNode, namespaces: readonly string[]): boolean {
  return namespaces.includes(node.namespace);
}
