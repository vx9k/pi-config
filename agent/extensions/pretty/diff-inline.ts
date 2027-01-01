import { computeInlineDiff, type InlineSpan } from "../shared/highlight.ts";
import type { DisplayLine } from "./preview.ts";

/** Spans for one side of a paired `-`/`+` line, keyed by original line index. */
export type InlineSpanMap = Map<number, readonly InlineSpan[]>;

function runLength(lines: readonly DisplayLine[], start: number, kind: "add" | "del"): number {
  let length = 0;
  while (lines[start + length]?.kind === kind) length += 1;
  return length;
}

function pair(
  lines: readonly DisplayLine[],
  delStart: number,
  addStart: number,
  count: number,
  out: InlineSpanMap,
  maxTokens: number | undefined,
): void {
  for (let offset = 0; offset < count; offset += 1) {
    const delIndex = delStart + offset;
    const addIndex = addStart + offset;
    const delText = lines[delIndex]?.text ?? "";
    const addText = lines[addIndex]?.text ?? "";
    const diff =
      maxTokens === undefined ? computeInlineDiff(delText, addText) : computeInlineDiff(delText, addText, maxTokens);
    // A truncated diff marks the whole line, which the caller already renders as
    // a solid add/del line, so keep the plain path instead of double-painting.
    if (diff.truncated) continue;
    out.set(delIndex, diff.a);
    out.set(addIndex, diff.b);
  }
}

/**
 * Pair adjacent `-`/`+` runs and compute intra-line emphasis for each pair.
 *
 * Only whole runs are paired, so a hunk with two removals and one addition
 * emphasizes one pair and leaves the extra removal as a solid line rather than
 * aligning unrelated code. Runs of differing length are paired index-aligned up
 * to the shorter length, which is what makes a one-word edit show up as one word.
 */
export function pairInlineDiffs(lines: readonly DisplayLine[], maxTokens?: number): InlineSpanMap {
  const spans: InlineSpanMap = new Map();
  let index = 0;
  while (index < lines.length) {
    const kind = lines[index]?.kind;
    if (kind !== "del" && kind !== "add") {
      index += 1;
      continue;
    }
    const own = runLength(lines, index, kind);
    const other = kind === "del" ? "add" : "del";
    const otherStart = index + own;
    const otherLength = runLength(lines, otherStart, other);
    if (otherLength === 0) {
      index += own;
      continue;
    }
    const count = Math.min(own, otherLength);
    if (kind === "del") pair(lines, index, otherStart, count, spans, maxTokens);
    else pair(lines, otherStart, index, count, spans, maxTokens);
    index += own + otherLength;
  }
  return spans;
}
