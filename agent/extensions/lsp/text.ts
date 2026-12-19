// text.ts — LSP positions, edits and URIs. Pure Node.
import { fileUriToPath, pathToFileUri, type PlatformInfo } from "../shared/platform.ts";
import { hostPlatform } from "../shared/runtime.ts";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspTextEdit {
  range: LspRange;
  newText: string;
}

function isPosition(value: unknown): value is LspPosition {
  if (value === null || typeof value !== "object") return false;
  const p = value as Record<string, unknown>;
  return typeof p["line"] === "number" && typeof p["character"] === "number";
}

/** Runtime check for a server-sent TextEdit: drops malformed entries instead of coercing them. */
export function isLspTextEdit(value: unknown): value is LspTextEdit {
  if (value === null || typeof value !== "object") return false;
  const e = value as Record<string, unknown>;
  const range = e["range"];
  if (range === null || typeof range !== "object") return false;
  const r = range as Record<string, unknown>;
  return typeof e["newText"] === "string" && isPosition(r["start"]) && isPosition(r["end"]);
}

export function pathToUri(path: string, platform: PlatformInfo = hostPlatform()): string {
  return pathToFileUri(path, platform);
}

export function uriToPath(uri: string, platform: PlatformInfo = hostPlatform()): string {
  return fileUriToPath(uri, platform);
}

/** Convert an LSP (0-based line, UTF-16 character) position to a JS string offset. */
export function positionToOffset(text: string, position: LspPosition): number {
  const line = Math.max(0, Math.floor(position.line));
  const character = Math.max(0, Math.floor(position.character));
  let offset = 0;
  let currentLine = 0;
  while (currentLine < line && offset < text.length) {
    const nl = text.indexOf("\n", offset);
    if (nl === -1) return text.length;
    offset = nl + 1;
    currentLine++;
  }
  const nextNl = text.indexOf("\n", offset);
  const lineEnd = nextNl === -1 ? text.length : nextNl;
  return Math.min(offset + character, lineEnd);
}

export function offsetToPosition(text: string, offset: number): LspPosition {
  const clamped = Math.min(Math.max(0, offset), text.length);
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, character: clamped - lineStart };
}

export interface AppliedEditResult {
  text: string;
  applied: number;
}

/** Apply LSP TextEdits using UTF-16 offsets; edits are sorted descending to avoid shifting. */
export function applyTextEdits(text: string, edits: readonly LspTextEdit[]): AppliedEditResult {
  const converted = edits.map((edit) => ({
    start: positionToOffset(text, edit.range.start),
    end: positionToOffset(text, edit.range.end),
    newText: edit.newText,
  }));
  converted.sort((a, b) => b.start - a.start || b.end - a.end);
  let result = text;
  let lastStart = Number.POSITIVE_INFINITY;
  for (const edit of converted) {
    if (edit.start < 0 || edit.end < edit.start || edit.start > result.length || edit.end > result.length) {
      throw new Error(`Invalid text edit range offsets (${edit.start}-${edit.end})`);
    }
    if (edit.end > lastStart) {
      throw new Error("Overlapping text edits are not supported");
    }
    result = result.slice(0, edit.start) + edit.newText + result.slice(edit.end);
    lastStart = edit.start;
  }
  return { text: result, applied: converted.length };
}

export interface LineColumnPreview {
  line: number;
  column: number;
}

/** Given 1-based line/column (as typical in tool params) clamp to a zero-based LSP position. */
export function toLspPosition(text: string, line?: number, character?: number): LspPosition {
  const lines = text.split("\n");
  const lineIndex = Math.min(Math.max(0, (line ?? 1) - 1), Math.max(0, lines.length - 1));
  const lineText = lines[lineIndex] ?? "";
  const charIndex = Math.min(Math.max(0, (character ?? 1) - 1), lineText.length);
  return { line: lineIndex, character: charIndex };
}

/** Full-document range for requests such as textDocument/inlayHint. */
export function documentRange(text: string): LspRange {
  const lines = text.split(/\r?\n/);
  const last = lines.at(-1) ?? "";
  return {
    start: { line: 0, character: 0 },
    end: { line: Math.max(0, lines.length - 1), character: last.length },
  };
}

export function formatUriPath(uri: string): string {
  try {
    return uriToPath(uri);
  } catch {
    return uri;
  }
}
