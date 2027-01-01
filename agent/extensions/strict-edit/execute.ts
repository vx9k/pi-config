// execute.ts — strict edit execution independent of the pi runtime.
import { resolve } from "node:path";
import type { EditHookRequest, EditToolIo } from "../shared/edit-hooks.ts";
import { applyHunks, type EditHunk } from "./hunks.ts";

export interface EditToolInput {
  path: string;
  edits: EditHunk[];
}

export interface EditToolDetails {
  diff: string;
  patch: string;
  firstChangedLine?: number;
}

function splitBom(raw: string): { bom: string; text: string } {
  return raw.startsWith("\uFEFF") ? { bom: "\uFEFF", text: raw.slice(1) } : { bom: "", text: raw };
}

export function summarizeDiff(path: string, hunks: readonly EditHunk[]): EditToolDetails {
  const lines = hunks.slice(0, 12).map((hunk, index) => {
    const oldFirst = hunk.oldText.split(/\r?\n/).find((line) => line.trim() !== "") ?? "";
    const newFirst = hunk.newText.split(/\r?\n/).find((line) => line.trim() !== "") ?? "";
    return `@@ hunk ${String(index + 1)} @@\n- ${oldFirst.slice(0, 160)}\n+ ${newFirst.slice(0, 160)}`;
  });
  const more = hunks.length > 12 ? `\n… ${String(hunks.length - 12)} more hunk(s)` : "";
  return { diff: `--- ${path}\n+++ ${path}\n${lines.join("\n")}${more}`, patch: "" };
}

export async function executeStrict(
  request: EditHookRequest,
  io: EditToolIo,
): Promise<{ content: { type: "text"; text: string }[]; details: EditToolDetails }> {
  if (request.signal?.aborted) throw new Error("Operation aborted");
  if (request.edits.length === 0) {
    throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
  }
  const absolutePath = resolve(request.cwd, request.path);
  await io.access(absolutePath);
  if (request.signal?.aborted) throw new Error("Operation aborted");
  const raw = (await io.read(absolutePath)).toString("utf8");
  const { bom, text } = splitBom(raw);
  if (request.signal?.aborted) throw new Error("Operation aborted");
  const applied = applyHunks(text, request.edits, request.path);
  const info = await io.stat(absolutePath);
  if (request.signal?.aborted) throw new Error("Operation aborted");
  await io.writeAtomic(absolutePath, bom + applied.content, info.mode);
  return {
    content: [
      {
        type: "text",
        text: `Successfully replaced ${String(applied.applied)} block(s) in ${request.path}.`,
      },
    ],
    details: summarizeDiff(request.path, request.edits),
  };
}

export function normalizeInput(input: unknown): EditToolInput {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Edit tool input is invalid.");
  }
  const record = input as Record<string, unknown>;
  let edits: unknown = record["edits"];
  if (typeof edits === "string") {
    try {
      edits = JSON.parse(edits) as unknown;
    } catch {
      edits = undefined;
    }
  }
  const hunks: EditHunk[] = [];
  const push = (value: unknown): void => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return;
    const hunk = value as Record<string, unknown>;
    if (typeof hunk["oldText"] === "string" && typeof hunk["newText"] === "string") {
      hunks.push({ oldText: hunk["oldText"], newText: hunk["newText"] });
    }
  };
  if (Array.isArray(edits)) for (const entry of edits) push(entry);
  else push(edits);
  if (typeof record["oldText"] === "string" && typeof record["newText"] === "string") {
    push({ oldText: record["oldText"], newText: record["newText"] });
  }
  if (typeof record["path"] !== "string" || hunks.length === 0) {
    throw new Error("Edit tool input is invalid. Provide path and at least one edit.");
  }
  return { path: record["path"], edits: hunks };
}
