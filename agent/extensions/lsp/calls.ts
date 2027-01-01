// calls.ts — call hierarchy parsing and compact formatting.
//
// LSP returns prepareCallHierarchy items and then incoming/outgoing calls that
// each carry a full CallHierarchyItem. Agents need "who calls this" as a short
// list, not the raw nested JSON, so parsing and formatting are pure and capped.

import { formatUriPath, type LspPosition, type LspRange } from "./text.ts";

export type CallDirection = "incoming" | "outgoing";

export interface CallHierarchyItemLike {
  name: string;
  kind?: number | undefined;
  detail?: string | undefined;
  uri: string;
  range: LspRange;
  selectionRange: LspRange;
}

export interface CallEdge {
  name: string;
  detail?: string | undefined;
  uri: string;
  line: number;
  character: number;
  /** Ranges in the origin item that call/are called by this edge. */
  ranges: LspRange[];
}

function isPosition(value: unknown): value is LspPosition {
  if (value === null || typeof value !== "object") return false;
  const position = value as Record<string, unknown>;
  return typeof position["line"] === "number" && typeof position["character"] === "number";
}

function parseRange(value: unknown): LspRange | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const range = value as Record<string, unknown>;
  if (!isPosition(range["start"]) || !isPosition(range["end"])) return undefined;
  return { start: range["start"], end: range["end"] };
}

export function parseCallHierarchyItem(value: unknown): CallHierarchyItemLike | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record["name"] !== "string" || typeof record["uri"] !== "string") return undefined;
  const range = parseRange(record["range"]);
  if (!range) return undefined;
  const selection = parseRange(record["selectionRange"]) ?? range;
  return {
    name: record["name"],
    uri: record["uri"],
    range,
    selectionRange: selection,
    ...(typeof record["kind"] === "number" ? { kind: record["kind"] } : {}),
    ...(typeof record["detail"] === "string" ? { detail: record["detail"] } : {}),
  };
}

export function parseCallHierarchyItems(value: unknown): CallHierarchyItemLike[] {
  if (!Array.isArray(value)) return [];
  const items: CallHierarchyItemLike[] = [];
  for (const entry of value) {
    const item = parseCallHierarchyItem(entry);
    if (item) items.push(item);
  }
  return items;
}

/** Parse `callHierarchy/incomingCalls` or `callHierarchy/outgoingCalls`. */
export function parseCallEdges(value: unknown, direction: CallDirection): CallEdge[] {
  if (!Array.isArray(value)) return [];
  const edges: CallEdge[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const item = parseCallHierarchyItem(record[direction === "incoming" ? "from" : "to"]);
    if (!item) continue;
    const ranges: LspRange[] = [];
    const rawRanges = record["fromRanges"];
    if (Array.isArray(rawRanges)) {
      for (const raw of rawRanges) {
        const range = parseRange(raw);
        if (range) ranges.push(range);
      }
    }
    const position = ranges[0]?.start ?? item.selectionRange.start;
    edges.push({
      name: item.name,
      uri: item.uri,
      line: position.line,
      character: position.character,
      ranges,
      ...(item.detail !== undefined ? { detail: item.detail } : {}),
    });
  }
  return edges;
}

function edgeKey(edge: CallEdge): string {
  return `${edge.uri}\u0000${String(edge.line)}:${String(edge.character)}\u0000${edge.name}`;
}

export function dedupeCallEdges(edges: readonly CallEdge[]): CallEdge[] {
  const seen = new Set<string>();
  return edges.filter((edge) => {
    const key = edgeKey(edge);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface FormatCallOptions {
  maxItems?: number | undefined;
  baseDir?: string | undefined;
}

function displayPath(uri: string, baseDir: string | undefined): string {
  const path = formatUriPath(uri);
  if (!baseDir) return path;
  const base = baseDir.replace(/\\/g, "/").replace(/\/$/, "");
  const normalized = path.replace(/\\/g, "/");
  return normalized.startsWith(`${base}/`) ? normalized.slice(base.length + 1) : normalized;
}

/** Compact call list with an explicit `showing X of Y` truncation marker. */
export function formatCallHierarchy(
  direction: CallDirection,
  origin: CallHierarchyItemLike,
  edges: readonly CallEdge[],
  options: FormatCallOptions = {},
): string {
  const unique = dedupeCallEdges(edges);
  const max = Math.max(1, options.maxItems ?? 100);
  const originPath = displayPath(origin.uri, options.baseDir);
  const position = `${String(origin.selectionRange.start.line + 1)}:${String(origin.selectionRange.start.character + 1)}`;
  const title =
    direction === "incoming"
      ? `Incoming calls for ${origin.name} (${originPath}:${position}):`
      : `Outgoing calls from ${origin.name} (${originPath}:${position}):`;
  if (unique.length === 0) return `${title}\nNo ${direction} call(s).`;
  const lines = unique.slice(0, max).map((edge) => {
    const where = `${displayPath(edge.uri, options.baseDir)}:${String(edge.line + 1)}:${String(edge.character + 1)}`;
    const detail = edge.detail ? ` — ${edge.detail}` : "";
    return `- ${edge.name} @ ${where}${detail}`;
  });
  if (unique.length > lines.length) lines.push(`… showing ${String(lines.length)} of ${String(unique.length)} call(s)`);
  return `${title}\n${lines.join("\n")}`;
}
