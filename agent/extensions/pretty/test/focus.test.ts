import assert from "node:assert/strict";
import { test } from "node:test";
import { createFocusTracker, focusAccent, nextFrame, type FocusStream } from "../focus.ts";

function fakeStream(): FocusStream & { readonly listeners: Set<(chunk: string) => void>; emit(chunk: string): void } {
  const listeners = new Set<(chunk: string) => void>();
  return {
    listeners,
    on: (_event, listener) => {
      listeners.add(listener);
    },
    off: (_event, listener) => {
      listeners.delete(listener);
    },
    emit: (chunk) => {
      for (const listener of listeners) listener(chunk);
    },
  };
}

function recorder(): { written: string[]; write: (text: string) => void } {
  const written: string[] = [];
  return { written, write: (text) => written.push(text) };
}

test("focus-out and focus-in are parsed from a single chunk", () => {
  const stream = fakeStream();
  const seen: boolean[] = [];
  const tracker = createFocusTracker({ stdin: stream, write: () => undefined, onChange: (f) => seen.push(f) });
  tracker.start();
  stream.emit("\u001b[O");
  stream.emit("\u001b[I");
  assert.deepEqual(seen, [false, true]);
  tracker.stop();
});

test("a focus sequence split across chunks is still recognised", () => {
  const stream = fakeStream();
  const seen: boolean[] = [];
  const tracker = createFocusTracker({ stdin: stream, write: () => undefined, onChange: (f) => seen.push(f) });
  tracker.start();
  stream.emit("partial");
  stream.emit("\u001b");
  stream.emit("[");
  stream.emit("O");
  assert.deepEqual(seen, [false]);
  tracker.stop();
});

test("unrelated input never flips the state", () => {
  const stream = fakeStream();
  const seen: boolean[] = [];
  const tracker = createFocusTracker({ stdin: stream, write: () => undefined, onChange: (f) => seen.push(f) });
  tracker.start();
  stream.emit("\u001b[O");
  stream.emit("\u001b[A");
  stream.emit("plain text");
  stream.emit("\u001b[I\u001b[I");
  assert.deepEqual(seen, [false, true], "arrow keys and text are ignored, repeats are deduplicated");
  tracker.stop();
});

test("start enables DEC 1004 exactly once and stop disables it", () => {
  const stream = fakeStream();
  const sink = recorder();
  const tracker = createFocusTracker({ stdin: stream, write: sink.write, onChange: () => undefined });
  tracker.start();
  tracker.start();
  assert.deepEqual(sink.written, ["\u001b[?1004h"]);
  tracker.stop();
  tracker.stop();
  assert.deepEqual(sink.written, ["\u001b[?1004h", "\u001b[?1004l"]);
});

test("a reload cycle reattaches without stacking listeners", () => {
  const stream = fakeStream();
  const tracker = createFocusTracker({ stdin: stream, write: () => undefined, onChange: () => undefined });
  for (let cycle = 0; cycle < 3; cycle += 1) {
    tracker.start();
    assert.equal(stream.listeners.size, 1, "one listener per tracker at any time");
    tracker.stop();
    assert.equal(stream.listeners.size, 0, "stop removes it");
  }
});

test("stop leaves no listener behind even after data arrived", () => {
  const stream = fakeStream();
  const seen: boolean[] = [];
  const tracker = createFocusTracker({ stdin: stream, write: () => undefined, onChange: (f) => seen.push(f) });
  tracker.start();
  stream.emit("\u001b[O");
  tracker.stop();
  stream.emit("\u001b[I");
  assert.deepEqual(seen, [false], "no callbacks after stop");
  assert.equal(stream.listeners.size, 0);
});

test("a throwing writer or listener cannot break stdin handling", () => {
  const stream = fakeStream();
  const tracker = createFocusTracker({
    stdin: stream,
    write: () => {
      throw new Error("EPIPE");
    },
    onChange: () => {
      throw new Error("boom");
    },
  });
  assert.doesNotThrow(() => {
    tracker.start();
    stream.emit("\u001b[I");
    tracker.stop();
  });
});

test("animation freezes while unfocused and resumes on focus", () => {
  assert.equal(nextFrame(4, true), 5);
  assert.equal(nextFrame(4, false), 4, "a hidden tab must not keep burning frames");
});

test("chrome uses the muted tone when unfocused", () => {
  assert.equal(focusAccent(true), "accent");
  assert.equal(focusAccent(false), "borderMuted");
});
