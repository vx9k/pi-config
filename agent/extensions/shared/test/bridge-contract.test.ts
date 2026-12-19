import assert from "node:assert/strict";
import { test } from "node:test";
import { createGlobalBridge } from "../bridge.ts";

test("bridge contract: unset reads undefined, set publishes the value", () => {
  const key = Symbol("pi.test.bridge.contract");
  const bridge = createGlobalBridge<{ n: number }>(key);
  assert.equal(bridge.get(), undefined);
  bridge.set({ n: 1 });
  assert.deepEqual(bridge.get(), { n: 1 });
  bridge.set({ n: 2 });
  assert.deepEqual(bridge.get(), { n: 2 });
});

test("bridge subscribers see updates and can unsubscribe", () => {
  const bridge = createGlobalBridge<string>(Symbol("pi.test.bridge.subscribe"));
  const seen: (string | undefined)[] = [];
  const off = bridge.subscribe((value) => seen.push(value));
  bridge.set("a");
  bridge.set("b");
  off();
  bridge.set("c");
  assert.deepEqual(seen, ["a", "b"]);
});
