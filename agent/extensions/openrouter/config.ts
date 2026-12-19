// config.ts — small, dependency-free config loader for the openrouter
// extension. Config lives at <agentDir>/openrouter.json (optional).
//
// Everything here describes request shaping that pi cannot express in
// models.json: per-request provider routing, plugins, model fallbacks, service
// tiers, app attribution, response caching, and router metadata.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface AppAttributionConfig {
  /** Send HTTP-Referer / X-OpenRouter-Title / categories. */
  enabled: boolean;
  /** App display name in OpenRouter analytics (X-OpenRouter-Title). */
  name: string;
  /** App URL (HTTP-Referer). Required for attribution to register. */
  referer: string;
  /** Marketplace categories, max 2 per request (X-OpenRouter-Categories). */
  categories: string[];
  /** `hidden` keeps a newly created app out of public rankings. */
  visibility: "public" | "hidden";
}

export interface FallbackConfig {
  /** Send `models: [primary, ...fallbacks]` so OpenRouter fails over. */
  enabled: boolean;
  /** Fallback model slugs in priority order. */
  models: string[];
  /** Sort endpoints across all fallback models instead of per model. */
  sortPartitionNone: boolean;
}

export interface RoutingConfig {
  /** `provider` request object merged into every matching request. */
  provider: Record<string, unknown>;
  /** Glob patterns the provider object applies to (`*`, `deepseek/*`). */
  models: string[];
  /** Extra `provider` fields per pi thinking level. */
  byThinkingLevel: Record<string, Record<string, unknown>>;
  /** Top-level `service_tier`: default | flex | priority | fast | ultrafast. */
  serviceTier: string | null;
  fallbacks: FallbackConfig;
}

export interface PluginsConfig {
  /** Repair malformed JSON for json_schema/json_object responses. */
  responseHealing: boolean;
  /** Let OpenRouter middle-out compress prompts that exceed the context. */
  contextCompression: boolean;
  /**
   * Arm context compression only once pi reports this context usage percent or
   * more (a safety net above pi's own pruning/compaction). Null disables it.
   */
  contextCompressionAtPercent: number | null;
  /** Deprecated web_search plugin; prefer `serverTools: ["openrouter:web_search"]`. */
  webSearch: boolean;
  /** Raw plugin objects passed through verbatim (alignment, armor, ...). */
  extra: Record<string, unknown>[];
}

export interface ResponseCacheConfig {
  /** Opt in to OpenRouter response caching for identical requests. */
  enabled: boolean;
  /** Cache TTL in seconds (1-86400, OpenRouter default 300). */
  ttlSeconds: number;
}

export interface PromptCachingConfig {
  /** Master switch for explicit prompt-cache shaping. */
  enabled: boolean;
  /** Anthropic-compatible cache TTL; 1h is opt-in for long sessions. */
  ttl: "5m" | "1h";
  /** Inject the documented top-level cache_control auto-breakpoint for Anthropic models. */
  anthropic: boolean;
  /** Opt into explicit top-level caching for OpenAI models (automatic caching is the default). */
  openaiExplicit: boolean;
  /** Suppress explicit cache writes (provider automatic caching is unaffected). */
  cacheWrites: "auto" | "off";
  /** Model globs treated as one-shot: never attach cache breakpoints. */
  ephemeralModels: string[];
  /** Send a stable prompt_cache_key when session_id is disabled. */
  promptCacheKey: boolean;
}

export interface OpenRouterConfig {
  enabled: boolean;
  app: AppAttributionConfig;
  routing: RoutingConfig;
  plugins: PluginsConfig;
  /** OpenRouter-executed tools added to `tools` (e.g. openrouter:web_search). */
  serverTools: string[];
  /** Outer server-tool step budget (`max_tool_calls`, 1-30). */
  maxToolCalls: number | null;
  /** Send/pin `session_id` so sticky routing and Logs sessions work. */
  sessionId: boolean;
  /** Opt in to `X-OpenRouter-Metadata: enabled` on every request. */
  routerMetadata: boolean;
  responseCache: ResponseCacheConfig;
  promptCaching: PromptCachingConfig;
}

export const DEFAULT_CONFIG: OpenRouterConfig = {
  enabled: true,
  app: {
    enabled: true,
    name: "pi",
    referer: "https://github.com/vx9k/pi-config",
    categories: ["cli-agent"],
    visibility: "hidden",
  },
  routing: {
    provider: {},
    models: ["*"],
    byThinkingLevel: {},
    serviceTier: null,
    fallbacks: { enabled: false, models: [], sortPartitionNone: false },
  },
  plugins: {
    responseHealing: false,
    contextCompression: false,
    contextCompressionAtPercent: 85,
    webSearch: false,
    extra: [],
  },
  serverTools: [],
  maxToolCalls: null,
  sessionId: true,
  routerMetadata: true,
  responseCache: { enabled: false, ttlSeconds: 300 },
  promptCaching: {
    enabled: true,
    ttl: "5m",
    anthropic: true,
    openaiExplicit: false,
    cacheWrites: "auto",
    ephemeralModels: [],
    promptCacheKey: false,
  },
};

