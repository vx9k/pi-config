import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig, type OpenRouterConfig } from "../config.ts";
import {
  appendServerTools,
  buildBodyPatch,
  buildFallbackModels,
  buildHeaders,
  buildPlugins,
  buildProvider,
  describeRoute,
  globMatch,
  modelMatches,
  parseRouterMetadata,
  type ModelRef,
} from "../plan.ts";

const CHAT: ModelRef = { id: "deepseek/deepseek-flash-latest", provider: "openrouter", api: "openai-completions" };
const MESSAGES: ModelRef = { id: "anthropic/claude-sonnet-5", provider: "openrouter", api: "anthropic-messages" };

function config(patch: Record<string, unknown> = {}): OpenRouterConfig {
  return parseConfig({ app: { enabled: false }, routerMetadata: false, ...patch });
}

test("globMatch supports * and ? without regex injection", () => {
  assert.equal(globMatch("*", "anything/at-all"), true);
  assert.equal(globMatch("deepseek/*", "deepseek/deepseek-flash-latest"), true);
  assert.equal(globMatch("deepseek/*", "moonshot/kimi-k2"), false);
  assert.equal(globMatch("a?c", "abc"), true);
  assert.equal(globMatch("a?c", "abbc"), false);
  assert.equal(globMatch("a.b", "axb"), false);
  assert.equal(globMatch("[", "["), true);
});

test("modelMatches accepts bare ids and provider-prefixed patterns", () => {
  assert.equal(modelMatches("deepseek/*", CHAT.id, "openrouter"), true);
  assert.equal(modelMatches("openrouter/deepseek/*", CHAT.id, "openrouter"), true);
});

test("buildProvider scopes by model pattern and overlays the thinking level", () => {
  const cfg = config({
    routing: {
      provider: { sort: "price", data_collection: "deny" },
      models: ["deepseek/*"],
      byThinkingLevel: { high: { sort: "throughput" }, low: { ignore: ["novita"] } },
    },
  });
  assert.deepEqual(buildProvider(cfg, CHAT, "high"), {
    sort: "throughput",
    data_collection: "deny",
  });
  assert.deepEqual(buildProvider(cfg, CHAT, "low"), { sort: "price", data_collection: "deny", ignore: ["novita"] });
  // A model outside `routing.models` is untouched.
  assert.equal(buildProvider(cfg, { ...CHAT, id: "moonshot/kimi-k2" }, "high"), undefined);
  // Nothing configured at all.
  assert.equal(buildProvider(config(), CHAT, "high"), undefined);
});

test("buildProvider turns a sort into a global partition for fallbacks", () => {
  const cfg = config({
    routing: {
      provider: { sort: "throughput" },
      models: ["*"],
      fallbacks: { enabled: true, models: ["a/b"], sortPartitionNone: true },
    },
  });
  assert.deepEqual(buildProvider(cfg, CHAT, null), { sort: { by: "throughput", partition: "none" } });
});

test("buildPlugins is gated by API and passes extra entries through", () => {
  const cfg = config({
    plugins: {
      responseHealing: true,
      contextCompression: true,
      webSearch: true,
      extra: [{ id: "alignment", rules: [], mode: "audit" }, { name: "no-id" }],
    },
  });
  assert.deepEqual(buildPlugins(cfg, "openai-completions"), [
    { id: "web" },
    { id: "response-healing" },
    { id: "context-compression" },
    { id: "alignment", rules: [], mode: "audit" },
  ]);
  // anthropic-messages does not take the plugins array here.
  assert.equal(buildPlugins(cfg, "anthropic-messages"), undefined);
  assert.equal(buildPlugins(config(), "openai-completions"), undefined);
});

test("context compression arms itself only above the threshold", () => {
  const cfg = config({ plugins: { contextCompressionAtPercent: 85 } });
  assert.equal(buildPlugins(cfg, "openai-completions", 60), undefined);
  assert.equal(buildPlugins(cfg, "openai-completions", 84.9), undefined);
  assert.deepEqual(buildPlugins(cfg, "openai-completions", 85), [{ id: "context-compression" }]);
  assert.deepEqual(buildPlugins(cfg, "openai-completions", 99), [{ id: "context-compression" }]);
  // Unknown usage never arms it by accident.
  assert.equal(buildPlugins(cfg, "openai-completions", null), undefined);
  // Always-on is independent of the threshold.
  const always = config({ plugins: { contextCompression: true, contextCompressionAtPercent: 85 } });
  assert.deepEqual(buildPlugins(always, "openai-completions", 10), [{ id: "context-compression" }]);
  // Null threshold means no safety net.
  const off = config({ plugins: { contextCompressionAtPercent: null } });
  assert.equal(buildPlugins(off, "openai-completions", 99), undefined);
});

