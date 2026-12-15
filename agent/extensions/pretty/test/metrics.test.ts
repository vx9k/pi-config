import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LOCKED_IN_PHRASES,
  addDeltaSample,
  createRateWindow,
  estimateTokensPerSecond,
  lockInActivityLabel,
  lockInDegree,
  lockInTickMs,
  lockedInPhrase,
  pushSparkSample,
  sparkline,
} from "../metrics.ts";

test("estimateTokensPerSecond uses char-based fallback over rolling window", () => {
  const w = createRateWindow(500, 1000);
  // 160 chars over ~1s => 40 tokens/s.
  addDeltaSample(w, { at: 1200, chars: 80 });
  addDeltaSample(w, { at: 1400, chars: 80 });
  const tps = estimateTokensPerSecond(w, 1500);
  assert.ok(tps > 25 && tps < 45, `unexpected tps ${tps}`);
  // After the window expires, rate decays to zero.
  assert.equal(estimateTokensPerSecond(w, 4000), 0);
});

test("estimateTokensPerSecond prefers provider output token growth", () => {
  const w = createRateWindow(0, 5000);
  addDeltaSample(w, { at: 1000, tokens: 10, chars: 40 });
  addDeltaSample(w, { at: 2000, tokens: 110, chars: 40 });
  const tps = estimateTokensPerSecond(w, 2000);
  assert.equal(Math.round(tps), 100);
});

test("adaptive tick speeds up with token rate and is faster while streaming", () => {
  assert.equal(lockInTickMs(0, "waiting"), 90);
  assert.ok(lockInTickMs(0, "streaming") < lockInTickMs(0, "waiting"));
  assert.ok(lockInTickMs(500, "streaming") < lockInTickMs(0, "streaming"));
  assert.equal(lockInTickMs(500, "streaming"), 20);
  assert.ok(lockInTickMs(20, "tool") > lockInTickMs(20, "streaming"));
});

test("activity labels reflect phase, rate and active tool", () => {
  assert.equal(lockInActivityLabel("waiting"), "waiting");
  assert.equal(lockInActivityLabel("streaming", { tps: 48.2 }), "48 tok/s");
  assert.equal(lockInActivityLabel("streaming", { tps: 0 }), "streaming");
  assert.equal(lockInActivityLabel("thinking", { tps: 3.46 }), "thinking · 3.5 tok/s");
  assert.equal(lockInActivityLabel("toolcall", { tps: 12 }), "tool call · 12 tok/s");
  assert.equal(lockInActivityLabel("tool", { toolName: "bash", elapsed: "0.8s" }), "bash 0.8s");
  assert.equal(lockInActivityLabel("tool", {}), "tool");
});

test("locked-in degree escalates from calm to profane with rate", () => {
  assert.equal(lockInDegree(0, "waiting"), 0);
  assert.equal(lockInDegree(0, "streaming"), 1);
  assert.equal(lockInDegree(8, "streaming"), 1);
  assert.equal(lockInDegree(25, "streaming"), 2);
  assert.equal(lockInDegree(80, "thinking"), 3);
  assert.equal(lockedInPhrase(0), "LOCKED IN");
  assert.equal(lockedInPhrase(2), "LOCKED THE HELL IN");
  assert.equal(lockedInPhrase(3), "LOCKED THE FUCK IN");
  assert.equal(LOCKED_IN_PHRASES.length, 4);
});

test("sparkline samples are bounded and scaled", () => {
  let samples: number[] = [];
  for (let i = 0; i < 20; i++) samples = pushSparkSample(samples, i, 12);
  assert.equal(samples.length, 12);
  assert.deepEqual(samples, [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  assert.equal(sparkline([0, 10, 0], 8), "▁█▁");
  assert.equal(sparkline([], 8), "");
  assert.equal(sparkline([0, 0, 0], 8), "▁▁▁");
});
