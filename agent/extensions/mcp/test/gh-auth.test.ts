import assert from "node:assert/strict";
import { test } from "node:test";
import { createGhAuthHooks } from "../gh-auth.ts";

test("no host token means no Authorization header and no prompt", async () => {
  const hooks = createGhAuthHooks({ resolveToken: () => undefined });
  assert.equal(hooks.interactive, false);
  assert.equal(await hooks.authHeaders(), undefined);
  await hooks.login();
  assert.equal(await hooks.authHeaders(), undefined);
});

test("a host token becomes a bearer header", async () => {
  const hooks = createGhAuthHooks({ resolveToken: () => ({ token: "gho_abc", source: "gh-cli" }) });
  assert.deepEqual(await hooks.authHeaders(), { Authorization: "Bearer gho_abc" });
});

test("blank tokens are treated as signed out", async () => {
  const hooks = createGhAuthHooks({ resolveToken: () => ({ token: "   ", source: "env" }) });
  assert.equal(await hooks.authHeaders(), undefined);
});

test("the token is reused within the TTL and re-resolved after it", async () => {
  let calls = 0;
  let clock = 1_000;
  const hooks = createGhAuthHooks({
    resolveToken: () => {
      calls += 1;
      return { token: `t${String(calls)}`, source: "gh-cli" };
    },
    ttlMs: 1_000,
    now: () => clock,
  });

  assert.deepEqual(await hooks.authHeaders(), { Authorization: "Bearer t1" });
  clock += 500;
  assert.deepEqual(await hooks.authHeaders(), { Authorization: "Bearer t1" });
  assert.equal(calls, 1, "within the TTL the cached token is reused");

  clock += 600;
  assert.deepEqual(await hooks.authHeaders(), { Authorization: "Bearer t2" });
  assert.equal(calls, 2, "past the TTL the host is asked again");
});

test("login() drops the cached token so a rotated credential is picked up", async () => {
  let token: string | undefined = "first";
  const hooks = createGhAuthHooks({ resolveToken: () => (token ? { token, source: "gh-cli" } : undefined) });

  assert.deepEqual(await hooks.authHeaders(), { Authorization: "Bearer first" });
  token = "rotated";
  await hooks.login();
  assert.deepEqual(await hooks.authHeaders(), { Authorization: "Bearer rotated" });

  token = undefined;
  await hooks.login();
  assert.equal(await hooks.authHeaders(), undefined, "signing out is reflected immediately");
});
