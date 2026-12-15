import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LOCKED_IN_ICONS,
  SPINNER_FRAMES,
  animationDelayMs,
  lockedInDelayMs,
  lockedInIcon,
  spinnerFrame,
  turboWaveIntensity,
  waveIntensity,
} from "../animation.ts";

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

test("locked-in animations are faster and cycle icons", () => {
  assert.ok(lockedInDelayMs() > 0);
  assert.ok(lockedInDelayMs() < animationDelayMs());
  assert.equal(lockedInIcon(0), LOCKED_IN_ICONS[0]);
  assert.equal(lockedInIcon(LOCKED_IN_ICONS.length), LOCKED_IN_ICONS[0]);
  assert.equal(lockedInIcon(-1), LOCKED_IN_ICONS[LOCKED_IN_ICONS.length - 1]);
});

test("turbo wave is bounded and double-peaked", () => {
  const values = Array.from({ length: 36 }, (_, col) => turboWaveIntensity(col, 0));
  assert.ok(values.every((v) => v >= 0 && v <= 1));
  assert.ok(values.filter((v) => v > 0.5).length >= 6);
  assert.ok(Math.max(...values) > 0.9);
  // Phase moves the highlight.
  assert.notDeepEqual(
    values.slice(0, 18),
    Array.from({ length: 18 }, (_, col) => turboWaveIntensity(col, 5)),
  );
});
