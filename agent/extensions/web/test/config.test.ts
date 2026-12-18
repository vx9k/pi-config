import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CONFIG, parseConfig, validModelSlug } from "../config.ts";

test("missing or malformed config means defaults", () => {
  assert.deepEqual(parseConfig(undefined), DEFAULT_CONFIG);
  assert.deepEqual(parseConfig({}), DEFAULT_CONFIG);
  assert.deepEqual(parseConfig("nonsense"), DEFAULT_CONFIG);
  assert.deepEqual(parseConfig(null), DEFAULT_CONFIG);
});

test("partial config merges over defaults", () => {
  const config = parseConfig({
    model: "openai/gpt-5.2",
    search: { engine: "exa", maxResults: 3, datetime: false },
    fetch: { engine: "openrouter", maxChars: 5000 },
    request: { maxCostUsd: 0.25 },
  });
  assert.equal(config.model, "openai/gpt-5.2");
  assert.equal(config.search.engine, "exa");
  assert.equal(config.search.maxResults, 3);
  assert.equal(config.search.datetime, false);
  assert.equal(config.fetch.engine, "openrouter");
  assert.equal(config.fetch.maxChars, 5000);
  assert.equal(config.request.maxCostUsd, 0.25);
  assert.equal(config.request.maxToolCalls, DEFAULT_CONFIG.request.maxToolCalls);
  assert.deepEqual(config.search.allowedDomains, []);
});

test("invalid engines fall back and unknown fields are ignored", () => {
  const config = parseConfig({
    enabled: "yes",
    search: { engine: "searxng", mode: "warp-speed" },
    fetch: { engine: "chromium" },
    mystery: true,
  });
  assert.equal(config.enabled, DEFAULT_CONFIG.enabled);
  assert.equal(config.search.engine, "auto");
  assert.equal(config.search.mode, "warp-speed");
  assert.equal(config.fetch.engine, "openrouter");
  assert.equal((config as unknown as Record<string, unknown>)["mystery"], undefined);
});

test("numeric fields are clamped into their API ranges", () => {
  const config = parseConfig({
    search: {
      maxResults: 99,
      maxUses: 0,
      maxTotalResults: -4,
      maxCharacters: 400_000,
      snippetChars: 0,
    },
    fetch: { maxUses: 12, maxChars: 50, maxContentTokens: 0 },
    request: { timeoutMs: 5, maxToolCalls: 99, maxCostUsd: -1 },
  });
  assert.equal(config.search.maxResults, 25);
  assert.equal(config.search.maxUses, 1);
  assert.equal(config.search.maxTotalResults, 1);
  assert.equal(config.search.maxCharacters, 100_000);
  assert.equal(config.search.snippetChars, 1);
  assert.equal(config.fetch.maxUses, 10);
  assert.equal(config.fetch.maxChars, 1000);
  assert.equal(config.fetch.maxContentTokens, 1);
  assert.equal(config.request.timeoutMs, 1000);
  assert.equal(config.request.maxToolCalls, 30);
  assert.equal(config.request.maxCostUsd, null);
});

test("search context size accepts null and rejects unknown sizes", () => {
  assert.equal(parseConfig({ search: { searchContextSize: null } }).search.searchContextSize, null);
  assert.equal(parseConfig({ search: { searchContextSize: "huge" } }).search.searchContextSize, "medium");
});

test("domain lists keep strings and drop everything else", () => {
  const config = parseConfig({
    search: { allowedDomains: ["Example.com", 7, "", "docs.example.com"] },
    fetch: { blockedDomains: "nope", allowedDomains: null },
  });
  assert.deepEqual(config.search.allowedDomains, ["Example.com", "docs.example.com"]);
  assert.deepEqual(config.search.excludedDomains, []);
  assert.deepEqual(config.fetch.blockedDomains, []);
  assert.deepEqual(config.fetch.allowedDomains, []);
});

test("empty location and x-search records become null", () => {
  const config = parseConfig({
    search: { userLocation: {}, xSearch: { allowed_x_handles: ["OpenRouterAI"] } },
  });
  assert.equal(config.search.userLocation, null);
  assert.deepEqual(config.search.xSearch, { allowed_x_handles: ["OpenRouterAI"] });
});

test("model slugs are validated", () => {
  assert.equal(validModelSlug("openai/gpt-5.2"), "openai/gpt-5.2");
  assert.equal(validModelSlug("~x-ai/grok-latest"), "~x-ai/grok-latest");
  assert.equal(validModelSlug(" bad model"), null);
  assert.equal(validModelSlug(""), null);
  assert.equal(validModelSlug(42), null);
  assert.equal(parseConfig({ model: "../etc/passwd" }).model, null);
});

test("timezone names are validated and answer caps are clamped", () => {
  assert.equal(parseConfig({ search: { timezone: "Mars/Olympus" } }).search.timezone, null);
  assert.equal(parseConfig({ search: { timezone: "Europe/Berlin" } }).search.timezone, "Europe/Berlin");
  assert.equal(parseConfig({ search: { maxAnswerChars: 10 } }).search.maxAnswerChars, 1000);
  assert.equal(parseConfig({ search: { maxAnswerChars: 999_999 } }).search.maxAnswerChars, 100_000);
});

test("fetch defaults to the free OpenRouter fetcher", () => {
  assert.equal(DEFAULT_CONFIG.fetch.engine, "openrouter");
  assert.equal(parseConfig({}).fetch.engine, "openrouter");
});
