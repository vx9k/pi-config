import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson, canonicalKey, repoIdentity } from "../keys.ts";

test("canonicalJson always returns a string for JSON-undefined values", () => {
  assert.equal(typeof canonicalJson(undefined), "string");
  assert.equal(canonicalJson(undefined), "null");
  assert.equal(
    canonicalJson(() => 1),
    "null",
  );
  assert.equal(canonicalJson(Symbol("x")), "null");
});

test("circular values fail deterministically instead of producing a cache key", () => {
  const value: Record<string, unknown> = { a: 1 };
  value["self"] = value;
  assert.throws(() => canonicalJson(value), /circular|Converting circular/i);
});

test("missing optional symbol ids normalize to null", () => {
  const identity = repoIdentity({ root: "/work" });
  assert.equal(canonicalKey(identity, "a.ts").symbolId, null);
  assert.equal(canonicalKey(identity, "a.ts", undefined).symbolId, null);
});
