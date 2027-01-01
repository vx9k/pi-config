import type { InlineSpan } from "../shared/highlight.ts";

/** A half-open range of visible columns, relative to the start of the line. */
export interface EmphasisRange {
  start: number;
  end: number;
}

/**
 * Column primitives, injected so this module stays free of pi-tui imports and
 * can be tested with plain strings.
 *
 * `width` measures visible columns (wide characters and zero-width escapes are
 * pi-tui's business), `slice` cuts a painted line by visible columns while
 * keeping its escape sequences intact.
 */
export interface ColumnOps {
  width(text: string): number;
  slice(painted: string, start: number, length: number): string;
}

function pushMerging(ranges: EmphasisRange[], start: number, end: number): void {
  const last = ranges.at(-1);
  // Adjacent changed tokens must share one range, or the inverse would close and
  // reopen twice around what reads as a single change.
  if (last?.end === start) last.end = end;
  else ranges.push({ start, end });
}

/**
 * Visible-column ranges of the changed spans.
 *
 * Spans arrive as plain text, so their widths are the columns they occupy; the
 * returned ranges index into the *painted* line of the same text.
 */
export function changedRanges(spans: readonly InlineSpan[], width: (text: string) => number): EmphasisRange[] {
  const ranges: EmphasisRange[] = [];
  let column = 0;
  for (const span of spans) {
    const spanWidth = width(span.text);
    if (span.changed && spanWidth > 0) pushMerging(ranges, column, column + spanWidth);
    column += spanWidth;
  }
  return ranges;
}

/**
 * Apply `wrap` to the given visible-column ranges of an already painted line.
 *
 * Painted code carries per-token foreground sequences only (`\x1b[38;…m` …
 * `\x1b[39m`), so wrapping a slice in inverse survives the inner codes; slicing
 * by column rather than by character offset keeps that true for wide characters
 * and already-emitted escapes.
 */
export function emphasizePainted(
  painted: string,
  ranges: readonly EmphasisRange[],
  wrap: (text: string) => string,
  ops: ColumnOps,
): string {
  if (ranges.length === 0) return painted;
  const total = ops.width(painted);
  if (total === 0) return painted;

  let out = "";
  let cursor = 0;
  for (const range of ranges) {
    const start = Math.max(cursor, Math.min(range.start, total));
    const end = Math.max(start, Math.min(range.end, total));
    if (start > cursor) out += ops.slice(painted, cursor, start - cursor);
    if (end > start) out += wrap(ops.slice(painted, start, end - start));
    cursor = Math.max(cursor, end);
  }
  if (cursor < total) out += ops.slice(painted, cursor, total - cursor);
  return out;
}
