// plan.ts — pure request-shaping for the openrouter extension.
//
// Everything here is deterministic and side-effect free so it can be tested
// without pi: given a config, a model and a thinking level, produce the body
// fields, headers, and telemetry parsing that turn an OpenRouter request into
// one that uses routing, plugins, fallbacks, tiers, attribution and caching.
import type { OpenRouterConfig } from "./config.ts";

/** OpenRouter's documented sticky-routing key limit. */
export const MAX_SESSION_ID_CHARS = 256;

/** Trim/clamp a sticky session id; blank ids are omitted rather than sent. */
export function normalizeSessionId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  return trimmed.length <= MAX_SESSION_ID_CHARS ? trimmed : trimmed.slice(0, MAX_SESSION_ID_CHARS);
}

/** APIs that accept the `provider` routing object. */
export const PROVIDER_APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages"]);
/** APIs that accept the `plugins` array. */
export const PLUGIN_APIS = new Set(["openai-completions", "openai-responses"]);
/** APIs that accept a body-level `session_id` (others use the header). */
export const BODY_SESSION_APIS = new Set(["openai-completions", "openai-responses"]);
/** APIs where a top-level cache_control auto-breakpoint is supported. */
export const CACHE_CONTROL_APIS = new Set(["anthropic-messages", "openai-completions", "openai-responses"]);
/** APIs that accept the `models` fallback array. */
export const FALLBACK_APIS = PROVIDER_APIS;

/** pi reports the api on the model; OpenRouter defaults to chat completions. */
export function normalizeApi(api: string | undefined): string {
  return api && api.length > 0 ? api : "openai-completions";
}

