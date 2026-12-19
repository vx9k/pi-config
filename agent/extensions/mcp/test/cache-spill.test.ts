import assert from "node:assert/strict";
import { test } from "node:test";
import { CachedLoader, TtlCache } from "../cache.ts";
import { byteLength, shouldSpill, spillFileName, spillPreview, spillToDisk, spillSummary } from "../spill.ts";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("TTL cache honors hints and invalidation", () => {
  let now = 1000;
  const cache = new TtlCache<string>(() => now);
  cache.set("a", "value", { ttlMs: 0, cacheScope: "public" });
  assert.equal(cache.get("a"), undefined, "ttlMs 0 is immediately stale");
  cache.set("a", "value", { ttlMs: 100, cacheScope: "private" });
  assert.equal(cache.get("a"), "value");
  now += 50;
  assert.equal(cache.get("a"), "value");
  now += 51;
  assert.equal(cache.get("a"), undefined);
  cache.set("tools", "t", { ttlMs: 1000, cacheScope: "public" });
  cache.set("tools:page2", "t2", { ttlMs: 1000, cacheScope: "public" });
  assert.equal(cache.invalidatePrefix("tools"), 2);
  assert.deepEqual(cache.stats(), { hits: 2, misses: 2, entries: 0 });
});

test("CachedLoader de-duplicates concurrent loads", async () => {
  const cache = new TtlCache<number>();
  const loader = new CachedLoader(cache);
  let produced = 0;
  const load = async (): Promise<number> => {
    produced += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return 7;
  };
  const [a, b] = await Promise.all([
    loader.load("k", async () => ({ value: await load(), hints: { ttlMs: 1000, cacheScope: "private" } })),
    loader.load("k", async () => ({ value: await load(), hints: { ttlMs: 1000, cacheScope: "private" } })),
  ]);
  assert.equal(a, 7);
  assert.equal(b, 7);
  assert.equal(produced, 1);
  assert.equal(loader.stats().misses, 2);
});

test("spill threshold and previews use UTF-8 byte sizes", () => {
  assert.equal(byteLength("héllo"), 6);
  assert.equal(shouldSpill("12345", 4), true);
  assert.equal(shouldSpill("1234", 4), false);
  assert.equal(shouldSpill("anything", 0), false, "0 disables spilling");
  assert.match(spillPreview("abcdef", 3), /abc\n… \(preview truncated/);
  assert.equal(spillFileName("my server", "get/weather", 1), "my_server-get_weather-1.txt");
});

test("spillToDisk writes the full payload with a compact summary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-spill-"));
  try {
    const payload = "x".repeat(5000);
    const result = await spillToDisk(payload, {
      directory: dir,
      server: "mock",
      tool: "big",
      thresholdBytes: 100,
      previewBytes: 64,
    });
    assert.equal(result.bytes, 5000);
    assert.equal(await readFile(result.path, "utf8"), payload);
    const mode = (await stat(result.path)).mode & 0o777;
    assert.equal(mode, 0o600);
    const summary = spillSummary(result);
    assert.match(summary, /spilled to disk: 5000 bytes/);
    assert.match(summary, new RegExp(result.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
