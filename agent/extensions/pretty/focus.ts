// focus.ts — minimal terminal focus listener for pretty.
//
// pi-tui owns focus reporting in `TuiAltScreen` (it consumes `CSI I`/`CSI O`
// itself) and leaves DEC 1004 off in `TuiMainScreen`, so this tracker only
// exists to publish a `focused` flag the extension can react to. It observes
// stdin without consuming, pauses itself when detached, and always turns DEC
// 1004 back off so `/reload` cannot stack listeners or leave the terminal
// reporting to a dead module.

import { dec1004 } from "../shared/vt.ts";

/** The subset of `process.stdin` we touch; a test seam. */
export interface FocusStream {
  on(event: "data", listener: (chunk: string | Buffer) => void): unknown;
  off(event: "data", listener: (chunk: string | Buffer) => void): unknown;
}

export interface FocusTrackerOptions {
  stdin: FocusStream;
  /** Raw sink for DEC 1004; throwing sinks are ignored. */
  write: (sequence: string) => void;
  /** Called only on transitions between focused and unfocused. */
  onChange: (focused: boolean) => void;
}

export interface FocusTracker {
  start(): void;
  stop(): void;
  readonly focused: boolean;
}

const FOCUS_IN = "\u001b[I";
const FOCUS_OUT = "\u001b[O";
/** Enough to recognise a sequence split across a chunk boundary. */
const CARRY_LIMIT = 8;

export function createFocusTracker(options: FocusTrackerOptions): FocusTracker {
  let started = false;
  let focused = true;
  let carry = "";

  const emit = (sequence: string): void => {
    try {
      options.write(sequence);
    } catch {
      // A closed stdout must not break input handling.
    }
  };

  const setFocused = (next: boolean): void => {
    if (next === focused) return;
    focused = next;
    try {
      options.onChange(next);
    } catch {
      // A subscriber's failure must not stop later focus events.
    }
  };

  const listener = (chunk: string | Buffer): void => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const buffer = carry + text;
    // Only the newest directive counts: a carried tail must not replay an older
    // focus-out after the current chunk already reported focus-in.
    const lastIn = buffer.lastIndexOf(FOCUS_IN);
    const lastOut = buffer.lastIndexOf(FOCUS_OUT);
    if (lastIn > lastOut) setFocused(true);
    else if (lastOut > lastIn) setFocused(false);
    carry = buffer.slice(-CARRY_LIMIT);
  };

  return {
    get focused() {
      return focused;
    },
    start: () => {
      if (started) return;
      started = true;
      carry = "";
      emit(dec1004(true));
      options.stdin.on("data", listener);
    },
    stop: () => {
      if (!started) return;
      started = false;
      carry = "";
      options.stdin.off("data", listener);
      emit(dec1004(false));
    },
  };
}

/** Animation policy: freeze the frame counter while the terminal is unfocused. */
export function nextFrame(frame: number, focused: boolean): number {
  return focused ? frame + 1 : frame;
}

/** Accent tone for chrome that should recede when unfocused. */
export function focusAccent(focused: boolean): "accent" | "borderMuted" {
  return focused ? "accent" : "borderMuted";
}
