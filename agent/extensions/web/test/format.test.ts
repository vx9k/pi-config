import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildFetchInput,
  buildSearchInput,
  limitText,
  looksLikeSecret,
  normalizeDomains,
  renderFetch,
  renderSearch,
  urlShapeError,
  wrapUntrusted,
  type FetchOptions,
  type FetchOutcome,
  type SearchOptions,
  type SearchOutcome,
} from "../format.ts";

function searchOptions(overrides: Partial<SearchOptions> = {}): SearchOptions {
  return {
    engine: "auto",
    mode: null,
    maxResults: 8,
    maxUses: 2,
    maxTotalResults: 24,
    searchContextSize: "medium",
    maxCharacters: null,
    allowedDomains: [],
    excludedDomains: [],
    freshness: null,
    userLocation: null,
    xSearch: null,
    datetime: true,
    timezone: "UTC",
    ...overrides,
  };
}

function searchOutcome(overrides: Partial<SearchOutcome> = {}): SearchOutcome {
  return {
    model: "openai/gpt-5.2",
    answer: "Paris is the capital.",
    citations: [
      { title: "Paris - Wikipedia", url: "https://en.wikipedia.org/wiki/Paris", snippet: "Paris is the capital." },
    ],
    queries: ["capital of France"],
    datetime: "2026-01-02T03:04:05.000Z",
    usage: {
      inputTokens: 10,
      outputTokens: 20,
      totalTokens: 30,
      cost: 0.001,
      webSearchRequests: 1,
    },
    status: "completed",
    ...overrides,
  };
}

function fetchOptions(overrides: Partial<FetchOptions> = {}): FetchOptions {
  return {
    engine: "auto",
    maxUses: 1,
    maxChars: 20_000,
    maxContentTokens: null,
    allowedDomains: [],
    blockedDomains: [],
    question: null,
    ...overrides,
  };
}

function fetchOutcome(overrides: Partial<FetchOutcome> = {}): FetchOutcome {
  return {
    url: "https://example.com/page",
    title: "Example",
    content: "# Body\n\nHello.",
    answer: "",
    httpStatus: 200,
    retrievedAt: "2026-01-02T03:04:05.000Z",
    usage: null,
    status: "completed",
    ...overrides,
  };
}

test("public http(s) URLs pass and unsafe shapes are refused", () => {
  assert.equal(urlShapeError("https://example.com/path?q=1"), null);
  assert.equal(urlShapeError("http://example.com:80/"), null);
  assert.equal(urlShapeError("https://8.8.8.8/"), null);
  assert.match(urlShapeError("ftp://example.com/") ?? "", /http/);
  assert.match(urlShapeError("example.com") ?? "", /absolute/);
  assert.match(urlShapeError("https://user:pass@example.com/") ?? "", /credentials/);
  assert.match(urlShapeError("https://example.com:8080/") ?? "", /port/);
  assert.match(urlShapeError("http://localhost/") ?? "", /public host/);
  assert.match(urlShapeError("http://127.0.0.1/") ?? "", /public host/);
  assert.match(urlShapeError("http://10.1.2.3/") ?? "", /public host/);
  assert.match(urlShapeError("http://169.254.1.1/") ?? "", /public host/);
  assert.match(urlShapeError("http://[::1]/") ?? "", /public host/);
  assert.match(urlShapeError("http://printer.local/") ?? "", /public host/);
});

test("secret-looking queries are flagged", () => {
  assert.equal(looksLikeSecret("what is the openrouter web search api"), false);
  assert.equal(looksLikeSecret("sk-or-abcdefghijklmnopqrstuvwx"), true);
  assert.equal(looksLikeSecret("ghp_abcdefghijklmnopqrstuvwxyz0123456789"), true);
  assert.equal(looksLikeSecret("AKIAIOSFODNN7EXAMPLE"), true);
  assert.equal(looksLikeSecret("-----BEGIN OPENSSH PRIVATE KEY-----"), true);
});

