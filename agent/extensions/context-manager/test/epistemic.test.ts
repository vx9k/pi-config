import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MemoryStore, memoryStorePath } from "../epistemic/store.ts";
import { MemorySecretError } from "../epistemic/secret.ts";
import { freshnessOf } from "../epistemic/freshness.ts";
import type { MemoryNode } from "../epistemic/types.ts";

async function withStore(fn: (store: MemoryStore, dir: string, clock: { now: number }) => void): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pi-memory-"));
  const clock = { now: 1_700_000_000_000 };
  const store = new MemoryStore({ agentDir: dir, now: () => clock.now });
  try {
    fn(store, dir, clock);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("namespaces are isolated exactly", async () => {
  await withStore((store) => {
    store.write({ namespace: "global", kind: "pref", title: "Style", body: "Use tabs", confidence: 0.9 });
    store.write({ namespace: "repo:aaaa1111", kind: "fact", title: "Build", body: "cargo", confidence: 0.8 });
    store.write({ namespace: "worktree:bbbb2222", kind: "episode", title: "Bug", body: "root cause", confidence: 0.7 });
    assert.equal(store.query({ namespaces: ["repo:aaaa1111"] }).nodes.length, 1);
    assert.equal(store.query({ namespaces: ["global"] }).nodes[0]?.title, "Style");
    assert.equal(store.query({ namespaces: ["repo:aaaa1111", "worktree:bbbb2222"] }).nodes.length, 2);
    assert.equal(store.query({ namespaces: ["repo:cccc3333"] }).nodes.length, 0);
  });
});

test("facts become stale on file hash change or git advance; episodes do not", async () => {
  await withStore((store, _dir, clock) => {
    store.write({
      namespace: "repo:aaaa1111",
      kind: "fact",
      title: "API shape",
      body: "parse() returns a tree",
      anchor: { filePath: "src/api.ts", fileHash: "hash-a", gitSha: "sha-1" },
      confidence: 0.9,
    });
    store.write({
      namespace: "repo:aaaa1111",
      kind: "episode",
      title: "Debug loop",
      body: "fixed by rebuilding",
      anchor: { filePath: "src/api.ts", fileHash: "hash-a", gitSha: "sha-1" },
      confidence: 0.6,
    });
    clock.now += 1000;

    const stable = store.query({
      namespaces: ["repo:aaaa1111"],
      freshness: { fileHashes: { "src/api.ts": "hash-a" }, currentGitSha: "sha-1", now: clock.now },
    });
    assert.equal(
      stable.nodes.every((node) => node.status === "active"),
      true,
    );

    const changed = store.query({
      namespaces: ["repo:aaaa1111"],
      freshness: { fileHashes: { "src/api.ts": "hash-b" }, currentGitSha: "sha-1", now: clock.now },
    });
    assert.equal(changed.nodes.find((node) => node.kind === "fact")?.status, "stale");
    assert.equal(changed.nodes.find((node) => node.kind === "episode")?.status, "active");
    assert.ok(changed.warnings.some((warning) => warning.startsWith("stale:")));

    const advanced = store.query({
      namespaces: ["repo:aaaa1111"],
      freshness: { fileHashes: { "src/api.ts": "hash-a" }, currentGitSha: "sha-2", now: clock.now },
    });
    assert.equal(advanced.nodes.find((node) => node.kind === "fact")?.status, "stale");
  });
});

test("contradictions are linked and never overwrite", async () => {
  await withStore((store) => {
    const first = store.write({ namespace: "repo:aaaa1111", kind: "fact", title: "Port", body: "9000" });
    const second = store.write({ namespace: "repo:aaaa1111", kind: "fact", title: "Port", body: "8080" });
    assert.equal(first.contradiction, false);
    assert.equal(second.contradiction, true);
    assert.match(second.warnings[0] ?? "", /contradicts existing memory/);
    const duplicate = store.write({ namespace: "repo:aaaa1111", kind: "fact", title: "Port", body: "8080" });
    assert.equal(duplicate.node.id, second.node.id);
    const result = store.query({ namespaces: ["repo:aaaa1111"], limit: 10 });
    assert.equal(result.nodes.length, 2);
    assert.equal(result.contradictions.length, 1);
    assert.ok(result.warnings.some((warning) => warning.startsWith("contradiction:")));
    const edges = store.edgesFor([first.node.id, second.node.id]);
    assert.deepEqual(
      edges.map((edge) => edge.kind),
      ["contradicts"],
    );
  });
});

test("retrieval is deterministic and token-bounded", async () => {
  await withStore((store) => {
    store.write({ namespace: "repo:aaaa1111", kind: "fact", title: "A", body: "short", confidence: 0.5 });
    store.write({ namespace: "repo:aaaa1111", kind: "fact", title: "B", body: "x".repeat(3000), confidence: 0.9 });
    store.write({ namespace: "repo:aaaa1111", kind: "fact", title: "C", body: "medium", confidence: 0.5 });
    const first = store.query({ namespaces: ["repo:aaaa1111"], maxChars: 400, limit: 10 });
    const second = store.query({ namespaces: ["repo:aaaa1111"], maxChars: 400, limit: 10 });
    assert.deepEqual(
      first.nodes.map((node) => node.title),
      second.nodes.map((node) => node.title),
    );
    assert.equal(first.nodes[0]?.title, "B");
    assert.equal(first.truncated, true);
    assert.ok(first.nodes.length < 3);
    const filtered = store.query({ namespaces: ["repo:aaaa1111"], text: "medium", limit: 10 });
    assert.deepEqual(
      filtered.nodes.map((node) => node.title),
      ["C"],
    );
  });
});

test("secrets are rejected and replaceExisting updates episodes", async () => {
  await withStore((store) => {
    assert.throws(
      () =>
        store.write({
          namespace: "repo:aaaa1111",
          kind: "fact",
          title: "Key",
          body: 'api_key = "sk-abcdefghijklmnopqrstuvwx"',
        }),
      MemorySecretError,
    );
    assert.throws(
      () =>
        store.write({
          namespace: "repo:aaaa1111",
          kind: "fact",
          title: "Key",
          body: "-----BEGIN RSA PRIVATE KEY-----",
        }),
      MemorySecretError,
    );
    store.write({
      namespace: "repo:aaaa1111",
      kind: "episode",
      title: "verification tsc failed",
      body: "first failure",
      replaceExisting: true,
      anchor: { filePath: "src/a.ts" },
    });
    store.write({
      namespace: "repo:aaaa1111",
      kind: "episode",
      title: "verification tsc failed",
      body: "second failure",
      replaceExisting: true,
      anchor: { filePath: "src/a.ts" },
    });
    const nodes = store.query({ namespaces: ["repo:aaaa1111"] }).nodes;
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0]?.body, "second failure");
  });
});

