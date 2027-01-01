// vt-status.ts — drive OSC 9;4 progress, OSC 7 cwd and the window title from
// pretty's real session state.
//
// Pure: it owns no timers and no pi APIs, only a `VtWriter`, so the emission
// rules are testable. Duplicate state is filtered here rather than in the
// writer, because a terminal repaint of the same value is wasted traffic.

import type { VtWriter } from "../shared/vt.ts";

export type PrettyPhase = "idle" | "thinking" | "tool" | "error";

export interface VtStatusOptions {
  writer: VtWriter;
}

export interface VtStatus {
  /** Indeterminate while working, error on failure, clear on idle. */
  phase(next: PrettyPhase): void;
  /** Measured progress for batch tasks; a bad total degrades to indeterminate. */
  progress(done: number, total: number): void;
  /** Oscar 7 so a new pane/tab opens in the workspace. */
  cwd(path: string): void;
  /** Compact sanitized title. */
  title(text: string): void;
}

export function createVtStatus(options: VtStatusOptions): VtStatus {
  const { writer } = options;
  let phase: PrettyPhase = "idle";
  let lastCwd = "";
  let lastTitle = "";
  let indeterminate = false;

  const emitIndeterminate = (): void => {
    if (indeterminate) return;
    indeterminate = true;
    writer.progress(3);
  };

  return {
    phase: (next) => {
      if (next === phase) return;
      phase = next;
      switch (next) {
        case "thinking":
        case "tool":
          emitIndeterminate();
          return;
        case "error":
          indeterminate = false;
          writer.progress(2);
          return;
        case "idle":
          indeterminate = false;
          writer.progress(0);
          return;
      }
    },
    progress: (done, total) => {
      if (!Number.isFinite(total) || total <= 0) {
        emitIndeterminate();
        return;
      }
      const completed = Number.isFinite(done) ? Math.max(0, done) : 0;
      indeterminate = false;
      writer.progress(1, Math.round((completed / total) * 100));
    },
    cwd: (path) => {
      if (path === "" || path === lastCwd) return;
      lastCwd = path;
      writer.cwd(path);
    },
    title: (text) => {
      if (text.trim() === "" || text === lastTitle) return;
      lastTitle = text;
      writer.title(text);
    },
  };
}

/**
 * Read `details.progress = { done, total }` from a tool update.
 *
 * Generic on purpose: any tool that reports progress (checks runs, batches,
 * builds) drives the terminal progress bar without the VT layer knowing about
 * it, and a malformed payload is ignored rather than rendered.
 */
export function readToolProgress(value: unknown): { done: number; total: number } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const root = value as Record<string, unknown>;
  const nested =
    typeof root["details"] === "object" && root["details"] !== null
      ? (root["details"] as Record<string, unknown>)
      : undefined;
  const progress = root["progress"] ?? nested?.["progress"];
  // Accept a bare `{ done, total }` too: `checks` already emits `details.done`
  // and `details.total` for its own progress line, so it needs no change here.
  const record =
    typeof progress === "object" && progress !== null
      ? (progress as Record<string, unknown>)
      : nested !== undefined && "done" in nested
        ? nested
        : root;
  const done = record["done"];
  const total = record["total"];
  if (typeof done !== "number" || typeof total !== "number") return undefined;
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) return undefined;
  return { done, total };
}
