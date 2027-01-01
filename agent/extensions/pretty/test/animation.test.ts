import assert from "node:assert/strict";
import { test } from "node:test";
import { SPINNER_FRAMES, animationDelayMs, spinnerFrame } from "../animation.ts";

test("spinner frames cycle", () => {
  assert.equal(spinnerFrame(0), SPINNER_FRAMES[0]);
  assert.equal(spinnerFrame(SPINNER_FRAMES.length), SPINNER_FRAMES[0]);
  assert.equal(spinnerFrame(-1), SPINNER_FRAMES[SPINNER_FRAMES.length - 1]);
});

test("animation delay is positive and stable", () => {
  assert.ok(animationDelayMs() > 0);
  assert.equal(animationDelayMs(), animationDelayMs());
});