test("rollback flags post-checkpoint nodes; prune removes them", async () => {
  await withStore((store, _dir, clock) => {
    store.write({ namespace: "repo:aaaa1111", kind: "fact", title: "Old", body: "kept" });
    const checkpointAt = clock.now;
    clock.now += 10_000;
    store.write({ namespace: "repo:aaaa1111", kind: "fact", title: "New", body: "after checkpoint" });
    const marked = store.markRolledBack(checkpointAt);
    assert.equal(marked, 1);
    const result = store.query({ namespaces: ["repo:aaaa1111"] });
    assert.equal(result.nodes.find((node) => node.title === "New")?.status, "rolled_back");
    assert.ok(result.warnings.some((warning) => warning.startsWith("rolled back:")));
    clock.now += 40 * 86_400_000;
    const pruned = store.prune({ olderThanDays: 30 });
    assert.equal(pruned, 1);
    assert.equal(store.query({ namespaces: ["repo:aaaa1111"] }).nodes.length, 1);
    assert.match(memoryStorePath("/tmp/x"), /memory\/epistemic\.db$/);
  });
});

test("freshness decay and weight ranking", () => {
  const base: MemoryNode = {
    id: "n1",
    namespace: "repo:aaaa1111",
    kind: "fact",
    title: "t",
    body: "b",
    anchor: { filePath: "a.ts", fileHash: "h", gitSha: "s" },
    status: "active",
    confidence: 1,
    weight: 1,
    createdAt: 0,
    updatedAt: 0,
  };
  const stale = freshnessOf(base, { fileHashes: { "a.ts": "different" }, now: 0 });
  assert.equal(stale.status, "stale");
  assert.match(stale.reason ?? "", /file hash changed/);
  assert.ok(stale.weight <= 0.25);
  const newer = freshnessOf({ ...base, updatedAt: 86_400_000 }, { now: 86_400_000 });
  assert.ok(newer.weight > 0.9);
  const old = freshnessOf({ ...base, updatedAt: 0 }, { now: 30 * 86_400_000 });
  assert.ok(old.weight <= 0.51);
  const rolled = freshnessOf({ ...base, status: "rolled_back" }, { now: 0 });
  assert.equal(rolled.status, "rolled_back");
  assert.ok(rolled.weight <= 0.1);
});