export function configPath(agentDir: string): string {
  return join(agentDir, "openrouter.json");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function str(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function strArray(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : fallback;
}

function recordArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (v): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v),
      )
    : [];
}

/** Merge parsed JSON over defaults, validating every field. */
export function parseConfig(value: unknown): OpenRouterConfig {
  const raw = asRecord(value);
  const app = asRecord(raw["app"]);
  const routing = asRecord(raw["routing"]);
  const fallbacks = asRecord(routing["fallbacks"]);
  const plugins = asRecord(raw["plugins"]);
  const cache = asRecord(raw["responseCache"]);
  const promptCaching = asRecord(raw["promptCaching"]);

  const byLevel: Record<string, Record<string, unknown>> = {};
  for (const [level, provider] of Object.entries(asRecord(routing["byThinkingLevel"]))) {
    const record = asRecord(provider);
    if (Object.keys(record).length > 0) byLevel[level] = record;
  }

  const serviceTier = typeof routing["serviceTier"] === "string" ? routing["serviceTier"] : null;
  const maxToolCalls = typeof raw["maxToolCalls"] === "number" ? Math.trunc(raw["maxToolCalls"]) : null;
  const compressionAt = plugins["contextCompressionAtPercent"];
  const compressionThreshold =
    typeof compressionAt === "number" && Number.isFinite(compressionAt) && compressionAt >= 1 && compressionAt <= 100
      ? compressionAt
      : compressionAt === null
        ? null
        : DEFAULT_CONFIG.plugins.contextCompressionAtPercent;

  return {
    enabled: bool(raw["enabled"], DEFAULT_CONFIG.enabled),
    app: {
      enabled: bool(app["enabled"], DEFAULT_CONFIG.app.enabled),
      name: str(app["name"], DEFAULT_CONFIG.app.name),
      referer: str(app["referer"], DEFAULT_CONFIG.app.referer),
      categories: strArray(app["categories"], DEFAULT_CONFIG.app.categories).slice(0, 2),
      visibility: app["visibility"] === "public" ? "public" : "hidden",
    },
    routing: {
      provider: asRecord(routing["provider"]),
      models:
        routing["models"] === undefined
          ? DEFAULT_CONFIG.routing.models
          : strArray(routing["models"], DEFAULT_CONFIG.routing.models),
      byThinkingLevel: byLevel,
      serviceTier,
      fallbacks: {
        enabled: bool(fallbacks["enabled"], DEFAULT_CONFIG.routing.fallbacks.enabled),
        models: strArray(fallbacks["models"], DEFAULT_CONFIG.routing.fallbacks.models),
        sortPartitionNone: bool(
          fallbacks["sortPartitionNone"],
          DEFAULT_CONFIG.routing.fallbacks.sortPartitionNone,
        ),
      },
    },
    plugins: {
      responseHealing: bool(plugins["responseHealing"], DEFAULT_CONFIG.plugins.responseHealing),
      contextCompression: bool(plugins["contextCompression"], DEFAULT_CONFIG.plugins.contextCompression),
      contextCompressionAtPercent: compressionThreshold,
      webSearch: bool(plugins["webSearch"], DEFAULT_CONFIG.plugins.webSearch),
      extra: recordArray(plugins["extra"]),
    },
    serverTools: strArray(raw["serverTools"], DEFAULT_CONFIG.serverTools),
    maxToolCalls,
    sessionId: bool(raw["sessionId"], DEFAULT_CONFIG.sessionId),
    routerMetadata: bool(raw["routerMetadata"], DEFAULT_CONFIG.routerMetadata),
    responseCache: {
      enabled: bool(cache["enabled"], DEFAULT_CONFIG.responseCache.enabled),
      ttlSeconds: Math.min(86400, Math.max(1, num(cache["ttlSeconds"], DEFAULT_CONFIG.responseCache.ttlSeconds))),
    },
    promptCaching: {
      enabled: bool(promptCaching["enabled"], DEFAULT_CONFIG.promptCaching.enabled),
      ttl: promptCaching["ttl"] === "1h" ? "1h" : promptCaching["ttl"] === "5m" ? "5m" : DEFAULT_CONFIG.promptCaching.ttl,
      anthropic: bool(promptCaching["anthropic"], DEFAULT_CONFIG.promptCaching.anthropic),
      openaiExplicit: bool(promptCaching["openaiExplicit"], DEFAULT_CONFIG.promptCaching.openaiExplicit),
      cacheWrites: promptCaching["cacheWrites"] === "off" ? "off" : "auto",
      ephemeralModels:
        promptCaching["ephemeralModels"] === undefined
          ? DEFAULT_CONFIG.promptCaching.ephemeralModels
          : strArray(promptCaching["ephemeralModels"], DEFAULT_CONFIG.promptCaching.ephemeralModels),
      promptCacheKey: bool(promptCaching["promptCacheKey"], DEFAULT_CONFIG.promptCaching.promptCacheKey),
    },
  };
}

/** Read and parse the config file; a missing or malformed file means defaults. */
export function loadConfig(agentDir: string): OpenRouterConfig {
  try {
    const text = readFileSync(configPath(agentDir), "utf8");
    return parseConfig(JSON.parse(text));
  } catch {
    return parseConfig(undefined);
  }
}
