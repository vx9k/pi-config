// diagnostics.ts — normalization, dedupe, ranking, deltas and compact output.
//
// LSP servers happily return the same diagnostic twice (push + pull, or two
// sources) and in arbitrary order. Agents need a stable, severity-ranked,
// bounded list with the edited files first, and a delta so an edit can be
// followed by "new errors" without re-reading every existing warning.

import { formatUriPath, type LspRange } from "./text.ts";
import { severityName, type DiagnosticLike } from "./format.ts";

export interface DiagnosticEntry extends DiagnosticLike {
  uri?: string;
  /** Document version reported by the server, when it supports it. */
  version?: number;
}

export type SeverityCounts = Record<"error" | "warning" | "info" | "hint", number>;

const SEVERITY_RANK: Record<string, number> = { error: 0, warning: 1, info: 2, hint: 3 };

export function severityRank(entry: DiagnosticLike): number {
  return SEVERITY_RANK[severityName(entry.severity)] ?? 0;
}

export function countBySeverity(entries: readonly DiagnosticLike[]): SeverityCounts {
  const counts: SeverityCounts = { error: 0, warning: 0, info: 0, hint: 0 };
  for (const entry of entries) {
    const name = severityName(entry.severity) as keyof SeverityCounts;
    if (name in counts) counts[name] += 1;
  }
  return counts;
}

function diagnosticKey(entry: DiagnosticEntry): string {
  const range = entry.range;
  return [
    entry.uri ?? "",
    String(entry.severity ?? 1),
    entry.code === undefined ? "" : String(entry.code),
    `${String(range.start.line)}:${String(range.start.character)}-${String(range.end.line)}:${String(range.end.character)}`,
    entry.message,
  ].join("\u0000");
}

