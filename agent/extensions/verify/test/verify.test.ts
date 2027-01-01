import assert from "node:assert/strict";
import { test } from "node:test";
import { compactCheckOutput, stripAnsi } from "../compact.ts";
import { VerificationState } from "../state.ts";

test("ANSI and control sequences are stripped", () => {
  assert.equal(stripAnsi("\u001b[31merror\u001b[0m: bad\u001b]0;title\u0007"), "error: bad");
  assert.equal(stripAnsi("a\u0000b\u001fc"), "abc");
});

test("compact output keeps file/error lines and caps bytes", () => {
  const file = "src/app.ts";
  const stdout = [
    "> project@1.0.0 typecheck",
    "tsc --noEmit",
    "src/app.ts(12,4): error TS2322: Type 'string' is not assignable.",
    "src/other.ts(1,1): warning: unused",
    "noise line",
    ...Array.from({ length: 100 }, (_, index) => `noise ${String(index)}`),
  ].join("\n");
  const compacted = compactCheckOutput(stdout, "\u001b[31mfatal: boom\u001b[0m", {
    filePaths: [file],
    maxLines: 5,
    maxBytes: 4096,
  });
  assert.match(compacted.text, /src\/app\.ts\(12,4\): error TS2322/);
  assert.match(compacted.text, /fatal: boom/);
  assert.equal(compacted.text.includes("noise 99"), false);
  assert.equal(compacted.truncated, true);
  assert.ok(Buffer.byteLength(compacted.text, "utf8") <= 4200);
  const tiny = compactCheckOutput("x".repeat(5000), "", { filePaths: [], maxLines: 50, maxBytes: 600 });
  assert.ok(Buffer.byteLength(tiny.text, "utf8") <= 700);
});

test("retry state caps attempts and resets on success or new intent", () => {
  const state = new VerificationState();
  assert.equal(state.canRun(3), true);
  state.markDirty(["a.ts", "b.ts"]);
  assert.deepEqual(state.dirty, ["a.ts", "b.ts"]);
  assert.equal(state.recordFailure(), 1);
  assert.equal(state.recordFailure(), 2);
  assert.equal(state.canRun(3), true);
  assert.equal(state.recordFailure(), 3);
  assert.equal(state.canRun(3), false);
  state.recordSuccess();
  assert.equal(state.failedAttempts, 0);
  assert.equal(state.hasDirty, false);
  state.markDirty(["c.ts"]);
  state.recordFailure();
  state.reset();
  assert.equal(state.failedAttempts, 0);
  assert.equal(state.hasDirty, false);
});
