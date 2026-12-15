import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clearRoute,
  emptyRoute,
  getRoute,
  onRouteChange,
  publishRoute,
} from "../openrouter-route.ts";

test("publishRoute merges patches and keeps one snapshot", () => {
  clearRoute();
  assert.equal(publishRoute({ provider: "together", strategy: "fallback", attempt: 2 }), true);
  assert.equal(getRoute()?.provider, "together");
  assert.equal(getRoute()?.attempt, 2);
  // A second patch merges instead of replacing.
  publishRoute({ cache: "HIT", generationId: "gen-1" });
  assert.equal(getRoute()?.provider, "together");
  assert.equal(getRoute()?.cache, "HIT");
  assert.equal(getRoute()?.generationId, "gen-1");
  assert.ok((getRoute()?.updatedAt ?? 0) > 0);
});

test("publishRoute is a no-op when nothing changed", () => {
  clearRoute();
  let calls = 0;
  const off = onRouteChange(() => calls++);
  publishRoute({ provider: "deepinfra", attempt: 1 });
  assert.equal(calls, 1);
  // Same values, apart from updatedAt, must not notify again.
  assert.equal(publishRoute({ provider: "deepinfra", attempt: 1 }), false);
  assert.equal(calls, 1);
  off();
});

test("pipeline changes count as changes", () => {
  clearRoute();
  let calls = 0;
  const off = onRouteChange(() => calls++);
  publishRoute({ provider: "deepinfra", pipeline: ["plugin:web-search"] });
  publishRoute({ provider: "deepinfra", pipeline: ["plugin:web-search", "guardrail:content-filter"] });
  assert.equal(calls, 2);
  off();
});

test("clearRoute empties the snapshot and notifies once", () => {
  clearRoute();
  publishRoute({ provider: "together" });
  let calls = 0;
  let seen: unknown = "unset";
  const off = onRouteChange((route) => {
    calls++;
    seen = route;
  });
  clearRoute();
  assert.equal(calls, 1);
  assert.equal(seen, undefined);
  assert.equal(getRoute(), undefined);
  // Clearing an already-empty route is silent.
  clearRoute();
  assert.equal(calls, 1);
  off();
});

test("unsubscribe stops notifications and listener errors are contained", () => {
  clearRoute();
  let good = 0;
  const offBad = onRouteChange(() => {
    throw new Error("boom");
  });
  const offGood = onRouteChange(() => good++);
  assert.doesNotThrow(() => publishRoute({ provider: "x" }));
  assert.equal(good, 1);
  offBad();
  offGood();
  publishRoute({ provider: "y" });
  assert.equal(good, 1);
  clearRoute();
});

test("emptyRoute is a zero value suitable for spread-merge", () => {
  assert.deepEqual(emptyRoute(), {
    requested: "",
    strategy: "",
    provider: null,
    attempt: 0,
    byok: false,
    region: null,
    pipeline: [],
    generationId: null,
    cache: null,
    cacheAge: null,
    updatedAt: 0,
  });
});
