import assert from "node:assert/strict";
import { test } from "node:test";
import { collectPages, PaginationError } from "../pagination.ts";
import { mcpToolName, sortJsonValue, stableNamedOrder, stableStringify } from "../stable.ts";
import { decidePolicy, describePolicy, matchGlob } from "../policy.ts";

test("pagination collects pages, carries hints and stops at nextCursor end", async () => {
  const cursors: (string | undefined)[] = [];
  const collected = await collectPages<number>(async (cursor) => {
    await Promise.resolve();
    cursors.push(cursor);
    if (cursor === undefined) return { items: [1, 2], nextCursor: "p2", hints: { ttlMs: 1000, cacheScope: "public" } };
    return { items: [3], hints: { ttlMs: 2000, cacheScope: "private" } };
  });
  assert.deepEqual(collected.items, [1, 2, 3]);
  assert.deepEqual(cursors, [undefined, "p2"]);
  assert.equal(collected.pages, 2);
  assert.deepEqual(collected.hints, { ttlMs: 1000, cacheScope: "public" });
});

test("pagination aborts on a repeated cursor instead of looping", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      collectPages<string>(() => {
        calls += 1;
        return Promise.resolve({ items: [`i${String(calls)}`], nextCursor: "same" });
      }),
    (err: unknown) => {
      assert.ok(err instanceof PaginationError);
      assert.equal(err.reason, "duplicate_cursor");
      return true;
    },
  );
  assert.equal(calls, 2);
});

test("pagination enforces the page cap", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      collectPages<string>(
        () => {
          calls += 1;
          return Promise.resolve({ items: [], nextCursor: `c${String(calls)}` });
        },
        { maxPages: 3 },
      ),
    (err: unknown) => err instanceof PaginationError && err.reason === "max_pages",
  );
  assert.equal(calls, 3);
});

test("deterministic schema and tool ordering are stable across key order", () => {
  const first = { type: "object", properties: { b: { type: "string" }, a: { type: "integer" } }, required: ["b", "a"] };
  const second = {
    required: ["b", "a"],
    properties: { a: { type: "integer" }, b: { type: "string" } },
    type: "object",
  };
  assert.equal(stableStringify(first), stableStringify(second));
  assert.equal(
    stableStringify(sortJsonValue(first)),
    '{"properties":{"a":{"type":"integer"},"b":{"type":"string"}},"required":["b","a"],"type":"object"}',
  );
  const tools = [{ name: "zeta" }, { name: "alpha" }, { name: "beta" }];
  assert.deepEqual(
    stableNamedOrder(tools).map((tool) => tool.name),
    ["alpha", "beta", "zeta"],
  );
  assert.equal(mcpToolName("my-server", "get.weather/v2"), "mcp__my_server__get_weather_v2");
});

test("policy globs and precedence: deny > ask > allow > default", () => {
  assert.equal(matchGlob("get_*", "get_weather"), true);
  assert.equal(matchGlob("get_?", "get_x"), true);
  assert.equal(matchGlob("get_?", "get_xy"), false);
  assert.equal(matchGlob("a.b", "axb"), false);
  const policy = {
    default: "allow" as const,
    allow: ["github:*"],
    ask: ["*:delete_*"],
    deny: ["github:delete_repo"],
  };
  assert.equal(decidePolicy(policy, "github", "delete_repo"), "deny");
  assert.equal(decidePolicy(policy, "github", "delete_file"), "ask");
  assert.equal(decidePolicy(policy, "github", "get_me"), "allow");
  assert.equal(decidePolicy(policy, "other", "get_me"), "allow");
  assert.equal(decidePolicy({ default: "deny" }, "other", "get_me"), "deny");
  assert.equal(decidePolicy({ ask: ["github"] }, "github", "anything"), "ask");
  assert.match(describePolicy(policy), /deny: github:delete_repo/);
});
