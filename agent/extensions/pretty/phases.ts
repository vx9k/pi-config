// phases.ts — visual phase model for the working indicator.
//
// One concept, one colour: what is the agent doing right now. The phase drives
// the spinner colour, the label in the editor's top border, and the sidebar
// status line, so the stage is readable at a glance without extra chrome.
import type { LockInPhase } from "./metrics.ts";

export type DisplayPhase = "idle" | "waiting" | "thinking" | "writing" | "reading" | "tool";

/** Tools that only read state: colouring them "reading" makes the stage legible. */
const READING_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "glob",
  "web_fetch",
  "web_search",
  "memory",
  "lsp",
  "diagnostics",
  "review",
  "tool_search",
]);

/** Tools that change files. */
const WRITING_TOOLS = new Set(["write", "edit", "apply_patch", "notebook_edit", "multiedit"]);

/** Map a tool name to a phase; anything else stays a generic tool call. */
export function toolPhase(toolName: string): "reading" | "writing" | "tool" {
  const name = toolName.trim().toLowerCase();
  if (WRITING_TOOLS.has(name)) return "writing";
  if (READING_TOOLS.has(name)) return "reading";
  return "tool";
}

export interface PhaseInput {
  working: boolean;
  phase: LockInPhase;
  toolName?: string | null | undefined;
}

/** Collapse pi's stream phases + the active tool name into one display phase. */
export function displayPhase(input: PhaseInput): DisplayPhase {
  if (!input.working) return "idle";
  switch (input.phase) {
    case "thinking":
      return "thinking";
    case "streaming":
      return "writing";
    case "tool":
    case "toolcall":
      return input.toolName ? toolPhase(input.toolName) : "tool";
    case "waiting":
    default:
      return "waiting";
  }
}

/** Theme foreground tokens used for stages; a subset of pi's `ThemeColor`. */
export type PhaseColor = "success" | "dim" | "warning" | "accent" | "muted";

/** Theme colour per phase. */
export const PHASE_COLORS: Record<DisplayPhase, PhaseColor> = {
  idle: "success",
  waiting: "dim",
  thinking: "warning",
  writing: "success",
  reading: "accent",
  tool: "muted",
};

/** Short lowercase label; empty for idle so the border stays quiet. */
export const PHASE_LABELS: Record<DisplayPhase, string> = {
  idle: "",
  waiting: "waiting",
  thinking: "thinking",
  writing: "writing",
  reading: "reading",
  tool: "tool",
};

export function phaseLabel(phase: DisplayPhase): string {
  return PHASE_LABELS[phase];
}

export function phaseColor(phase: DisplayPhase, enabled = true): PhaseColor {
  return enabled ? PHASE_COLORS[phase] : "accent";
}

/** `thinking · 4s`, or `reading main.ts · 4s` when a detail is known. */
export function formatPhaseStatus(
  phase: DisplayPhase,
  options: { elapsed?: string; detail?: string } = {},
): string {
  const parts = [phaseLabel(phase) || "idle"];
  if (options.detail) parts.push(options.detail);
  if (options.elapsed) parts.push(options.elapsed);
  return parts.join(" · ");
}
