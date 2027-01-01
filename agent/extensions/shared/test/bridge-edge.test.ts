import assert from "node:assert/strict";
import { test } from "node:test";
import { createGlobalBridge } from "../bridge.ts";

test("bridges with different keys never share state", () => {
  const a = createGlobalBridge<number>(Symbol("pi.test.bridge.a"));
  const b = createGlobalBridge<number>(Symbol("pi.test.bridge.b"));
  a.set(1);
  b.set(2);
  assert.equal(a.get(), 1);
  assert.equal(b.get(), 2);
  assert.equal(createGlobalBridge<number>(Symbol.for("pi.test.bridge.shared")).get(), undefined);
});

test("the same registered symbol resolves to the same bridge across modules", () => {
  const key = Symbol.for("pi.test.bridge.registered");
  const a = createGlobalBridge<{ v: string }>(key);
  const b = createGlobalBridge<{ v: string }>(key);
  a.set({ v: "x" });
  assert.deepEqual(b.get(), { v: "x" });
  b.set({ v: "y" });
  assert.deepEqual(a.get(), { v: "y" });
});

test("clear empties the bridge and only notifies when it had a value", () => {
  const bridge = createGlobalBridge<number>(Symbol("pi.test.bridge.clear"));
  let calls = 0;
  bridge.subscribe(() => calls++);
  bridge.clear();
  assert.equal(calls, 0);
  bridge.set(1);
  bridge.clear();
  assert.equal(calls, 2);
  assert.equal(bridge.get(), undefined);
  bridge.clear();
  assert.equal(calls, 2);
});
