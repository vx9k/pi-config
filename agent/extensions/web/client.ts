// client.ts — OpenRouter Responses API client for the web extension.
//
// The extension does not fetch pages itself: every request goes to OpenRouter's
// Responses endpoint with `openrouter:web_search` / `openrouter:web_fetch`
// server tools (and optionally `openrouter:datetime`). OpenRouter executes the
// tools, so search engines, native provider search, and content extraction are
// all server-side. This module keeps the HTTP call and the untrusted response
// parsing testable without pi.
import {
  hostNameOf,
  type Citation,
  type FetchOptions,
  type FetchOutcome,
  type SearchOptions,
  type SearchOutcome,
  type UsageSummary,
} from "./format.ts";

export const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

export interface ResponsesAuth {
  apiKey: string;
  baseUrl: string;
  /** Extra provider headers resolved by pi (never logged). */
  headers: Record<string, string>;
}

export interface RequestLimits {
  maxToolCalls: number;
  maxCostUsd: number | null;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface ResponsesCallOptions {
  signal: AbortSignal | undefined;
  timeoutMs: number;
  /** Injectable for tests. */
  fetchImpl?: FetchLike;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function arr(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function errorMessageFromBody(text: string): string | null {
  try {
    const root = asRecord(JSON.parse(text));
    if (!root) return null;
    const error = root["error"];
    if (typeof error === "string" && error.trim() !== "") return error.trim();
    const record = asRecord(error);
    const message = record ? str(record["message"]) : null;
    return message !== null && message.trim() !== "" ? message.trim() : null;
  } catch {
    return null;
  }
}

function requestError(status: number, text: string): Error {
  const detail = errorMessageFromBody(text) ?? text.slice(0, 400).replace(/\s+/g, " ").trim();
  return new Error(`OpenRouter request failed (HTTP ${status})${detail !== "" ? `: ${detail}` : ""}`);
}

function jsonBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("OpenRouter returned malformed JSON");
  }
}

/** POST one Responses request and return the untrusted JSON body. */
export async function callResponses(
  auth: ResponsesAuth,
  body: Record<string, unknown>,
  options: ResponsesCallOptions,
): Promise<unknown> {
  const base = auth.baseUrl.trim().replace(/\/+$/, "");
  const url = `${base === "" ? DEFAULT_BASE_URL : base}/responses`;
  const headers = new Headers();
  headers.set("content-type", "application/json");
  headers.set("authorization", `Bearer ${auth.apiKey}`);
  for (const [name, value] of Object.entries(auth.headers)) {
    if (value !== "") headers.set(name, value);
  }

  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const fetchImpl = options.fetchImpl ?? fetch;

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (timeout.aborted && !(options.signal?.aborted ?? false)) {
      throw new Error(`OpenRouter did not respond within ${options.timeoutMs} ms`, { cause: error });
    }
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }

  const text = await response.text();
  if (!response.ok) throw requestError(response.status, text);
  return jsonBody(text);
}

/** Request body for one grounded web search. */
export function buildSearchBody(
  model: string,
  input: string,
  options: SearchOptions,
  limits: RequestLimits,
): Record<string, unknown> {
  const parameters: Record<string, unknown> = {
    engine: options.engine,
    max_results: options.maxResults,
    max_uses: options.maxUses,
    max_total_results: options.maxTotalResults,
  };
  if (options.mode !== null) parameters["mode"] = options.mode;
  if (options.searchContextSize !== null) parameters["search_context_size"] = options.searchContextSize;
  if (options.maxCharacters !== null) parameters["max_characters"] = options.maxCharacters;
  if (options.allowedDomains.length > 0) parameters["allowed_domains"] = options.allowedDomains;
  if (options.excludedDomains.length > 0) parameters["excluded_domains"] = options.excludedDomains;
  if (options.userLocation !== null) parameters["user_location"] = options.userLocation;
  if (options.xSearch !== null) parameters["x_search"] = options.xSearch;

  const tools: Record<string, unknown>[] = [{ type: "openrouter:web_search", parameters }];
  if (options.datetime) {
    tools.push({
      type: "openrouter:datetime",
      parameters: { timezone: options.timezone ?? "UTC" },
    });
  }

  const body: Record<string, unknown> = {
    model,
    input,
    tools,
    include: ["web_search_call.action.sources"],
  };
  if (limits.maxCostUsd !== null) {
    body["stop_server_tools_when"] = [
      { type: "step_count_is", step_count: limits.maxToolCalls },
      { type: "max_cost", max_cost_in_dollars: limits.maxCostUsd },
    ];
  } else {
    body["max_tool_calls"] = limits.maxToolCalls;
  }
  return body;
}

