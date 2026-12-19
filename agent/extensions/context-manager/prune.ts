// prune.ts — pure planning for stale tool-result pruning. No pi imports so the
// module can be unit-tested with plain `node --test`.

export const PRUNED_MARKER = "[context-manager: pruned";

export interface PruneConfigLike {
  keepRecentToolResults: number;
  minChars: number;
  maxPrunedChars: number;
  maxPerTurn: number;
  /** Stop once this many characters have been freed in the epoch batch. */
  targetChars?: number | undefined;
}

export interface ContentBlockLike {
  type?: string;
  text?: string;
}

export interface MessageLike {
  role?: string;
  /** Usually `string | ContentBlockLike[]`; narrowed at each use. */
  content?: unknown;
  toolCallId?: string;
  toolName?: string;
}

export interface SessionEntryLike {
  id: string;
  type: string;
  message?: MessageLike;
}

export interface ProjectedEntryLike {
  sourceEntry: SessionEntryLike;
  messages: MessageLike[];
}

export interface PruneEdit {
  targetId: string;
  replacement: { content: { type: "text"; text: string }[] };
  toolName: string;
  charsBefore: number;
  charsAfter: number;
}

export interface PlanPruningInput {
  contextEntries: readonly ProjectedEntryLike[];
  editedTargetIds?: Iterable<string>;
  config: PruneConfigLike;
}

interface ToolCallInfo {
  name: string;
  arguments?: unknown;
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
    else if (raw["type"] === "image") images++;
  }
  return { text: parts.join("\n"), images };
}

function collectToolCalls(entries: readonly ProjectedEntryLike[]): Map<string, ToolCallInfo> {
  const calls = new Map<string, ToolCallInfo>();
  for (const pe of entries) {
    const msg = pe.sourceEntry.message;
    if (pe.sourceEntry.type !== "message" || msg?.role !== "assistant" || !Array.isArray(msg.content)) {
      continue;
    }
    for (const block of msg.content) {
      if (!isObject(block) || block["type"] !== "toolCall") continue;
      if (typeof block["id"] !== "string" || typeof block["name"] !== "string") continue;
      calls.set(block["id"], { name: block["name"], arguments: block["arguments"] });
    }
  }
  return calls;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncate(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  if (max <= 1) return "…".slice(0, max);
  return text.slice(0, max - 1).trimEnd() + "…";
}

function summarizeArgs(args: unknown): string {
  if (!isObject(args)) return "";
  const keys = ["command", "path", "file_path", "pattern", "query", "url", "description", "name"];
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim() !== "") {
      return `${key}=${truncate(oneLine(value), 72)}`;
    }
  }
  try {
    const json = JSON.stringify(args);
    return json && json !== "{}" ? truncate(oneLine(json), 72) : "";
  } catch {
    return "";
  }
}

export function buildPrunedPlaceholder(
  toolName: string,
  args: unknown,
  text: string,
  images: number,
  maxChars: number,
): string {
  const chars = text.length;
  const imagePart = images > 0 ? `, ${images} image(s)` : "";
  const call = summarizeArgs(args);
  const prefix =
    `[context-manager: pruned ${toolName} result (${chars} chars${imagePart});` +
    `${call ? ` call: ${call};` : ""} original kept in session history.`;
  const preview = oneLine(text);
  if (!preview) {
    return truncate(`${prefix} Preview unavailable.]`, maxChars);
  }
  const suffix = "]";
  const fixed = `${prefix} Preview: ${suffix}`;
  const previewBudget = maxChars - fixed.length;
  if (previewBudget < 8) return truncate(`${prefix}${suffix}`, maxChars);
  return `${prefix} Preview: ${truncate(preview, previewBudget)}${suffix}`;
}

function taskMessage(pe: ProjectedEntryLike): MessageLike | undefined {
  const projected = pe.messages[0];
  if (projected?.role === "toolResult") return projected;
  return pe.sourceEntry.message;
}

export function planPruning(input: PlanPruningInput): PruneEdit[] {
  const { contextEntries, config } = input;
  const edited = new Set(input.editedTargetIds ?? []);
  const calls = collectToolCalls(contextEntries);

  interface Candidate {
    targetId: string;
    toolName: string;
    toolCallId?: string | undefined;
    text: string;
    images: number;
    order: number;
  }

  const allResults: Candidate[] = [];
  for (const pe of contextEntries) {
    const entry = pe.sourceEntry;
    if (entry.type !== "message" || entry.message?.role !== "toolResult") continue;
    const msg = taskMessage(pe);
    const content = extractContent(msg?.content);
    allResults.push({
      targetId: entry.id,
      toolName: msg?.toolName ?? entry.message.toolName ?? "tool",
      toolCallId: msg?.toolCallId ?? entry.message.toolCallId,
      text: content.text,
      images: content.images,
      order: allResults.length,
    });
  }

  if (allResults.length === 0) return [];

  const protectedCount = Math.max(0, Math.min(config.keepRecentToolResults, allResults.length));
  const protectedStart = allResults.length - protectedCount;
  const edits: PruneEdit[] = [];
  let freedChars = 0;

  for (const [i, candidate] of allResults.entries()) {
    if (edits.length >= config.maxPerTurn) break;
    if (config.targetChars !== undefined && freedChars >= config.targetChars) break;
    if (i >= protectedStart) break; // keep the newest N results
    if (edited.has(candidate.targetId)) continue;
    if (candidate.text.startsWith(PRUNED_MARKER)) continue;
    const bigEnough = candidate.text.length >= config.minChars || candidate.images > 0;
    if (!bigEnough) continue;

    const callInfo = candidate.toolCallId ? calls.get(candidate.toolCallId) : undefined;
    const toolName = callInfo?.name ?? candidate.toolName;
    const placeholder = buildPrunedPlaceholder(
      toolName,
      callInfo?.arguments,
      candidate.text,
      candidate.images,
      config.maxPrunedChars,
    );
    if (placeholder.length >= candidate.text.length && candidate.images === 0) continue;

    edits.push({
      targetId: candidate.targetId,
      replacement: { content: [{ type: "text", text: placeholder }] },
      toolName,
      charsBefore: candidate.text.length,
      charsAfter: placeholder.length,
    });
    freedChars += Math.max(0, candidate.text.length - placeholder.length);
  }

  return edits;
}
