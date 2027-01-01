import assert from "node:assert/strict";
import { test } from "node:test";
import { createGlobalBridge } from "../bridge.ts";

test("repeated set/publish sequences are idempotent under equality", () => {
  const bridge = createGlobalBridge<{ value: number }>(Symbol("pi.test.bridge.idempotent"), {
    equals: (a, b) => a.value === b.value,
  });
  let calls = 0;
  bridge.subscribe(() => calls++);
  for (let i = 0; i < 10; i++) bridge.publish({ value: 1 });
  assert.equal(calls, 1);
  assert.equal(bridge.get()?.value, 1);
});

test("subscriber ordering is registration order and snapshot reads are live", () => {
  const bridge = createGlobalBridge<number>(Symbol("pi.test.bridge.order"));
  const seen: string[] = [];
  bridge.subscribe((value) => seen.push(`a${String(value)}`));
  bridge.subscribe((value) => seen.push(`b${String(value)}`));
  bridge.set(1);
  bridge.set(2);
  assert.deepEqual(seen, ["a1", "b1", "a2", "b2"]);
  assert.equal(bridge.get(), 2);
});