/** Remove exact duplicates (same file, range, code, severity and message). */
export function dedupeDiagnostics(entries: readonly DiagnosticEntry[]): DiagnosticEntry[] {
  const seen = new Set<string>();
  const out: DiagnosticEntry[] = [];
  for (const entry of entries) {
    const key = diagnosticKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

function normalizedPath(uri: string | undefined): string {
  if (!uri) return "";
  try {
    return formatUriPath(uri);
  } catch {
    return uri;
  }
}

export interface RankOptions {
  /** Paths the agent just edited; diagnostics there sort first. */
  editedPaths?: readonly string[] | undefined;
  /** Put diagnostics for these files ahead of everything else. */
  priorityPaths?: readonly string[] | undefined;
}

/**
 * Rank by (edited file, severity, file, line, column). The order is stable and
 * does not depend on the order the server returned entries in.
 */
export function rankDiagnostics(entries: readonly DiagnosticEntry[], options: RankOptions = {}): DiagnosticEntry[] {
  const edited = new Set((options.editedPaths ?? []).map((path) => path.replace(/\\/g, "/")));
  const priority = new Set((options.priorityPaths ?? []).map((path) => path.replace(/\\/g, "/")));
  const rank = (entry: DiagnosticEntry): number => {
    const path = normalizedPath(entry.uri).replace(/\\/g, "/");
    if (priority.has(path)) return 0;
    if (edited.has(path)) return 1;
    return 2;
  };
  return [...entries].sort((a, b) => {
    const byGroup = rank(a) - rank(b);
    if (byGroup !== 0) return byGroup;
    const bySeverity = severityRank(a) - severityRank(b);
    if (bySeverity !== 0) return bySeverity;
    const pathA = normalizedPath(a.uri);
    const pathB = normalizedPath(b.uri);
    if (pathA !== pathB) return pathA.localeCompare(pathB);
    if (a.range.start.line !== b.range.start.line) return a.range.start.line - b.range.start.line;
    return a.range.start.character - b.range.start.character;
  });
}

export interface DiagnosticDelta {
  added: DiagnosticEntry[];
  removed: DiagnosticEntry[];
}

/** Compare two diagnostic snapshots by identity (file/range/code/message). */
export function diagnosticDelta(
  previous: readonly DiagnosticEntry[],
  next: readonly DiagnosticEntry[],
): DiagnosticDelta {
  const before = new Set(previous.map(diagnosticKey));
  const after = new Set(next.map(diagnosticKey));
  return {
    added: dedupeDiagnostics(next.filter((entry) => !before.has(diagnosticKey(entry)))),
    removed: dedupeDiagnostics(previous.filter((entry) => !after.has(diagnosticKey(entry)))),
  };
}

/** New errors/warnings introduced by an edit (removed ones are ignored). */
export function newProblems(
  previous: readonly DiagnosticEntry[],
  next: readonly DiagnosticEntry[],
  severities: readonly number[] = [1, 2],
): DiagnosticEntry[] {
  return diagnosticDelta(previous, next).added.filter((entry) => severities.includes(entry.severity ?? 1));
}

export interface CompactOptions {
  maxItems?: number | undefined;
  /** Base directory for relative paths (workspace root). */
  baseDir?: string | undefined;
  editedPaths?: readonly string[] | undefined;
}

function displayPath(uri: string | undefined, baseDir: string | undefined): string {
  if (!uri) return "?";
  const path = normalizedPath(uri);
  if (!baseDir) return path;
  const base = baseDir.replace(/\\/g, "/").replace(/\/$/, "");
  const normalized = path.replace(/\\/g, "/");
  if (normalized.startsWith(`${base}/`)) return normalized.slice(base.length + 1);
  return normalized;
}

/** `path:line:col [code] message` — compact enough to read, never raw JSON. */
export function formatCompactDiagnostic(entry: DiagnosticEntry, baseDir: string | undefined): string {
  const path = displayPath(entry.uri, baseDir);
  const position = `${String(entry.range.start.line + 1)}:${String(entry.range.start.character + 1)}`;
  const severity = severityName(entry.severity);
  const code = entry.code === undefined ? "" : ` [${String(entry.code)}]`;
  const source = entry.source ? ` (${entry.source})` : "";
  const message = entry.message.replace(/\s+/g, " ").trim();
  return `${path}:${position} ${severity}${code}${source}: ${message}`;
}

/**
 * Dedupe, rank and cap diagnostics. The trailing summary always states how
 * many entries exist, so truncation is never silent.
 */
export function formatCompactDiagnostics(entries: readonly DiagnosticEntry[], options: CompactOptions = {}): string {
  if (entries.length === 0) return "No diagnostics.";
  const unique = dedupeDiagnostics(entries);
  const ranked = rankDiagnostics(unique, {
    ...(options.editedPaths ? { editedPaths: options.editedPaths } : {}),
  });
  const max = Math.max(1, options.maxItems ?? 200);
  const shown = ranked.slice(0, max);
  const lines = shown.map((entry) => formatCompactDiagnostic(entry, options.baseDir));
  const counts = countBySeverity(unique);
  const summary = `${counts.error} error(s), ${counts.warning} warning(s), ${counts.info} info, ${counts.hint} hint`;
  const truncation =
    ranked.length > shown.length ? `\n… showing ${shown.length} of ${ranked.length} diagnostic(s)` : "";
  return `${lines.join("\n")}${truncation}\n${summary}`;
}

/** Lines for "new problems after this edit", reused by the tool_result hook. */
export function formatNewProblems(
  entries: readonly DiagnosticEntry[],
  options: { maxItems?: number | undefined; baseDir?: string | undefined } = {},
): string {
  const max = Math.max(1, options.maxItems ?? 20);
  const shown = rankDiagnostics(dedupeDiagnostics(entries)).slice(0, max);
  const lines = shown.map((entry) => formatCompactDiagnostic(entry, options.baseDir));
  const more = entries.length > shown.length ? `\n… ${String(entries.length - shown.length)} more` : "";
  return `${lines.join("\n")}${more}`;
}

/** Normalize one `publishDiagnostics`/pull item; drops malformed entries. */
export function normalizeDiagnostics(uri: string, raw: unknown[]): DiagnosticEntry[] {
  const entries: DiagnosticEntry[] = [];
  for (const value of raw) {
    if (value === null || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;
    const range = record["range"];
    if (range === null || typeof range !== "object") continue;
    const r = range as { start?: unknown; end?: unknown };
    if (!isPositionLike(r.start) || !isPositionLike(r.end)) continue;
    if (typeof record["message"] !== "string") continue;
    const code = record["code"];
    entries.push({
      uri,
      range: { start: r.start, end: r.end } satisfies LspRange,
      severity: typeof record["severity"] === "number" ? record["severity"] : 1,
      ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
      ...(typeof record["source"] === "string" ? { source: record["source"] } : {}),
      ...(typeof record["version"] === "number" ? { version: record["version"] } : {}),
      message: record["message"],
    });
  }
  return entries;
}

function isPositionLike(value: unknown): value is { line: number; character: number } {
  if (value === null || typeof value !== "object") return false;
  const position = value as Record<string, unknown>;
  return typeof position["line"] === "number" && typeof position["character"] === "number";
}
