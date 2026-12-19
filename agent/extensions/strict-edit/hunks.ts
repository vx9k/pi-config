// hunks.ts — strict, all-or-nothing multi-hunk matching.
//
// Unlike fuzzy patchers, this rejects ambiguity instead of guessing. Matching
// is exact after line-ending normalization (CRLF/CR are accepted for `oldText`
// written with LF), every hunk is validated against the original file, and the
// caller writes only after all hunks and overlaps pass.

export interface EditHunk {
  oldText: string;
  newText: string;
}

export type MatchFailure = "empty" | "not_found" | "ambiguous" | "overlap";

export interface ContextCandidate {
  line: number;
  text: string;
}

export class EditMatchError extends Error {
  readonly reason: MatchFailure;
  readonly hunkIndex: number;
  readonly path: string;
  readonly candidates: ContextCandidate[];

  constructor(
    path: string,
    hunkIndex: number,
    reason: MatchFailure,
    message: string,
    candidates: ContextCandidate[] = [],
  ) {
    super(message);
    this.name = "EditMatchError";
    this.path = path;
    this.hunkIndex = hunkIndex;
    this.reason = reason;
    this.candidates = candidates;
  }
}

export interface AppliedHunk {
  start: number;
  end: number;
  newText: string;
}

export interface ApplyHunksResult {
  content: string;
  applied: number;
}

interface Normalized {
  text: string;
  /** Map an offset in the LF-normalized text back to the original text. */
  toOriginal: (offset: number) => number;
}

function normalizeLineEndings(text: string): Normalized {
  if (!text.includes("\r")) return { text, toOriginal: (offset) => offset };
  const lf = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  // Only CRLF shortening shifts offsets; lone CR also shortens by one and is
  // handled by counting it directly in the original string.
  const toOriginal = (offset: number): number => {
    let original = 0;
    let normalized = 0;
    while (normalized < offset) {
      const ch = text.charAt(original);
      if (ch === "\r") {
        original += text.charAt(original + 1) === "\n" ? 2 : 1;
        normalized += 1;
        continue;
      }
      original += 1;
      normalized += 1;
    }
    return original;
  };
  return { text: lf, toOriginal };
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charAt(index) === "\n") starts.push(index + 1);
  }
  return starts;
}

function offsetToLine(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if ((starts[mid] ?? 0) <= offset) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** Minimal surrounding context around candidate occurrences for retry guidance. */
export function findCandidates(
  content: string,
  oldText: string,
  maxCandidates = 3,
  contextLines = 2,
): ContextCandidate[] {
  const lines = content.split(/\r?\n/);
  const needles = oldText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 4)
    .sort((a, b) => b.length - a.length);
  const contextsFor = (index: number): ContextCandidate[] => {
    const start = Math.max(0, index - contextLines);
    const end = Math.min(lines.length, index + contextLines + 1);
    const context: ContextCandidate[] = [];
    for (let cursor = start; cursor < end; cursor += 1) context.push({ line: cursor + 1, text: lines[cursor] ?? "" });
    return context;
  };
  for (const needle of needles) {
    const lowerNeedle = needle.toLowerCase();
    const matches: ContextCandidate[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      if (!(lines[index] ?? "").toLowerCase().includes(lowerNeedle)) continue;
      matches.push(...contextsFor(index));
      break;
    }
    if (matches.length > 0) return matches;
  }
  // No line matches: rank lines by shared words so a failed hunk still gets
  // actionable nearby context.
  const words = new Set(
    oldText
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .filter((word) => word.length >= 3),
  );
  if (words.size === 0) return [];
  const scored = lines
    .map((line, index) => {
      let score = 0;
      for (const word of line.toLowerCase().split(/[^a-z0-9_]+/)) {
        if (words.has(word)) score += 1;
      }
      return { index, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, maxCandidates);
  return scored.flatMap((entry) => contextsFor(entry.index));
}

function formatCandidates(candidates: readonly ContextCandidate[]): string {
  if (candidates.length === 0) return "";
  const lines = candidates.map((candidate) => `${String(candidate.line).padStart(5)} | ${candidate.text}`);
  return `\nClosest matching lines:\n${lines.join("\n")}`;
}

/**
 * Validate and apply every hunk. Nothing is written here; the caller writes the
 * returned content only after this function succeeds.
 */
export function applyHunks(original: string, hunks: readonly EditHunk[], path: string): ApplyHunksResult {
  if (hunks.length === 0) {
    throw new EditMatchError(path, -1, "empty", "No edits were provided.");
  }
  const normalized = normalizeLineEndings(original);
  const content = normalized.text;
  const starts = lineStarts(content);
  const replacements: (AppliedHunk & { line: number })[] = [];

  for (const [index, hunk] of hunks.entries()) {
    if (hunk.oldText === "") {
      throw new EditMatchError(path, index, "empty", `edits[${String(index)}].oldText must not be empty in ${path}.`);
    }
    const needle = hunk.oldText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    let first = content.indexOf(needle);
    if (first === -1) {
      const candidates = findCandidates(content, needle);
      throw new EditMatchError(
        path,
        index,
        "not_found",
        `Could not find edits[${String(index)}].oldText in ${path}. It must match exactly (whitespace and newlines included).${formatCandidates(candidates)}`,
        candidates,
      );
    }
    const occurrences: number[] = [];
    while (first !== -1) {
      occurrences.push(first);
      first = content.indexOf(needle, first + Math.max(1, needle.length));
      if (occurrences.length > 8) break;
    }
    if (occurrences.length > 1) {
      const candidates = occurrences.slice(0, 3).flatMap((offset) => {
        const line = offsetToLine(starts, offset);
        const text = content.slice(starts[line] ?? offset, (starts[line + 1] ?? content.length) - 1);
        return [{ line: line + 1, text }];
      });
      throw new EditMatchError(
        path,
        index,
        "ambiguous",
        `Found ${String(occurrences.length)} occurrences of edits[${String(index)}].oldText in ${path}; it must be unique. Add more surrounding context.${formatCandidates(candidates)}`,
        candidates,
      );
    }
    const start = occurrences[0] ?? 0;
    replacements.push({
      start,
      end: start + needle.length,
      newText: hunk.newText,
      line: offsetToLine(starts, start),
    });
  }

  const sorted = [...replacements].sort((a, b) => a.start - b.start);
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1];
    const current = sorted[index];
    if (!previous || !current) continue;
    if (current.start < previous.end) {
      throw new EditMatchError(
        path,
        index,
        "overlap",
        `edits[${String(index)}] overlaps an earlier edit in ${path}. Merge nearby changes into one hunk.`,
      );
    }
  }

  // Splice into the original text so untouched bytes (including CRLF lines)
  // survive; new text adopts the line ending at the replacement site.
  const eol = original.includes("\r\n") ? "\r\n" : original.includes("\r") ? "\r" : "\n";
  let output = "";
  let cursor = 0;
  for (const replacement of sorted) {
    const originalStart = normalized.toOriginal(replacement.start);
    const originalEnd = normalized.toOriginal(replacement.end);
    output += original.slice(cursor, originalStart);
    output += eol === "\n" ? replacement.newText : replacement.newText.replace(/\r?\n/g, eol);
    cursor = originalEnd;
  }
  output += original.slice(cursor);
  return { content: output, applied: sorted.length };
}
