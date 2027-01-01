// mask.ts — deterministic observation masking before summarization.
//
// Old read/grep/bash results that are superseded by a later edit or re-read of
// the same path collapse into one-line tombstones. Recent results, errors and
// user/assistant messages are never touched. Pure and unit-tested.

import type { ProjectedEntryLike } from "./prune.ts";

export const MASK_MARKER = "[masked:";

export interface MaskConfigLike {
  enabled: boolean;
  keepRecentToolResults: number;
  minChars: number;
  maxPerTurn: number;
  maxTombstoneChars: number;
  /** Stop once this many characters have been freed (one epoch batch). */
  targetChars?: number | undefined;
}

export interface MaskEdit {
  targetId: string;
  replacement: { content: { type: "text"; text: string }[] };
  toolName: string;
  reason: string;
  charsBefore: number;
  charsAfter: number;
}

interface ToolCallInfo {
  name: string;
  path: string | undefined;
  args: unknown;
  turn: number;
}

interface ResultCandidate {
  targetId: string;
  toolName: string;
  toolCallId: string | undefined;
  text: string;
  images: number;
  turn: number;
  isError: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function extractContent(content: unknown): { text: string; images: number } {
  if (typeof content === "string") return { text: content, images: 0 };
  if (!Array.isArray(content)) return { text: "", images: 0 };
  const parts: string[] = [];
  let images = 0;
  for (const raw of content) {
    if (!isObject(raw)) continue;
    if (raw["type"] === "text" && typeof raw["text"] === "string") parts.push(raw["text"]);
    else if (raw["type"] === "image") images += 1;
  }
  return { text: parts.join("\n"), images };
}

function pathFromArgs(args: unknown): string | undefined {
  if (!isObject(args)) return undefined;
  for (const key of ["path", "file_path", "filePath", "target"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim() !== "") return value.replace(/^@/, "").trim();
  }
  return undefined;
}

function pathKey(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  return normalized.split("/").at(-1) ?? normalized;
}

function truncate(text: string, max: number): string {
  if (max <= 0) return "";
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function looksLikeActiveError(text: string, isError: boolean): boolean {
  if (isError) return true;
  return /<verification failed|verification failed|diagnostic|panic:|fatal:|TS\d{3,5}/i.test(text);
}

function isLowValueTool(name: string): boolean {
  return name === "read" || name === "grep" || name === "find" || name === "ls" || name === "bash" || name === "diff";
}

export function planObservationMasking(input: {
  contextEntries: readonly ProjectedEntryLike[];
  editedTargetIds?: Iterable<string>;
  config: MaskConfigLike;
}): MaskEdit[] {
  const { contextEntries, config } = input;
  if (!config.enabled) return [];
  const alreadyEdited = new Set(input.editedTargetIds ?? []);
  const calls = new Map<string, ToolCallInfo>();
  const lastEditTurn = new Map<string, number>();
  const lastReadTurn = new Map<string, number>();
  const results: ResultCandidate[] = [];
  let turn = 0;

  for (const projected of contextEntries) {
    const entry = projected.sourceEntry;
    const message = entry.message;
    if (entry.type !== "message" || message === undefined) continue;
    if (message.role === "assistant") {
      turn += 1;
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (!isObject(block) || block["type"] !== "toolCall") continue;
          if (typeof block["id"] !== "string" || typeof block["name"] !== "string") continue;
          const name = block["name"];
          const args = block["arguments"];
          const path = pathFromArgs(args);
          calls.set(block["id"], { name, path, args, turn });
          const key = pathKey(path);
          if (key === undefined) continue;
          if (name === "write" || name === "edit") lastEditTurn.set(key, turn);
          if (name === "read" || name === "grep" || name === "diff") lastReadTurn.set(key, turn);
        }
      }
      continue;
    }
    if (message.role !== "toolResult") continue;
    const call = typeof message.toolCallId === "string" ? calls.get(message.toolCallId) : undefined;
    const content = extractContent(message.content);
    results.push({
      targetId: entry.id,
      toolName: message.toolName ?? call?.name ?? "tool",
      toolCallId: message.toolCallId,
      text: content.text,
      images: content.images,
      turn: call?.turn ?? turn,
      isError: (message as { isError?: boolean }).isError === true,
    });
  }

  const protectedStart = Math.max(0, results.length - Math.max(0, config.keepRecentToolResults));
  const edits: MaskEdit[] = [];
  let freedChars = 0;
  for (const [index, candidate] of results.entries()) {
    if (edits.length >= config.maxPerTurn) break;
    if (config.targetChars !== undefined && freedChars >= config.targetChars) break;
    if (index >= protectedStart) break;
    if (alreadyEdited.has(candidate.targetId)) continue;
    if (candidate.text.startsWith(MASK_MARKER)) continue;
    if (!isLowValueTool(candidate.toolName)) continue;
    if (looksLikeActiveError(candidate.text, candidate.isError)) continue;
    if (candidate.text.length < config.minChars && candidate.images === 0) continue;
    const call = candidate.toolCallId !== undefined ? calls.get(candidate.toolCallId) : undefined;
    const key = pathKey(pathFromArgs(call?.args));
    if (key === undefined) continue;
    const editTurn = lastEditTurn.get(key);
    const readTurn = lastReadTurn.get(key);
    const supersededByEdit = editTurn !== undefined && editTurn > candidate.turn;
    const supersededByRead = readTurn !== undefined && readTurn > candidate.turn;
    if (!supersededByEdit && !supersededByRead) continue;
    const reason = supersededByEdit
      ? `superseded by edit at turn ${String(editTurn)}`
      : `superseded by re-read at turn ${String(readTurn)}`;
    const file = pathFromArgs(call?.args) ?? key;
    const lines = candidate.text === "" ? 0 : candidate.text.split("\n").length;
    const tombstone = truncate(
      `${MASK_MARKER} ${candidate.toolName} ${file}${lines > 0 ? ` (${String(lines)} line(s))` : ""} — ${reason}; original kept in session history.]`,
      config.maxTombstoneChars,
    );
    edits.push({
      targetId: candidate.targetId,
      replacement: { content: [{ type: "text", text: tombstone }] },
      toolName: candidate.toolName,
      reason,
      charsBefore: candidate.text.length,
      charsAfter: tombstone.length,
    });
    freedChars += Math.max(0, candidate.text.length - tombstone.length);
  }
  return edits;
}