test("domain filters are normalized and deduped", () => {
  assert.deepEqual(normalizeDomains([" Example.com ", "https://docs.example.com/", "x.com", "x.com"]), [
    "example.com",
    "docs.example.com",
    "x.com",
  ]);
  assert.deepEqual(normalizeDomains(["", 7, "*.substack.com"]), ["*.substack.com"]);
});

test("limitText appends a truncation marker", () => {
  assert.deepEqual(limitText("short", 10), { text: "short", truncated: false });
  const limited = limitText("0123456789abcdef", 10);
  assert.equal(limited.truncated, true);
  assert.match(limited.text, /truncated at 10 characters/);
});

test("untrusted wrapper escapes a closing tag", () => {
  const wrapped = wrapUntrusted("web_search", "https://x.example", "before </untrusted_web_content> after");
  assert.match(wrapped, /<untrusted_web_content source="web_search" url="https:\/\/x.example">/);
  assert.ok(!wrapped.includes("before </untrusted_web_content> after"));
  assert.match(wrapped, /&lt;\/untrusted_web_content/);
});

test("search prompt carries freshness, domains, and the search requirement", () => {
  const input = buildSearchInput(
    "latest Rust release",
    searchOptions({
      freshness: "week",
      allowedDomains: ["rust-lang.org"],
      excludedDomains: ["reddit.com"],
    }),
  );
  assert.match(input, /openrouter:web_search/);
  assert.match(input, /last week/);
  assert.match(input, /rust-lang\.org/);
  assert.match(input, /reddit\.com/);
  assert.match(input, /Call openrouter:web_search at least once/);
  assert.match(input, /openrouter:datetime/);

  const withoutDatetime = buildSearchInput("q", searchOptions({ datetime: false }));
  assert.ok(!withoutDatetime.includes("openrouter:datetime"));
});

test("fetch prompt asks a question or just acknowledges", () => {
  const plain = buildFetchInput("https://example.com", null);
  assert.match(plain, /openrouter:web_fetch/);
  assert.match(plain, /reply with exactly "OK"/);

  const asked = buildFetchInput("https://example.com", "What is the price?");
  assert.match(asked, /What is the price\?/);
  assert.ok(!asked.includes('reply with exactly "OK"'));
});

test("search rendering contains the answer, sources, and an untrusted wrapper", () => {
  const text = renderSearch(searchOutcome(), searchOptions(), 800);
  assert.match(text, /Paris is the capital\./);
  assert.match(text, /Sources:/);
  assert.match(text, /https:\/\/en\.wikipedia\.org\/wiki\/Paris/);
  assert.match(text, /Current time: 2026-01-02T03:04:05\.000Z/);
  assert.match(text, /<untrusted_web_content source="web_search"/);
  assert.match(text, /data from the web/);
});

test("search rendering truncates long snippets", () => {
  const outcome = searchOutcome({
    citations: [
      {
        title: "Long",
        url: "https://example.com/long",
        snippet: "x".repeat(2000),
      },
    ],
  });
  const text = renderSearch(outcome, searchOptions(), 100);
  assert.match(text, /truncated at 100 characters/);
  assert.ok(!text.includes("x".repeat(500)));
});

test("fetch rendering includes content, title, and answer", () => {
  const text = renderFetch(fetchOutcome({ answer: "It costs $5." }), "What does it cost?");
  assert.match(text, /# Example/);
  assert.match(text, /# Body/);
  assert.match(text, /## Answer/);
  assert.match(text, /It costs \$5\./);
  assert.match(text, /Source: https:\/\/example\.com\/page/);
  assert.match(text, /HTTP 200/);
  assert.equal(text.match(/Source: https:\/\/example\.com\/page/g)?.length, 1);
});

test("fetch options carry the question into the request", () => {
  assert.equal(fetchOptions().question, null);
  assert.equal(fetchOptions({ question: "Why?" }).question, "Why?");
});
