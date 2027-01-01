// preview.ts — pure helpers for live tool activity and code previews.

import { foldContextLines } from "./fold.ts";
import { isPreviewableImage } from "./image-preview.ts";

export interface EditPair {
  oldText: string;
  newText: string;
}

export type CodePhase = "streaming" | "running" | "done" | "error";

export interface CodePreview {
  toolCallId: string;
  toolName: "write" | "edit" | "read";
  path: string;
  content: string;
  edits: EditPair[];
  phase: CodePhase;
  diff?: string | undefined;
  error?: string | undefined;
}

export interface DisplayLine {
  kind: "code" | "add" | "del" | "ctx" | "meta";
  text: string;
  lineNumber?: number;
}

export interface PreviewView {
  lines: DisplayLine[];
  info: string;
  total: number;
  start: number;
  maxStart: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Render a model-supplied scalar arg; objects become JSON, never "[object Object]". */
export function scalarText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  // JSON.stringify returns undefined for undefined/functions/symbols despite its lib type.
  const json = JSON.stringify(value) as string | undefined;
  return json ?? String(value);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function truncate(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  if (max <= 1) return "…".slice(0, max);
  return text.slice(0, max - 1).trimEnd() + "…";
}

export function previewFromArgs(toolCallId: string, toolName: string, args: unknown): CodePreview | undefined {
  if (toolName !== "write" && toolName !== "edit" && toolName !== "read") return undefined;
  const a = asRecord(args);
  const path = str(a["file_path"]) || str(a["path"]);
  // A read is only worth a sidebar preview when the target is an image: showing
  // streamed text for every file read would drown the panel in noise.
  if (toolName === "read") {
    if (!isPreviewableImage(path)) return undefined;
    return { toolCallId, toolName: "read", path, content: "", edits: [], phase: "streaming" };
  }
  if (toolName === "write") {
    return {
      toolCallId,
      toolName: "write",
      path,
      content: str(a["content"]),
      edits: [],
      phase: "streaming",
    };
  }
  const rawEdits = Array.isArray(a["edits"]) ? a["edits"] : [];
  const edits: EditPair[] = [];
  for (const raw of rawEdits) {
    const e = asRecord(raw);
    const oldText = str(e["oldText"]);
    const newText = str(e["newText"]);
    if (oldText !== "" || newText !== "") edits.push({ oldText, newText });
  }
  return {
    toolCallId,
    toolName: "edit",
    path,
    content: "",
    edits,
    phase: "streaming",
  };
}

export function updatePreview(
  preview: CodePreview | undefined,
  toolCallId: string,
  toolName: string,
  args: unknown,
  phase: CodePhase,
): CodePreview | undefined {
  const fromArgs = previewFromArgs(toolCallId, toolName, args);
  if (!fromArgs) return preview;
  // Keep a completed/error phase if we are only refreshing args for the same call.
  if (preview?.toolCallId === toolCallId && (preview.phase === "done" || preview.phase === "error")) {
    return { ...fromArgs, phase: preview.phase, diff: preview.diff, error: preview.error };
  }
  return { ...fromArgs, phase };
}

export function withPreviewPhase(
  preview: CodePreview | undefined,
  toolCallId: string,
  phase: CodePhase,
  extra: { diff?: string | undefined; error?: string | undefined } = {},
): CodePreview | undefined {
  if (preview?.toolCallId !== toolCallId) return preview;
  return { ...preview, phase, ...extra };
}

export function summarizeToolCall(toolName: string, args: unknown, cwd = "", home = process.env["HOME"]): string {
  const a = asRecord(args);
  const path = str(a["file_path"]) || str(a["path"]);
  const shownPath = path ? displayPath(path, cwd, home) : "";
  let text = "";
  switch (toolName) {
    case "write":
    case "edit":
    case "read":
    case "ls":
      text = shownPath;
      if (toolName === "read" && (a["offset"] !== undefined || a["limit"] !== undefined)) {
        const bits: string[] = [];
        if (a["offset"] !== undefined) bits.push(`@${scalarText(a["offset"])}`);
        if (a["limit"] !== undefined) bits.push(`+${scalarText(a["limit"])}`);
        if (bits.length) text += ` ${bits.join("")}`;
      }
      break;
    case "bash":
    case "powershell": {
      let command = oneLine(str(a["command"]));
      if (cwd) {
        const escaped = cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        command = command
          .replace(new RegExp(`${escaped}/`, "g"), "./")
          .replace(new RegExp(`${escaped}(?=$|[\\s'";|&])`, "g"), ".");
      }
      if (home) command = command.replaceAll(`${home}/`, "~/").replaceAll(home, "~");
      text = command;
      break;
    }
    case "grep":
    case "find":
      text = `${str(a["pattern"])}${shownPath ? ` ${shownPath}` : ""}`;
      break;
    case "web_search":
      text = str(a["query"]);
      break;
    case "web_fetch":
      text = str(a["url"]);
      break;
    case "memory":
      text = [str(a["action"]), str(a["scope"]), str(a["id"]), str(a["text"])].filter(Boolean).join(" ");
      break;
    default: {
      const keys = Object.keys(a);
      if (keys.length > 0) {
        try {
          text = JSON.stringify(a);
        } catch {
          text = keys.join(", ");
        }
      }
      break;
    }
  }
  return truncate(oneLine(text), 64);
}

export function displayPath(path: string, cwd: string, home = process.env["HOME"]): string {
  if (!path) return "";
  if (cwd && (path === cwd || path.startsWith(`${cwd}/`))) {
    const rel = path.slice(cwd.length).replace(/^\/+/, "");
    return rel || ".";
  }
  if (home && (path === home || path.startsWith(`${home}/`))) {
    return `~${path.slice(home.length)}`;
  }
  return path;
}

export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  if (secs < 10) return `${secs.toFixed(1)}s`;
  if (secs < 60) return `${Math.round(secs)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs - mins * 60);
  return `${mins}m${rem > 0 ? ` ${rem}s` : ""}`;
}

function splitCodeLines(content: string): string[] {
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized === "") return [];
  const lines = normalized.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function buildWriteLines(content: string): DisplayLine[] {
  return splitCodeLines(content).map((text, i) => ({
    kind: "code",
    text,
    lineNumber: i + 1,
  }));
}

function buildEditLines(preview: CodePreview): DisplayLine[] {
  const all: DisplayLine[] = [];
  if (preview.diff && preview.diff.trim() !== "") {
    const raw = preview.diff.replace(/\r\n/g, "\n").split("\n");
    for (const rawLine of raw) {
      if (rawLine.startsWith("+++") || rawLine.startsWith("---")) {
        all.push({ kind: "meta", text: rawLine });
      } else if (rawLine.startsWith("+")) {
        all.push({ kind: "add", text: rawLine.slice(1) });
      } else if (rawLine.startsWith("-")) {
        all.push({ kind: "del", text: rawLine.slice(1) });
      } else if (rawLine.startsWith("@@")) {
        all.push({ kind: "meta", text: rawLine });
      } else {
        all.push({ kind: "ctx", text: rawLine });
      }
    }
  } else {
    for (const [i, edit] of preview.edits.entries()) {
      if (preview.edits.length > 1) all.push({ kind: "meta", text: `edit ${i + 1}/${preview.edits.length}` });
      for (const line of splitCodeLines(edit.oldText)) all.push({ kind: "del", text: line });
      for (const line of splitCodeLines(edit.newText)) all.push({ kind: "add", text: line });
    }
  }
  return all;
}

/** True while a preview is still mutating, so callers can skip folding and caching. */
export function isPreviewLive(phase: CodePhase): boolean {
  return phase === "streaming" || phase === "running";
}

/** Build the visible code/diff lines for the side panel. */
export function previewDisplayLines(
  preview: CodePreview | undefined,
  maxLines: number,
  startOverride?: number,
): PreviewView {
  const limit = Math.max(0, maxLines);
  if (!preview) return { lines: [], info: "", total: 0, start: 0, maxStart: 0 };
  // Images are rendered by `image-render.ts` from the file itself, so there are
  // no text lines to paginate.
  if (preview.toolName === "read") return { lines: [], info: "image", total: 0, start: 0, maxStart: 0 };
  const following = isPreviewLive(preview.phase);

  let all: DisplayLine[];
  if (preview.toolName === "write") {
    all = buildWriteLines(preview.content);
    if (all.length === 0) {
      return {
        lines: limit > 0 ? [{ kind: "meta", text: "waiting for content…" }] : [],
        info: "0 lines",
        total: 0,
        start: 0,
        maxStart: 0,
      };
    }
  } else {
    all = buildEditLines(preview);
    if (all.length === 0) {
      return {
        lines: limit > 0 ? [{ kind: "meta", text: "waiting for edits…" }] : [],
        info: "0 edits",
        total: 0,
        start: 0,
        maxStart: 0,
      };
    }
    // Fold before pagination so `total`, `maxStart` and the "↑ N above / ↓ N more"
    // hint all describe what is actually on screen. Streaming previews are left
    // unfolded: a run that is still growing would fold and unfold under the
    // reader on every frame.
    if (!following) all = foldContextLines(all);
  }

  const total = all.length;
  const maxStart = Math.max(0, total - limit);
  const defaultStart = following ? maxStart : 0;
  const start = startOverride === undefined ? defaultStart : Math.max(0, Math.min(maxStart, Math.trunc(startOverride)));
  const slice = all.slice(start, start + limit);

  let info: string;
  if (preview.toolName === "write") {
    const range = total > limit ? ` · lines ${start + 1}-${start + slice.length} of ${total}` : "";
    info = `${total} line${total === 1 ? "" : "s"}${range}`;
  } else {
    let adds = 0;
    let dels = 0;
    for (const line of all) {
      if (line.kind === "add") adds++;
      else if (line.kind === "del") dels++;
    }
    const editsLabel = preview.edits.length
      ? `${preview.edits.length} edit${preview.edits.length === 1 ? "" : "s"}`
      : "diff";
    const range = total > limit ? ` · lines ${start + 1}-${start + slice.length} of ${total}` : "";
    info = `${editsLabel} · +${adds} -${dels}${range}`;
  }

  return { lines: slice, info, total, start, maxStart };
}
