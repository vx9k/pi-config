import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CONFIG, parseConfig } from "../config.ts";

test("parseConfig returns defaults for missing input", () => {
  assert.deepEqual(parseConfig(undefined), DEFAULT_CONFIG);
  assert.deepEqual(parseConfig({}), DEFAULT_CONFIG);
  assert.deepEqual(parseConfig("nonsense"), DEFAULT_CONFIG);
});

test("parseConfig merges partial valid values", () => {
  const cfg = parseConfig({
    routing: { provider: { sort: "price" }, serviceTier: "flex" },
    plugins: { responseHealing: true },
    routerMetadata: false,
  });
  assert.equal(cfg.routing.provider["sort"], "price");
  assert.equal(cfg.routing.serviceTier, "flex");
  assert.equal(cfg.plugins.responseHealing, true);
  assert.equal(cfg.routerMetadata, false);
  // Untouched fields keep their defaults.
  assert.deepEqual(cfg.routing.fallbacks, DEFAULT_CONFIG.routing.fallbacks);
  assert.equal(cfg.sessionId, DEFAULT_CONFIG.sessionId);
});

test("parseConfig drops malformed nested values and bad plugin entries", () => {
  const cfg = parseConfig({
    routing: { provider: "nope", models: ["deepseek/*", 7], byThinkingLevel: { high: { sort: "latency" }, low: null } },
    plugins: { extra: [{ id: "armor" }, "armor", { name: "no-id" }] },
    serverTools: ["openrouter:web_search", 42],
  });
  assert.deepEqual(cfg.routing.provider, {});
  assert.deepEqual(cfg.routing.models, ["deepseek/*"]);
  assert.deepEqual(cfg.routing.byThinkingLevel, { high: { sort: "latency" } });
  assert.deepEqual(cfg.plugins.extra, [{ id: "armor" }, { name: "no-id" }]);
  assert.deepEqual(cfg.serverTools, ["openrouter:web_search"]);
});

test("app categories are capped at two and visibility is normalized", () => {
  const cfg = parseConfig({
    app: { categories: ["cli-agent", "ide-extension", "cloud-agent"], visibility: "loud" },
  });
  assert.deepEqual(cfg.app.categories, ["cli-agent", "ide-extension"]);
  assert.equal(cfg.app.visibility, "hidden");
  assert.equal(parseConfig({ app: { visibility: "public" } }).app.visibility, "public");
});

test("response cache TTL is clamped to the OpenRouter range", () => {
  assert.equal(parseConfig({ responseCache: { ttlSeconds: 0 } }).responseCache.ttlSeconds, 1);
  assert.equal(parseConfig({ responseCache: { ttlSeconds: 99_999 } }).responseCache.ttlSeconds, 86400);
  assert.equal(parseConfig({ responseCache: { ttlSeconds: Number.NaN } }).responseCache.ttlSeconds, 300);
});

test("trusted plugin ids survive, and unknown keys are ignored", () => {
  const cfg = parseConfig({ plugins: { webSearch: true, unknown: true }, mystery: 1 });
  assert.equal(cfg.plugins.webSearch, true);
  assert.equal((cfg as unknown as Record<string, unknown>)["mystery"], undefined);
});

test("context compression threshold validates its range", () => {
  assert.equal(parseConfig({}).plugins.contextCompressionAtPercent, 85);
  assert.equal(parseConfig({ plugins: { contextCompressionAtPercent: 70 } }).plugins.contextCompressionAtPercent, 70);
  assert.equal(
    parseConfig({ plugins: { contextCompressionAtPercent: null } }).plugins.contextCompressionAtPercent,
    null,
  );
  // Out-of-range or non-numeric values fall back to the default net.
  assert.equal(parseConfig({ plugins: { contextCompressionAtPercent: 0 } }).plugins.contextCompressionAtPercent, 85);
  assert.equal(parseConfig({ plugins: { contextCompressionAtPercent: 101 } }).plugins.contextCompressionAtPercent, 85);
  assert.equal(
    parseConfig({ plugins: { contextCompressionAtPercent: "high" } }).plugins.contextCompressionAtPercent,
    85,
  );
});

test("prompt caching validates TTL, skip lists and defaults", () => {
  const defaults = parseConfig(undefined).promptCaching;
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.ttl, "5m");
  assert.equal(defaults.anthropic, true);
  assert.equal(defaults.openaiExplicit, false);
  assert.equal(defaults.cacheWrites, "auto");
  assert.deepEqual(defaults.ephemeralModels, []);
  assert.equal(defaults.promptCacheKey, false);

  const cfg = parseConfig({
    promptCaching: {
      enabled: false,
      ttl: "1h",
      anthropic: false,
      openaiExplicit: true,
      cacheWrites: "off",
      ephemeralModels: ["openai/gpt-5-mini", 7],
      promptCacheKey: true,
    },
  }).promptCaching;
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.ttl, "1h");
  assert.equal(cfg.anthropic, false);
  assert.equal(cfg.openaiExplicit, true);
  assert.equal(cfg.cacheWrites, "off");
  assert.deepEqual(cfg.ephemeralModels, ["openai/gpt-5-mini"]);
  assert.equal(cfg.promptCacheKey, true);

  assert.equal(parseConfig({ promptCaching: { ttl: "2h", cacheWrites: "maybe" } }).promptCaching.ttl, "5m");
  assert.equal(parseConfig({ promptCaching: { cacheWrites: "maybe" } }).promptCaching.cacheWrites, "auto");
});