test("buildBodyPatch forwards the context percent", () => {
  const cfg = config({ plugins: { contextCompressionAtPercent: 80 } });
  assert.deepEqual(
    buildBodyPatch({ config: cfg, model: CHAT, thinkingLevel: null, sessionId: null, contextPercent: 91 }),
    { plugins: [{ id: "context-compression" }] },
  );
  assert.deepEqual(
    buildBodyPatch({ config: cfg, model: CHAT, thinkingLevel: null, sessionId: null, contextPercent: 40 }),
    {},
  );
});

test("buildFallbackModels keeps the primary first, dedupes, drops trailing primary", () => {
  const off = config();
  assert.equal(buildFallbackModels(off, CHAT.id), undefined);

  const cfg = config({
    routing: { fallbacks: { enabled: true, models: [`moonshot/kimi-k2`, CHAT.id, "z-ai/glm-5"] } },
  });
  assert.deepEqual(buildFallbackModels(cfg, CHAT.id), [CHAT.id, "moonshot/kimi-k2", "z-ai/glm-5"]);

  // A single entry (the primary) is not a fallback list.
  const alone = config({ routing: { fallbacks: { enabled: true, models: [CHAT.id] } } });
  assert.equal(buildFallbackModels(alone, CHAT.id), undefined);
});

test("buildBodyPatch assembles the chat-completions body", () => {
  const cfg = config({
    routing: {
      provider: { zdr: true, require_parameters: true },
      models: ["*"],
      serviceTier: "flex",
      fallbacks: { enabled: true, models: ["moonshot/kimi-k2"] },
    },
    plugins: { contextCompression: true },
    sessionId: true,
  });
  assert.deepEqual(
    buildBodyPatch({ config: cfg, model: CHAT, thinkingLevel: null, sessionId: "sess-1" }),
    {
      provider: { zdr: true, require_parameters: true },
      models: [CHAT.id, "moonshot/kimi-k2"],
      plugins: [{ id: "context-compression" }],
      service_tier: "flex",
      session_id: "sess-1",
    },
  );
});

test("buildBodyPatch omits plugins and body session_id for the Messages API", () => {
  const cfg = config({
    routing: { provider: { sort: "latency" }, models: ["*"], serviceTier: "priority" },
    plugins: { responseHealing: true },
  });
  assert.deepEqual(buildBodyPatch({ config: cfg, model: MESSAGES, thinkingLevel: null, sessionId: "s" }), {
    provider: { sort: "latency" },
    service_tier: "priority",
    cache_control: { type: "ephemeral" },
  });
});

test("buildBodyPatch is empty when nothing applies", () => {
  const bare = config({ sessionId: false });
  assert.deepEqual(buildBodyPatch({ config: bare, model: CHAT, thinkingLevel: null, sessionId: "s" }), {});
  // No session id available: nothing to pin.
  assert.deepEqual(buildBodyPatch({ config: config(), model: CHAT, thinkingLevel: null, sessionId: null }), {});
});

test("buildHeaders covers attribution, metadata, cache and session", () => {
  const cfg = parseConfig({
    app: {
      enabled: true,
      name: "pi",
      referer: "https://github.com/vx9k/pi-config",
      categories: ["cli-agent", "ide-extension"],
      visibility: "hidden",
    },
    routerMetadata: true,
    responseCache: { enabled: true, ttlSeconds: 60 },
    sessionId: true,
  });
  assert.deepEqual(buildHeaders(cfg, "sess-9"), {
    "HTTP-Referer": "https://github.com/vx9k/pi-config",
    "X-OpenRouter-Title": "pi",
    "X-OpenRouter-Categories": "cli-agent,ide-extension",
    "X-OpenRouter-App-Visibility": "hidden",
    "X-OpenRouter-Metadata": "enabled",
    "X-OpenRouter-Cache": "true",
    "X-OpenRouter-Cache-TTL": "60",
    "x-session-id": "sess-9",
  });
  // Attribution needs a referer; without one only the other headers remain.
  const noReferer = parseConfig({ app: { enabled: true, referer: "" }, routerMetadata: true });
  assert.deepEqual(buildHeaders(noReferer, null), { "X-OpenRouter-Metadata": "enabled" });
});

test("session ids clamp to 256 characters and blank ids are omitted", () => {
  const long = "s".repeat(300);
  const body = buildBodyPatch({ config: config(), model: CHAT, thinkingLevel: null, sessionId: long });
  assert.equal(typeof body["session_id"], "string");
  assert.equal(String(body["session_id"]).length, 256);
  const headers = buildHeaders(config(), long);
  assert.equal(headers["x-session-id"]?.length, 256);
  assert.deepEqual(buildBodyPatch({ config: config(), model: CHAT, thinkingLevel: null, sessionId: "   " }), {});
  assert.equal(buildHeaders(config(), "   ")["x-session-id"], undefined);
});

