// config.ts — web extension config (pure Node).
//
// The extension only talks to OpenRouter's server-tool surface
// (`openrouter:web_search`, `openrouter:web_fetch`, `openrouter:datetime`).
// This file validates the optional <agentDir>/web.json file field by field and
// falls back to defaults for anything missing or malformed.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const SEARCH_ENGINES = ["auto", "native", "exa", "firecrawl", "parallel", "perplexity"] as const;
export type SearchEngine = (typeof SEARCH_ENGINES)[number];

export const FETCH_ENGINES = ["auto", "native", "exa", "openrouter", "firecrawl", "parallel"] as const;
export type FetchEngine = (typeof FETCH_ENGINES)[number];

export const CONTEXT_SIZES = ["low", "medium", "high"] as const;
export type ContextSize = (typeof CONTEXT_SIZES)[number];

export interface AppConfig {
  /** Send HTTP-Referer / X-OpenRouter-Title / X-OpenRouter-Categories. */
  enabled: boolean;
  /** App display name in OpenRouter analytics (X-OpenRouter-Title). */
  title: string;
  /** App URL (HTTP-Referer). Required for attribution to register. */
  referer: string;
  /** Marketplace categories (max 2 per request). */
  categories: string[];
}

export interface SearchConfig {
  engine: SearchEngine;
  /** Engine-specific mode (Exa: instant/fast/auto/deep-*; Parallel: turbo/fast/basic/advanced). */
  mode: string | null;
  /** Results per search call (1-25; 1-20 with Perplexity). */
  maxResults: number;
  /** Searches the model may run in one request. */
  maxUses: number;
  /** Cumulative result cap across all searches in one request. */
  maxTotalResults: number;
  /** Context retrieved per result (Exa/Parallel/Perplexity). Null lets the engine decide. */
  searchContextSize: ContextSize | null;
  /** Exact per-result character budget; overrides searchContextSize when set. */
  maxCharacters: number | null;
  /** Domains to include (Exa and most engines; '*' wildcards and paths allowed). */
  allowedDomains: string[];
  /** Domains to exclude (supported by most engines). */
  excludedDomains: string[];
  /** Add `openrouter:datetime` so the model knows the current date. */
  datetime: boolean;
  /** IANA timezone for openrouter:datetime; null uses the host timezone. */
  timezone: string | null;
  /** Approximate user location for native search engines. */
  userLocation: Record<string, unknown> | null;
  /** X/Twitter search opt-in for SpaceXSI native search. */
  xSearch: Record<string, unknown> | null;
  /** Characters of each citation snippet kept in the rendered result. */
  snippetChars: number;
  /** Characters of the grounded answer kept before it reaches the outer model. */
  maxAnswerChars: number;
}

export interface FetchConfig {
  engine: FetchEngine;
  /** Fetches the model may run in one request. */
  maxUses: number;
  /** Local truncation of the returned page content. */
  maxChars: number;
  /** OpenRouter-side truncation in approximate tokens; null leaves it to OpenRouter. */
  maxContentTokens: number | null;
  /** Domains the fetcher may read. Empty means any public host. */
  allowedDomains: string[];
  /** Domains the fetcher must never read. */
  blockedDomains: string[];
}

export interface RequestConfig {
  /** End-to-end timeout for one OpenRouter Responses call. */
  timeoutMs: number;
  /** Server-tool step budget per request (1-30). */
  maxToolCalls: number;
  /** Optional spend cap in USD for the server-tool loop. */
  maxCostUsd: number | null;
}

export interface WebConfig {
  enabled: boolean;
  /** OpenRouter model slug; null uses the active model when it is OpenRouter. */
  model: string | null;
  app: AppConfig;
  search: SearchConfig;
  fetch: FetchConfig;
  request: RequestConfig;
}

export const DEFAULT_CONFIG: WebConfig = {
  enabled: true,
  model: null,
  app: {
    enabled: true,
    title: "pi",
    referer: "https://github.com/vx9k/pi-config",
    categories: ["cli-agent"],
  },
  search: {
    engine: "auto",
    mode: null,
    maxResults: 8,
    maxUses: 2,
    maxTotalResults: 24,
    searchContextSize: null,
    maxCharacters: null,
    allowedDomains: [],
    excludedDomains: [],
    datetime: true,
    timezone: null,
    userLocation: null,
    xSearch: null,
    snippetChars: 800,
    maxAnswerChars: 12_000,
  },
  fetch: {
    engine: "openrouter",
    maxUses: 1,
    maxChars: 20_000,
    maxContentTokens: null,
    allowedDomains: [],
    blockedDomains: [],
  },
  request: {
    timeoutMs: 120_000,
    maxToolCalls: 8,
    maxCostUsd: null,
  },
};

