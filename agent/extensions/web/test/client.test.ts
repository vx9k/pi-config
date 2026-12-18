import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildFetchBody,
  buildSearchBody,
  callResponses,
  parseFetchResponse,
  parseSearchResponse,
  type FetchLike,
  type ResponsesAuth,
} from "../client.ts";
import type { FetchOptions, SearchOptions } from "../format.ts";

const AUTH: ResponsesAuth = {
  apiKey: "test-key",
  baseUrl: "https://openrouter.ai/api/v1/",
  headers: { "HTTP-Referer": "https://github.com/vx9k/pi-config" },
};

function searchOptions(overrides: Partial<SearchOptions> = {}): SearchOptions {
  return {
    engine: "exa",
    mode: "deep",
    maxResults: 3,
    maxUses: 2,
    maxTotalResults: 10,
    searchContextSize: "high",
    maxCharacters: 2000,
    allowedDomains: ["example.com"],
    excludedDomains: [],
    freshness: null,
    userLocation: { type: "approximate", country: "US" },
    xSearch: null,
    datetime: true,
    timezone: "America/New_York",
    ...overrides,
  };
}

function fetchOptions(overrides: Partial<FetchOptions> = {}): FetchOptions {
  return {
    engine: "openrouter",
    maxUses: 1,
    maxChars: 20_000,
    maxContentTokens: 8000,
    allowedDomains: ["example.com"],
    blockedDomains: ["private.example.com"],
    question: null,
    ...overrides,
  };
}

interface ToolEntry {
  type: string;
  parameters?: Record<string, unknown>;
}

test("search body selects the server tool and passes every parameter", () => {
  const body = buildSearchBody("openai/gpt-5.2", "prompt", searchOptions(), {
    maxToolCalls: 6,
    maxCostUsd: null,
  });
  assert.equal(body["model"], "openai/gpt-5.2");
  assert.equal(body["input"], "prompt");
  assert.equal(body["max_tool_calls"], 6);
  assert.deepEqual(body["include"], ["web_search_call.action.sources"]);

  const tools = body["tools"] as ToolEntry[];
  assert.equal(tools.length, 2);
  const search = tools[0];
  assert.ok(search);
  assert.equal(search.type, "openrouter:web_search");
  assert.deepEqual(search.parameters, {
    engine: "exa",
    max_results: 3,
    max_uses: 2,
    max_total_results: 10,
    mode: "deep",
    search_context_size: "high",
    max_characters: 2000,
    allowed_domains: ["example.com"],
    user_location: { type: "approximate", country: "US" },
  });
  const datetime = tools[1];
  assert.ok(datetime);
  assert.equal(datetime.type, "openrouter:datetime");
  assert.deepEqual(datetime.parameters, { timezone: "America/New_York" });
});

test("search body uses a stop condition when a spend cap is set", () => {
  const body = buildSearchBody("m", "p", searchOptions({ datetime: false, excludedDomains: ["reddit.com"] }), {
    maxToolCalls: 4,
    maxCostUsd: 0.05,
  });
  assert.equal(body["max_tool_calls"], undefined);
  assert.deepEqual(body["stop_server_tools_when"], [
    { type: "step_count_is", step_count: 4 },
    { type: "max_cost", max_cost_in_dollars: 0.05 },
  ]);
  const tools = body["tools"] as ToolEntry[];
  assert.equal(tools.length, 1);
  const search = tools[0];
  assert.ok(search);
  const parameters = search.parameters;
  assert.ok(parameters);
  assert.deepEqual(parameters["excluded_domains"], ["reddit.com"]);
  assert.equal(parameters["mode"], "deep");
});

test("fetch body sets limits and the optional question budget", () => {
  const plain = buildFetchBody("m", "p", fetchOptions());
  assert.equal(plain["max_tool_calls"], 2);
  assert.equal(plain["max_output_tokens"], 1024);
  const tools = plain["tools"] as ToolEntry[];
  const fetchTool = tools[0];
  assert.ok(fetchTool);
  assert.equal(fetchTool.type, "openrouter:web_fetch");
  assert.deepEqual(fetchTool.parameters, {
    engine: "openrouter",
    max_uses: 1,
    max_content_tokens: 8000,
    allowed_domains: ["example.com"],
    blocked_domains: ["private.example.com"],
  });

  const asked = buildFetchBody("m", "p", fetchOptions({ question: "why?" }));
  assert.equal(asked["max_output_tokens"], 4096);
});

test("callResponses posts JSON with auth and parses the body", async () => {
  const captured: { url: string; init: RequestInit | null } = { url: "", init: null };
  const fetchImpl: FetchLike = (input, init) => {
    captured.url = input;
    captured.init = init;
    return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  };
  const result = await callResponses(AUTH, { model: "m" }, { signal: undefined, timeoutMs: 1000, fetchImpl });
  assert.deepEqual(result, { ok: true });
  assert.equal(captured.url, "https://openrouter.ai/api/v1/responses");
  const init = captured.init;
  assert.ok(init);
  const headers = new Headers(init.headers);
  assert.equal(headers.get("authorization"), "Bearer test-key");
  assert.equal(headers.get("http-referer"), "https://github.com/vx9k/pi-config");
  assert.equal(init.body, JSON.stringify({ model: "m" }));
});