/** Request body for one page fetch, optionally followed by a grounded answer. */
export function buildFetchBody(model: string, input: string, options: FetchOptions): Record<string, unknown> {
  const parameters: Record<string, unknown> = {
    engine: options.engine,
    max_uses: options.maxUses,
  };
  if (options.maxContentTokens !== null) parameters["max_content_tokens"] = options.maxContentTokens;
  if (options.allowedDomains.length > 0) parameters["allowed_domains"] = options.allowedDomains;
  if (options.blockedDomains.length > 0) parameters["blocked_domains"] = options.blockedDomains;
  return {
    model,
    input,
    tools: [{ type: "openrouter:web_fetch", parameters }],
    max_tool_calls: 2,
    max_output_tokens: options.question !== null ? 4096 : 1024,
  };
}

function parseUsage(value: unknown): UsageSummary | null {
  const usage = asRecord(value);
  if (!usage) return null;
  const input = num(usage["input_tokens"]) ?? 0;
  const output = num(usage["output_tokens"]) ?? 0;
  const total = num(usage["total_tokens"]) ?? input + output;
  const details = asRecord(usage["server_tool_use_details"]);
  const searches = details ? (num(details["web_search_requests"]) ?? 0) : 0;
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: total,
    cost: num(usage["cost"]),
    webSearchRequests: searches,
  };
}

function citationFromAnnotation(value: unknown): Citation | null {
  const annotation = asRecord(value);
  if (!annotation || str(annotation["type"]) !== "url_citation") return null;
  // Responses API uses flat fields; some providers still nest url_citation.
  const nested = asRecord(annotation["url_citation"]);
  const url = str(annotation["url"]) ?? (nested ? str(nested["url"]) : null);
  if (url === null || url.trim() === "") return null;
  return {
    title: str(annotation["title"]) ?? (nested ? str(nested["title"]) : "") ?? "",
    url: url.trim(),
    snippet: str(annotation["content"]) ?? (nested ? str(nested["content"]) : "") ?? "",
  };
}

function messageText(record: Record<string, unknown>, citations: Citation[]): string {
  const texts: string[] = [];
  for (const part of arr(record["content"])) {
    const content = asRecord(part);
    if (!content || str(content["type"]) !== "output_text") continue;
    const text = str(content["text"])?.trim();
    if (text !== undefined && text !== "") texts.push(text);
    for (const annotation of arr(content["annotations"])) {
      const citation = citationFromAnnotation(annotation);
      if (citation) citations.push(citation);
    }
  }
  return texts.join("\n\n");
}

interface SearchItems {
  queries: string[];
  sources: Citation[];
  datetime: string | null;
  failures: string[];
}

function parseSearchItems(output: readonly unknown[]): SearchItems {
  const queries: string[] = [];
  const sources: Citation[] = [];
  const failures: string[] = [];
  let datetime: string | null = null;

  for (const entry of output) {
    const item = asRecord(entry);
    if (!item) continue;
    const type = str(item["type"]) ?? "";
    const failed = str(item["status"]) === "failed";
    const error = str(item["error"]);

    if (type === "openrouter:web_search" || type === "web_search_call") {
      const action = asRecord(item["action"]);
      if (action) {
        const query = str(action["query"])?.trim();
        if (query !== undefined && query !== "") queries.push(query);
        for (const source of arr(action["sources"])) {
          const record = asRecord(source);
          const url = record ? str(record["url"]) : null;
          if (url !== null && url.trim() !== "") {
            sources.push({ title: hostNameOf(url), url: url.trim(), snippet: "" });
          }
        }
        for (const result of arr(action["results"])) {
          const record = asRecord(result);
          const url = record ? str(record["url"]) : null;
          if (url !== null && url.trim() !== "") {
            sources.push({
              title: str(record?.["title"]) ?? hostNameOf(url),
              url: url.trim(),
              snippet: str(record?.["content"]) ?? str(record?.["snippet"]) ?? "",
            });
          }
        }
      }
      if (failed) failures.push(error ?? "web search call failed");
      continue;
    }

    if (type === "openrouter:datetime") {
      const value = str(item["datetime"]);
      if (value !== null) datetime = value;
      if (failed) failures.push(error ?? "datetime call failed");
    }
  }

  return { queries, sources, datetime, failures };
}