export function configPath(agentDir: string): string {
  return join(agentDir, "web.json");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function recordOrNull(value: unknown): Record<string, unknown> | null {
  const rec = asRecord(value);
  return Object.keys(rec).length > 0 ? rec : null;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function str(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Accept only IANA timezones the host runtime understands. */
function validTimeZone(value: unknown): string | null {
  const zone = strOrNull(value);
  if (zone === null) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return null;
  }
}

function strArray(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : fallback;
}

function domainArray(value: unknown, fallback: string[]): string[] {
  return strArray(value, fallback).filter((domain) => domain.trim() !== "");
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function intOrNull(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function oneOf<T extends string>(values: readonly T[], value: unknown, fallback: T): T {
  return typeof value === "string" && (values as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** A model slug the Responses API accepts, or null. */
export function validModelSlug(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const slug = value.trim();
  return /^[A-Za-z0-9~][A-Za-z0-9._:~/-]{0,159}$/.test(slug) ? slug : null;
}

export function isSearchEngine(value: string): value is SearchEngine {
  return (SEARCH_ENGINES as readonly string[]).includes(value);
}

export function isFetchEngine(value: string): value is FetchEngine {
  return (FETCH_ENGINES as readonly string[]).includes(value);
}

export function isContextSize(value: string): value is ContextSize {
  return (CONTEXT_SIZES as readonly string[]).includes(value);
}

/** Merge parsed JSON over defaults, validating every field. */
export function parseConfig(value: unknown): WebConfig {
  const raw = asRecord(value);
  const app = asRecord(raw["app"]);
  const search = asRecord(raw["search"]);
  const fetch = asRecord(raw["fetch"]);
  const request = asRecord(raw["request"]);

  return {
    enabled: bool(raw["enabled"], DEFAULT_CONFIG.enabled),
    model: validModelSlug(raw["model"]),
    app: {
      enabled: bool(app["enabled"], DEFAULT_CONFIG.app.enabled),
      title: str(app["title"], DEFAULT_CONFIG.app.title),
      referer: str(app["referer"], DEFAULT_CONFIG.app.referer),
      categories: strArray(app["categories"], DEFAULT_CONFIG.app.categories).slice(0, 2),
    },
    search: {
      engine: oneOf(SEARCH_ENGINES, search["engine"], DEFAULT_CONFIG.search.engine),
      mode: strOrNull(search["mode"]),
      maxResults: clampInt(search["maxResults"], DEFAULT_CONFIG.search.maxResults, 1, 25),
      maxUses: clampInt(search["maxUses"], DEFAULT_CONFIG.search.maxUses, 1, 10),
      maxTotalResults: clampInt(search["maxTotalResults"], DEFAULT_CONFIG.search.maxTotalResults, 1, 100),
      searchContextSize:
        search["searchContextSize"] === undefined
          ? DEFAULT_CONFIG.search.searchContextSize
          : search["searchContextSize"] === null
            ? null
            : oneOf(CONTEXT_SIZES, search["searchContextSize"], "medium"),
      maxCharacters: intOrNull(search["maxCharacters"], 1, 100_000),
      allowedDomains: domainArray(search["allowedDomains"], DEFAULT_CONFIG.search.allowedDomains),
      excludedDomains: domainArray(search["excludedDomains"], DEFAULT_CONFIG.search.excludedDomains),
      datetime: bool(search["datetime"], DEFAULT_CONFIG.search.datetime),
      timezone: validTimeZone(search["timezone"]),
      userLocation: recordOrNull(search["userLocation"]),
      xSearch: recordOrNull(search["xSearch"]),
      snippetChars: clampInt(search["snippetChars"], DEFAULT_CONFIG.search.snippetChars, 1, 10_000),
      maxAnswerChars: clampInt(search["maxAnswerChars"], DEFAULT_CONFIG.search.maxAnswerChars, 1000, 100_000),
    },
    fetch: {
      engine: oneOf(FETCH_ENGINES, fetch["engine"], DEFAULT_CONFIG.fetch.engine),
      maxUses: clampInt(fetch["maxUses"], DEFAULT_CONFIG.fetch.maxUses, 1, 10),
      maxChars: clampInt(fetch["maxChars"], DEFAULT_CONFIG.fetch.maxChars, 1000, 200_000),
      maxContentTokens: intOrNull(fetch["maxContentTokens"], 1, 100_000),
      allowedDomains: domainArray(fetch["allowedDomains"], DEFAULT_CONFIG.fetch.allowedDomains),
      blockedDomains: domainArray(fetch["blockedDomains"], DEFAULT_CONFIG.fetch.blockedDomains),
    },
    request: {
      timeoutMs: clampInt(request["timeoutMs"], DEFAULT_CONFIG.request.timeoutMs, 1000, 600_000),
      maxToolCalls: clampInt(request["maxToolCalls"], DEFAULT_CONFIG.request.maxToolCalls, 1, 30),
      maxCostUsd:
        typeof request["maxCostUsd"] === "number" && Number.isFinite(request["maxCostUsd"]) && request["maxCostUsd"] > 0
          ? request["maxCostUsd"]
          : null,
    },
  };
}

/** Read and parse the config file; a missing or malformed file means defaults. */
export function loadConfig(agentDir: string): WebConfig {
  try {
    const text = readFileSync(configPath(agentDir), "utf8");
    return parseConfig(JSON.parse(text));
  } catch {
    return parseConfig(undefined);
  }
}