test("callResponses surfaces OpenRouter error messages", async () => {
  const fetchImpl: FetchLike = () =>
    Promise.resolve(
      new Response(JSON.stringify({ error: { message: "insufficient credits" } }), { status: 402 }),
    );
  await assert.rejects(
    callResponses(AUTH, {}, { signal: undefined, timeoutMs: 1000, fetchImpl }),
    /HTTP 402\): insufficient credits/,
  );
});

test("callResponses times out a hanging request", async () => {
  const fetchImpl: FetchLike = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        reject(new Error("aborted"));
      });
    });
  await assert.rejects(
    callResponses(AUTH, {}, { signal: undefined, timeoutMs: 20, fetchImpl }),
    /did not respond within 20 ms/,
  );
});

test("search responses merge annotations and server-tool sources", () => {
  const raw = {
    model: "openai/gpt-5.2",
    status: "completed",
    output: [
      {
        type: "openrouter:datetime",
        status: "completed",
        datetime: "2026-01-02T03:04:05.000Z",
        timezone: "UTC",
      },
      {
        type: "openrouter:web_search",
        status: "completed",
        action: {
          type: "search",
          query: "capital of France",
          sources: [
            { type: "url", url: "https://en.wikipedia.org/wiki/Paris" },
            { type: "url", url: "https://example.com/paris" },
          ],
        },
      },
      {
        type: "message",
        content: [
          {
            type: "output_text",
            text: "Paris is the capital of France.",
            annotations: [
              {
                type: "url_citation",
                url: "https://en.wikipedia.org/wiki/Paris",
                title: "Paris - Wikipedia",
                content: "Paris is the capital.",
              },
            ],
          },
        ],
      },
    ],
    usage: {
      input_tokens: 10,
      output_tokens: 20,
      total_tokens: 30,
      cost: 0.001,
      server_tool_use_details: { web_search_requests: 1 },
    },
  };
  const outcome = parseSearchResponse(raw, "fallback/model");
  assert.equal(outcome.model, "openai/gpt-5.2");
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.answer, "Paris is the capital of France.");
  assert.deepEqual(outcome.queries, ["capital of France"]);
  assert.equal(outcome.datetime, "2026-01-02T03:04:05.000Z");
  assert.equal(outcome.citations.length, 2);
  assert.equal(outcome.citations[0]?.title, "Paris - Wikipedia");
  assert.equal(outcome.citations[1]?.title, "example.com");
  assert.deepEqual(outcome.usage, {
    inputTokens: 10,
    outputTokens: 20,
    totalTokens: 30,
    cost: 0.001,
    webSearchRequests: 1,
  });
});

test("search responses prefer annotations and reject empty results", () => {
  const raw = {
    output: [
      {
        type: "web_search_call",
        status: "completed",
        action: {
          query: "q",
          results: [
            { url: "https://a.example/x", title: "A", content: "extra snippet" },
            { url: "https://a.example/x", title: "A again" },
          ],
        },
      },
      {
        type: "message",
        content: [
          {
            type: "output_text",
            text: "Answer",
            annotations: [
              { type: "url_citation", url: "https://a.example/x", title: "", content: "" },
              { type: "file_citation", file_id: "f" },
            ],
          },
        ],
      },
    ],
  };
  const outcome = parseSearchResponse(raw, "m");
  assert.equal(outcome.citations.length, 1);
  const first = outcome.citations[0];
  assert.ok(first);
  assert.equal(first.title, "A");
  assert.equal(first.snippet, "extra snippet");
  assert.equal(outcome.usage, null);

  assert.throws(() => parseSearchResponse({ output: [], status: "completed" }, "m"), /no answer or sources/);
  assert.throws(
    () => parseSearchResponse({ output: [], status: "failed", error: { message: "upstream down" } }, "m"),
    /upstream down/,
  );
  assert.throws(() => parseSearchResponse("nope", "m"), /malformed/);
});

test("fetch responses use the server-tool content", () => {
  const raw = {
    model: "m",
    status: "completed",
    output: [
      {
        type: "openrouter:web_fetch",
        status: "completed",
        url: "https://example.com/final",
        title: "Example",
        content: "# Body\n\nHello.",
        httpStatus: 200,
        retrieved_at: "2026-01-02T03:04:05.000Z",
      },
      { type: "message", content: [{ type: "output_text", text: "OK" }] },
    ],
    usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6, cost: 0.0001 },
  };
  const outcome = parseFetchResponse(raw, "https://example.com");
  assert.equal(outcome.url, "https://example.com/final");
  assert.equal(outcome.title, "Example");
  assert.equal(outcome.content, "# Body\n\nHello.");
  assert.equal(outcome.answer, "OK");
  assert.equal(outcome.httpStatus, 200);
  assert.equal(outcome.retrievedAt, "2026-01-02T03:04:05.000Z");
  const usage = outcome.usage;
  assert.ok(usage);
  assert.equal(usage.cost, 0.0001);
  assert.equal(usage.webSearchRequests, 0);
});

test("fetch responses reject missing, failed, and empty fetches", () => {
  assert.throws(() => parseFetchResponse({ output: [] }, "https://example.com"), /did not fetch/);
  assert.throws(
    () =>
      parseFetchResponse(
        {
          output: [{ type: "openrouter:web_fetch", status: "failed", error: "blocked by robots" }],
        },
        "https://example.com",
      ),
    /blocked by robots/,
  );
  assert.throws(
    () => parseFetchResponse({ output: [{ type: "openrouter:web_fetch", status: "completed" }] }, "https://e.com"),
    /no page content/,
  );
  assert.throws(() => parseFetchResponse(null, "https://e.com"), /malformed/);
});
