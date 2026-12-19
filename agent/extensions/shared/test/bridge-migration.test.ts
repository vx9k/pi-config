import assert from "node:assert/strict";
import { test } from "node:test";
import { createGlobalBridge } from "../bridge.ts";

test("a raw legacy status value is adopted instead of breaking notify", () => {
  const key = Symbol("pi.test.bridge.legacy-status");
  Reflect.set(globalThis, key, { mode: "auto", locked: 2 });
  const bridge = createGlobalBridge<{ mode: string; locked: number }>(key);
  assert.deepEqual(bridge.get(), { mode: "auto", locked: 2 });
  assert.doesNotThrow(() => {
    bridge.set({ mode: "off", locked: 0 });
  });
  assert.deepEqual(bridge.get(), { mode: "off", locked: 0 });

  const seen: ({ mode: string; locked: number } | undefined)[] = [];
  bridge.subscribe((value) => seen.push(value));
  bridge.set({ mode: "aggressive", locked: 1 });
  assert.deepEqual(seen, [{ mode: "aggressive", locked: 1 }]);
});

test("the pre-generic route shape keeps its snapshot and listeners", () => {
  const key = Symbol("pi.test.bridge.legacy-route");
  const listeners = new Set<(value: { requested: string } | undefined) => void>();
  Reflect.set(globalThis, key, { snapshot: { requested: "model-a" }, listeners });
  const bridge = createGlobalBridge<{ requested: string }>(key);
  assert.deepEqual(bridge.get(), { requested: "model-a" });

  let seen: { requested: string } | undefined;
  const off = bridge.subscribe((value) => {
    seen = value;
  });
  bridge.set({ requested: "model-b" });
  assert.deepEqual(seen, { requested: "model-b" });
  assert.equal(listeners.size, 1);
  off();
  assert.equal(listeners.size, 0);
});

test("a malformed slot falls back to an empty bridge and later works", () => {
  const key = Symbol("pi.test.bridge.malformed");
  Reflect.set(globalThis, key, "not-a-bridge");
  const bridge = createGlobalBridge<number>(key);
  assert.equal(bridge.get(), undefined);
  bridge.set(1);
  assert.equal(bridge.get(), 1);
});
