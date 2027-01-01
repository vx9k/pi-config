import assert from "node:assert/strict";
import { test } from "node:test";
import { createGlobalBridge } from "../bridge.ts";

test("a throwing listener cannot break other listeners or the setter", () => {
  const bridge = createGlobalBridge<number>(Symbol("pi.test.bridge.throwing"));
  let good = 0;
  bridge.subscribe(() => {
    throw new Error("boom");
  });
  bridge.subscribe(() => {
    good++;
  });
  assert.doesNotThrow(() => {
    bridge.set(1);
  });
  assert.equal(good, 1);
  assert.equal(bridge.get(), 1);
});

test("publish deduplicates equal values while set always notifies", () => {
  const bridge = createGlobalBridge<{ a: number; b: string }>(Symbol("pi.test.bridge.publish"), {
    equals: (a, b) => a.a === b.a && a.b === b.b,
  });
  let calls = 0;
  bridge.subscribe(() => calls++);
  assert.equal(bridge.publish({ a: 1, b: "x" }), true);
  assert.equal(bridge.publish({ a: 1, b: "x" }), false);
  assert.equal(calls, 1);
  bridge.set({ a: 1, b: "x" });
  assert.equal(calls, 2);
});

test("unsubscribe during notification is safe", () => {
  const bridge = createGlobalBridge<number>(Symbol("pi.test.bridge.unsubscribe-during"));
  let calls = 0;
  const off = bridge.subscribe(() => {
    calls++;
    off();
  });
  bridge.set(1);
  bridge.set(2);
  assert.equal(calls, 1);
});
