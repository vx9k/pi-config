import assert from "node:assert/strict";
import { test } from "node:test";
import { compareCanonicalKeys, canonicalKey, repoIdentity, stableSortBy } from "../keys.ts";

test("stableSortBy preserves input order for ties", () => {
  const items = [
    { id: "a", rank: 1 },
    { id: "b", rank: 1 },
    { id: "c", rank: 0 },
  ];
  assert.deepEqual(
    stableSortBy(items, (item) => String(item.rank)).map((item) => item.id),
    ["c", "a", "b"],
  );
});

test("canonical key ordering is total and independent of insertion order", () => {
  const identity = repoIdentity({ root: "/work", remoteUrl: "git@example.com:a/b.git", gitSha: "sha" });
  const keys = [
    canonicalKey(identity, "b.ts"),
    canonicalKey(identity, "a.ts"),
    canonicalKey(identity, "a.ts", "sym"),
  ];
  const sorted = [...keys].sort(compareCanonicalKeys);
  assert.deepEqual(sorted.map((key) => `${key.filePath}:${key.symbolId ?? "-"}`), [
    "a.ts:-",
    "a.ts:sym",
    "b.ts:-",
  ]);
  assert.deepEqual([...keys].reverse().sort(compareCanonicalKeys), sorted);
});
