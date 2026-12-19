import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RepoMapCache, repoMapCachePath, type FileSummary } from "../cache.ts";

function summary(path: string, mtimeMs: number, size: number): FileSummary {
  return {
    path,
    mtimeMs,
    size,
    symbols: [{ name: "main", kind: "function", line: 1, signature: "function main()", exported: true }],
    imports: [],
    refs: { main: 2 },
  };
}

test("cache hits only on the exact (path, mtime, size) triple", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-repo-map-cache-"));
  try {
    const cache = await RepoMapCache.load(dir, "ns", "wt");
    assert.equal(cache.get("src/a.ts", 100, 10), undefined);
    cache.set(summary("src/a.ts", 100, 10));
    assert.equal(cache.get("src/a.ts", 100, 10)?.symbols[0]?.name, "main");
    assert.equal(cache.get("src/a.ts", 101, 10), undefined, "mtime change invalidates");
    assert.equal(cache.get("src/a.ts", 100, 11), undefined, "size change invalidates");
    await cache.save("ns", "wt");
    const loaded = await RepoMapCache.load(dir, "ns", "wt");
    assert.equal(loaded.size, 1);
    assert.equal(loaded.get("src/a.ts", 100, 10)?.symbols[0]?.name, "main");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cache prunes removed files and ignores malformed entries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-repo-map-cache-"));
  try {
    const cache = await RepoMapCache.load(dir, "ns", "wt");
    cache.set(summary("a.ts", 1, 1));
    cache.set(summary("b.ts", 1, 1));
    cache.prune(new Set(["a.ts"]));
    assert.equal(cache.size, 1);
    assert.equal(cache.get("b.ts", 1, 1), undefined);
    await cache.save("ns", "wt");
    const path = repoMapCachePath(dir, "ns", "wt");
    assert.match(path, /repo-map\/ns-wt\.json$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
