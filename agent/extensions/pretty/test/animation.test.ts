import assert from "node:assert/strict";
import { test } from "node:test";
import { SPINNER_FRAMES, animationDelayMs, spinnerFrame, waveIntensity } from "../animation.ts";

test("spinner frames cycle", () => {
  assert.ok(SPINNER_FRAMES.length > 0);
  assert.equal(spinnerFrame(0), SPINNER_FRAMES[0]);
  assert.equal(spinnerFrame(SPINNER_FRAMES.length), SPINNER_FRAMES[0]);
  assert.equal(spinnerFrame(-1), SPINNER_FRAMES[SPINNER_FRAMES.length - 1]);
});

test("waveIntensity produces a smooth bounded wave", () => {
  const values = Array.from({ length: 28 }, (_, col) => waveIntensity(col, 0, 28, 8));
  assert.ok(values.every((v) => v >= 0 && v <= 1));
  assert.equal(values[0], 0);
  assert.ok(Math.max(...values) > 0.95);
  // Outside the wave window.
  assert.equal(values[8], 0);
  // Moving phase moves the highlight.
  assert.ok(waveIntensity(13, 10, 28, 8) > 0);
  assert.equal(waveIntensity(13, 0, 28, 8), 0);
  assert.equal(waveIntensity(5, 0, 28, 1), 0);
});

test("animation delay is positive", () => {
  assert.ok(animationDelayMs() > 0);
});