function mergeCitations(primary: Citation[], extra: Citation[]): Citation[] {
  const merged = new Map<string, Citation>();
  for (const citation of [...primary, ...extra]) {
    const existing = merged.get(citation.url);
    if (!existing) {
      merged.set(citation.url, { ...citation });
      continue;
    }
    if (existing.title === "" && citation.title !== "") existing.title = citation.title;
    if (existing.snippet === "" && citation.snippet !== "") existing.snippet = citation.snippet;
  }
  return [...merged.values()];
}

/** Parse a Responses payload into the search tool's model-facing outcome. */
export function parseSearchResponse(raw: unknown, fallbackModel: string): SearchOutcome {
  const root = asRecord(raw);
  if (!root) throw new Error("OpenRouter returned a malformed search response");
  const output = arr(root["output"]);
  const status = str(root["status"]) ?? "unknown";
  const model = str(root["model"]) ?? fallbackModel;
  const citations: Citation[] = [];
  const answers: string[] = [];

  for (const entry of output) {
    const item = asRecord(entry);
    if (!item || str(item["type"]) !== "message") continue;
    const text = messageText(item, citations);
    if (text !== "") answers.push(text);
  }

  const items = parseSearchItems(output);
  const answer = answers.join("\n\n").trim();
  const results = mergeCitations(citations, items.sources);
  const rootError = asRecord(root["error"]);
  const rootMessage = rootError ? str(rootError["message"]) : null;

  if (rootMessage !== null && answer === "" && results.length === 0) {
    throw new Error(`OpenRouter search failed: ${rootMessage}`);
  }
  if (answer === "" && results.length === 0) {
    const detail = items.failures.length > 0 ? `: ${items.failures.join("; ")}` : "";
    throw new Error(`OpenRouter search returned no answer or sources${detail}`);
  }

  return {
    model,
    answer,
    citations: results,
    queries: items.queries,
    datetime: items.datetime,
    usage: parseUsage(root["usage"]),
    status,
  };
}

/** Parse a Responses payload into the fetch tool's model-facing outcome. */
export function parseFetchResponse(raw: unknown, fallbackUrl: string): FetchOutcome {
  const root = asRecord(raw);
  if (!root) throw new Error("OpenRouter returned a malformed fetch response");
  const output = arr(root["output"]);
  const citations: Citation[] = [];
  const answers: string[] = [];
  let fetched: Record<string, unknown> | null = null;

  for (const entry of output) {
    const item = asRecord(entry);
    if (!item) continue;
    const type = str(item["type"]) ?? "";
    if (type === "openrouter:web_fetch" || type === "web_fetch_call") fetched = item;
    if (type === "message") {
      const text = messageText(item, citations);
      if (text !== "") answers.push(text);
    }
  }

  const answer = answers.join("\n\n").trim();
  const rootError = asRecord(root["error"]);
  const rootMessage = rootError ? str(rootError["message"]) : null;

  if (!fetched) {
    throw new Error(rootMessage ?? `OpenRouter did not fetch ${fallbackUrl}`);
  }
  if (str(fetched["status"]) === "failed") {
    throw new Error(str(fetched["error"]) ?? `OpenRouter could not fetch ${fallbackUrl}`);
  }
  const content = str(fetched["content"]) ?? "";
  if (content.trim() === "") {
    throw new Error(
      str(fetched["error"]) ??
        `OpenRouter returned no page content for ${fallbackUrl}. Try engine "openrouter" or "exa".`,
    );
  }
  const url = str(fetched["url"]) ?? fallbackUrl;

  return {
    url,
    title: str(fetched["title"]) ?? "",
    content,
    answer,
    httpStatus: num(fetched["httpStatus"]),
    retrievedAt: str(fetched["retrieved_at"]),
    usage: parseUsage(root["usage"]),
    status: str(fetched["status"]) ?? "unknown",
  };
}