test("appendServerTools appends once and never duplicates", () => {
  const tools = [{ type: "function", function: { name: "read" } }];
  assert.deepEqual(appendServerTools(tools, ["openrouter:web_search"]), [
    { type: "function", function: { name: "read" } },
    { type: "openrouter:web_search" },
  ]);
  const already = [{ type: "openrouter:web_search" }];
  assert.equal(appendServerTools(already, ["openrouter:web_search"]), undefined);
  assert.equal(appendServerTools(undefined, []), undefined);
  assert.deepEqual(appendServerTools(undefined, ["openrouter:datetime"]), [{ type: "openrouter:datetime" }]);
});

test("parseRouterMetadata reads the router snapshot and tolerates absence", () => {
  const route = parseRouterMetadata({
    openrouter_metadata: {
      requested: "~deepseek/deepseek-flash-latest",
      strategy: "fallback",
      summary: "3 candidates, selected together/standard",
      attempt: 2,
      is_byok: true,
      region: "eu",
      endpoints: {
        available: [
          { provider: "deepinfra", selected: false },
          { provider: "together", selected: true },
        ],
      },
      pipeline: [
        { type: "plugin", name: "web-search", data: { results: 5 } },
        { type: "context_compression", name: "context-compression" },
        { type: "guardrail" },
      ],
    },
  });
  assert.deepEqual(route, {
    requested: "~deepseek/deepseek-flash-latest",
    strategy: "fallback",
    summary: "3 candidates, selected together/standard",
    attempt: 2,
    isByok: true,
    region: "eu",
    provider: "together",
    pipeline: ["plugin:web-search", "context_compression:context-compression", "guardrail"],
  });
  assert.equal(parseRouterMetadata({ choices: [] }), null);
  assert.equal(parseRouterMetadata(null), null);
});

test("describeRoute summarizes a route decision", () => {
  assert.equal(
    describeRoute({
      requested: "x",
      strategy: "auto",
      summary: "",
      attempt: 2,
      isByok: false,
      region: "us",
      provider: "fireworks",
      pipeline: ["plugin:web-search"],
    }),
    "fireworks • auto • attempt 2 • us [plugin:web-search]",
  );
  assert.equal(
    describeRoute({
      requested: "x",
      strategy: "",
      summary: "",
      attempt: 1,
      isByok: false,
      region: null,
      provider: null,
      pipeline: [],
    }),
    "route",
  );
});

test("prompt caching attaches provider-aware breakpoints and honors TTL/skip switches", () => {
  const claude = buildBodyPatch({ config: config(), model: MESSAGES, thinkingLevel: null, sessionId: "s" });
  assert.deepEqual(claude["cache_control"], { type: "ephemeral" });

  const longTtl = buildBodyPatch({
    config: config({ promptCaching: { ttl: "1h" } }),
    model: MESSAGES,
    thinkingLevel: null,
    sessionId: "s",
  });
  assert.deepEqual(longTtl["cache_control"], { type: "ephemeral", ttl: "1h" });

  const disabled = buildBodyPatch({
    config: config({ promptCaching: { enabled: false } }),
    model: MESSAGES,
    thinkingLevel: null,
    sessionId: "s",
  });
  assert.equal(disabled["cache_control"], undefined);

  const noWrites = buildBodyPatch({
    config: config({ promptCaching: { cacheWrites: "off" } }),
    model: MESSAGES,
    thinkingLevel: null,
    sessionId: "s",
  });
  assert.equal(noWrites["cache_control"], undefined);

  const ephemeral = buildBodyPatch({
    config: config({ promptCaching: { ephemeralModels: ["anthropic/*"] } }),
    model: MESSAGES,
    thinkingLevel: null,
    sessionId: "s",
  });
  assert.equal(ephemeral["cache_control"], undefined);

  const implicit = buildBodyPatch({ config: config(), model: CHAT, thinkingLevel: null, sessionId: "s" });
  assert.equal(implicit["cache_control"], undefined);
});

test("OpenAI explicit caching is opt-in and prompt_cache_key is a fallback", () => {
  const openai: ModelRef = {
    id: "openai/gpt-5.2",
    provider: "openrouter",
    api: "openai-responses",
  };
  const automatic = buildBodyPatch({ config: config(), model: openai, thinkingLevel: null, sessionId: "s" });
  assert.equal(automatic["cache_control"], undefined);

  const explicit = buildBodyPatch({
    config: config({ promptCaching: { openaiExplicit: true } }),
    model: openai,
    thinkingLevel: null,
    sessionId: "s",
  });
  assert.deepEqual(explicit["cache_control"], { type: "ephemeral" });

  const fallback = buildBodyPatch({
    config: config({ sessionId: false, promptCaching: { promptCacheKey: true } }),
    model: CHAT,
    thinkingLevel: null,
    sessionId: "stable-key",
  });
  assert.equal(fallback["prompt_cache_key"], "stable-key");
  assert.equal(fallback["session_id"], undefined);
  assert.equal(
    buildBodyPatch({
      config: config({ sessionId: false, promptCaching: { promptCacheKey: true } }),
      model: CHAT,
      thinkingLevel: null,
      sessionId: "   ",
    })["prompt_cache_key"],
    undefined,
  );
});