/** Glob match with `*` (any run) and `?` (one char), case-insensitive. */
export function globMatch(pattern: string, value: string): boolean {
  let rx = "";
  for (const ch of pattern) {
    if (ch === "*") rx += ".*";
    else if (ch === "?") rx += ".";
    else rx += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  try {
    return new RegExp(`^${rx}$`, "i").test(value);
  } catch {
    return false;
  }
}

/** A pattern matches the bare model id or the `provider/model` form. */
export function modelMatches(pattern: string, modelId: string, provider: string): boolean {
  return globMatch(pattern, modelId) || globMatch(pattern, `${provider}/${modelId}`);
}

export interface ModelRef {
  id: string;
  provider: string;
  api?: string | undefined;
}

/**
 * The `provider` object for a request: the configured base object (when the
 * model matches one of `routing.models`), overlaid with the thinking-level
 * object. Returns undefined when nothing applies.
 */
export function buildProvider(
  config: OpenRouterConfig,
  model: ModelRef,
  thinkingLevel: string | null,
): Record<string, unknown> | undefined {
  const { routing } = config;
  const scoped = routing.models.some((pattern) => modelMatches(pattern, model.id, model.provider));
  if (!scoped) return undefined;
  const overlay = thinkingLevel ? routing.byThinkingLevel[thinkingLevel] ?? {} : {};
  const merged: Record<string, unknown> = { ...routing.provider, ...overlay };
  if (routing.fallbacks.enabled && routing.fallbacks.sortPartitionNone) {
    const current = merged["sort"];
    const by =
      typeof current === "string"
        ? current
        : current && typeof current === "object" && typeof (current as Record<string, unknown>)["by"] === "string"
          ? ((current as Record<string, unknown>)["by"] as string)
          : "price";
    merged["sort"] = { by, partition: "none" };
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * The `plugins` array for an API, or undefined when nothing is enabled.
 * Context compression also arms itself once `contextPercent` reaches
 * `contextCompressionAtPercent`, so a request that would otherwise overflow the
 * model's window is middle-out compressed instead of failing.
 */
export function buildPlugins(
  config: OpenRouterConfig,
  api: string,
  contextPercent: number | null = null,
): Record<string, unknown>[] | undefined {
  if (!PLUGIN_APIS.has(normalizeApi(api))) return undefined;
  const plugins: Record<string, unknown>[] = [];
  if (config.plugins.webSearch) plugins.push({ id: "web" });
  if (config.plugins.responseHealing) plugins.push({ id: "response-healing" });
  const threshold = config.plugins.contextCompressionAtPercent;
  const armed =
    config.plugins.contextCompression ||
    (threshold !== null && contextPercent !== null && contextPercent >= threshold);
  if (armed) plugins.push({ id: "context-compression" });
  for (const extra of config.plugins.extra) {
    if (typeof extra["id"] === "string" && extra["id"].length > 0) plugins.push({ ...extra });
  }
  return plugins.length > 0 ? plugins : undefined;
}

/**
 * The `models` fallback list: primary first, then configured fallbacks, deduped
 * and with the primary removed from the tail so OpenRouter never retries the
 * model that already failed.
 */
export function buildFallbackModels(config: OpenRouterConfig, modelId: string): string[] | undefined {
  const { fallbacks } = config.routing;
  if (!fallbacks.enabled || fallbacks.models.length === 0) return undefined;
  const list = [modelId, ...fallbacks.models.filter((id) => id !== modelId)];
  const deduped = [...new Set(list)];
  return deduped.length > 1 ? deduped : undefined;
}

export interface BodyPatchInput {
  config: OpenRouterConfig;
  model: ModelRef;
  thinkingLevel: string | null;
  sessionId: string | null;
  /** Current context usage percent (0-100), when pi can report it. */
  contextPercent?: number | null;
}

/** Body fields to merge into the provider payload. Empty object = no change. */
export function buildBodyPatch(input: BodyPatchInput): Record<string, unknown> {
  const { config, model, thinkingLevel, sessionId } = input;
  const api = normalizeApi(model.api);
  const patch: Record<string, unknown> = {};

  if (PROVIDER_APIS.has(api)) {
    const provider = buildProvider(config, model, thinkingLevel);
    if (provider) patch["provider"] = provider;
    const models = buildFallbackModels(config, model.id);
    if (models && FALLBACK_APIS.has(api)) patch["models"] = models;
  }
  const plugins = buildPlugins(config, api, input.contextPercent ?? null);
  if (plugins) patch["plugins"] = plugins;

  if (config.routing.serviceTier && PROVIDER_APIS.has(api)) {
    patch["service_tier"] = config.routing.serviceTier;
  }
  const stickyId = normalizeSessionId(sessionId);
  if (config.sessionId && stickyId && BODY_SESSION_APIS.has(api)) {
    patch["session_id"] = stickyId;
  } else if (!config.sessionId && config.promptCaching.promptCacheKey && stickyId && BODY_SESSION_APIS.has(api)) {
    patch["prompt_cache_key"] = stickyId;
  }
  const cachePatch = buildPromptCachePatch(config, model, api);
  if (cachePatch) Object.assign(patch, cachePatch);
  return patch;
}

/** OpenRouter request headers derived from the config. */
export function buildHeaders(config: OpenRouterConfig, sessionId: string | null): Record<string, string> {
  const headers: Record<string, string> = {};
  const { app } = config;
  if (app.enabled && app.referer.length > 0) {
    headers["HTTP-Referer"] = app.referer;
    if (app.name.length > 0) headers["X-OpenRouter-Title"] = app.name;
    if (app.categories.length > 0) {
      headers["X-OpenRouter-Categories"] = app.categories.slice(0, 2).join(",");
    }
    headers["X-OpenRouter-App-Visibility"] = app.visibility;
  }
  if (config.routerMetadata) headers["X-OpenRouter-Metadata"] = "enabled";
  if (config.responseCache.enabled) {
    headers["X-OpenRouter-Cache"] = "true";
    headers["X-OpenRouter-Cache-TTL"] = String(config.responseCache.ttlSeconds);
  }
  const stickyId = normalizeSessionId(sessionId);
  if (config.sessionId && stickyId) headers["x-session-id"] = stickyId;
  return headers;
}

export type PromptCacheProvider = "anthropic" | "openai" | "implicit";

/** Classify a model by its OpenRouter slug; unknown routes use implicit caching. */
export function detectCacheProvider(model: ModelRef): PromptCacheProvider {
  const id = model.id.toLowerCase();
  if (id.startsWith("anthropic/") || id.includes("claude")) return "anthropic";
  if (id.startsWith("openai/") || id.includes("chatgpt")) return "openai";
  return "implicit";
}

/**
 * Build the provider-aware explicit-cache body fields. Anthropic uses the
 * documented top-level auto-breakpoint (one breakpoint, well under the
 * four-breakpoint ceiling); OpenAI explicit caching is opt-in because most
 * OpenAI routes cache automatically. Implicit providers get no fields.
 */
export function buildPromptCachePatch(
  config: OpenRouterConfig,
  model: ModelRef,
  api: string,
): Record<string, unknown> | undefined {
  const cache = config.promptCaching;
  if (!cache.enabled || cache.cacheWrites === "off") return undefined;
  if (!CACHE_CONTROL_APIS.has(normalizeApi(api))) return undefined;
  if (cache.ephemeralModels.some((pattern) => modelMatches(pattern, model.id, model.provider))) {
    return undefined;
  }
  const provider = detectCacheProvider(model);
  if (provider === "anthropic" && cache.anthropic) {
    return {
      cache_control: {
        type: "ephemeral",
        ...(cache.ttl === "1h" ? { ttl: "1h" } : {}),
      },
    };
  }
  if (provider === "openai" && cache.openaiExplicit) {
    // OpenAI's explicit mode translates the top-level breakpoint; its TTL is
    // provider-specific and is intentionally left to OpenRouter.
    return { cache_control: { type: "ephemeral" } };
  }
  return undefined;
}

/** Append OpenRouter server tools to a `tools` array without duplicating. */
export function appendServerTools(
  tools: unknown,
  serverTools: string[],
): Record<string, unknown>[] | undefined {
  if (serverTools.length === 0) return undefined;
  const list: unknown[] = Array.isArray(tools) ? [...(tools as unknown[])] : [];
  const present = new Set(
    list
      .map((tool) =>
        tool && typeof tool === "object" ? (tool as Record<string, unknown>)["type"] : undefined,
      )
      .filter((type): type is string => typeof type === "string"),
  );
  let added = false;
  for (const type of serverTools) {
    if (present.has(type)) continue;
    list.push({ type });
    added = true;
  }
  return added ? (list as Record<string, unknown>[]) : undefined;
}

export interface RouteInfo {
  requested: string;
  strategy: string;
  summary: string;
  attempt: number;
  isByok: boolean;
  region: string | null;
  provider: string | null;
  pipeline: string[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Selected endpoint's provider slug from `openrouter_metadata.endpoints`. */
function selectedProvider(metadata: Record<string, unknown>): string | null {
  const endpoints = asRecord(metadata["endpoints"]);
  const available = Array.isArray(endpoints["available"]) ? endpoints["available"] : [];
  for (const endpoint of available) {
    const record = asRecord(endpoint);
    if (record["selected"] === true) {
      const provider = record["provider"] ?? record["name"] ?? record["slug"];
      return typeof provider === "string" ? provider : null;
    }
  }
  return null;
}

/**
 * Parse `openrouter_metadata` from a response body or stream chunk. Returns
 * null when the field is absent (metadata is opt-in, and cache hits strip it).
 */
export function parseRouterMetadata(data: unknown): RouteInfo | null {
  const metadata = asRecord(asRecord(data)["openrouter_metadata"]);
  if (Object.keys(metadata).length === 0) return null;
  const pipeline = Array.isArray(metadata["pipeline"])
    ? metadata["pipeline"]
        .map((stage) => {
          const record = asRecord(stage);
          const type = typeof record["type"] === "string" ? record["type"] : "stage";
          const name = typeof record["name"] === "string" ? record["name"] : "";
          return name ? `${type}:${name}` : type;
        })
        .filter((label) => label.length > 0)
    : [];
  return {
    requested: typeof metadata["requested"] === "string" ? metadata["requested"] : "",
    strategy: typeof metadata["strategy"] === "string" ? metadata["strategy"] : "",
    summary: typeof metadata["summary"] === "string" ? metadata["summary"] : "",
    attempt: typeof metadata["attempt"] === "number" ? metadata["attempt"] : 0,
    isByok: metadata["is_byok"] === true,
    region: typeof metadata["region"] === "string" ? metadata["region"] : null,
    provider: selectedProvider(metadata),
    pipeline,
  };
}

/** One-line human summary of a route decision. */
export function describeRoute(info: RouteInfo): string {
  const bits: string[] = [];
  if (info.provider) bits.push(info.provider);
  if (info.strategy) bits.push(info.strategy);
  if (info.attempt > 1) bits.push(`attempt ${info.attempt}`);
  if (info.isByok) bits.push("byok");
  if (info.region) bits.push(info.region);
  const head = bits.length > 0 ? bits.join(" • ") : "route";
  const pipeline = info.pipeline.length > 0 ? ` [${info.pipeline.join(", ")}]` : "";
  return `${head}${pipeline}`;
}
