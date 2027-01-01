import type { DisplayLine } from "./preview.ts";

export interface FoldOptions {
  /** A context run longer than this is folded. */
  maxContext?: number;
  /** Context lines kept at each edge of a folded run. */
  keepEdge?: number;
}

export const DEFAULT_MAX_CONTEXT = 3;
export const DEFAULT_KEEP_EDGE = 1;

/**
 * Collapse long runs of unchanged diff context into one marker line.
 *
 * A real diff is mostly untouched lines: a two-line change in a 400-line hunk
 * would otherwise fill the whole sidebar with code that did not change. Folding
 * keeps the shape of the hunk (a little context on each side) while the marker
 * states exactly how much was hidden, so nothing silently disappears.
 *
 * Runs are only folded when that actually removes lines, and only the `ctx`
 * kind is touched - additions, removals and `@@` headers always survive, so the
 * +/- pairing stays intact.
 */
export function foldContextLines(lines: readonly DisplayLine[], options: FoldOptions = {}): DisplayLine[] {
  const maxContext = options.maxContext ?? DEFAULT_MAX_CONTEXT;
  const keepEdge = Math.max(0, Math.trunc(options.keepEdge ?? DEFAULT_KEEP_EDGE));
  // Folded only if the marker replaces more lines than it costs.
  const threshold = Math.max(maxContext, keepEdge * 2 + 1);

  const folded: DisplayLine[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line?.kind !== "ctx") {
      if (line !== undefined) folded.push(line);
      index += 1;
      continue;
    }

    let run = 0;
    while (lines[index + run]?.kind === "ctx") run += 1;
    const runLines = lines.slice(index, index + run);
    index += run;

    if (run <= threshold) {
      folded.push(...runLines);
      continue;
    }

    // A run is only folded when it beats keepEdge*2+1, so at least two lines are
    // always hidden and the marker is always plural.
    const hidden = run - keepEdge * 2;
    folded.push(...runLines.slice(0, keepEdge));
    folded.push({ kind: "meta", text: `… ${String(hidden)} unchanged lines …` });
    if (keepEdge > 0) folded.push(...runLines.slice(run - keepEdge));
  }
  return folded;
}
