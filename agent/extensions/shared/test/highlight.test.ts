import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_MAX_BYTES,
  bumpHighlightTheme,
  highlightBlock,
  highlightThemeId,
  DEFAULT_MAX_ENTRIES,
  cachedHighlight,
  clearHighlightCache,
  computeInlineDiff,
  configureHighlightCache,
  contentHash,
  highlightCacheKey,
  highlightStats,
  invalidateTheme,
  registerHighlightLanguages,
  resetHighlightCache,
  resolveLanguage,
  tokenizeInline,
} from "../highlight.ts";

test.beforeEach(() => {
  resetHighlightCache();
  configureHighlightCache({ maxEntries: DEFAULT_MAX_ENTRIES, maxBytes: DEFAULT_MAX_BYTES });
});

test("cache keys are stable per language, theme, width and content", () => {
  const a = highlightCacheKey("ts", "let x = 1", "dark", 80);
  const b = highlightCacheKey("ts", "let x = 1", "dark", 80);
  const otherTheme = highlightCacheKey("ts", "let x = 1", "light", 80);
  const otherWidth = highlightCacheKey("ts", "let x = 1", "dark", 40);
  const otherText = highlightCacheKey("ts", "let x = 2", "dark", 80);
  assert.equal(a, b);
  assert.notEqual(a, otherTheme);
  assert.notEqual(a, otherWidth);
  assert.notEqual(a, otherText);
  assert.match(contentHash("x"), /^[A-Za-z0-9_-]+$/u, "digest is base64url, so it is key-safe");
});

test("a miss renders once and a hit reuses the array", () => {
  let renders = 0;
  const render = () => {
    renders += 1;
    return ["styled"];
  };
  assert.deepEqual(cachedHighlight("ts", "let x = 1", render), ["styled"]);
  assert.deepEqual(cachedHighlight("ts", "let x = 1", render), ["styled"]);
  assert.equal(renders, 1, "the second call must be served from the cache");
  const stats = highlightStats();
  assert.equal(stats.hits, 1);
  assert.equal(stats.misses, 1);
  assert.equal(stats.entries, 1);
});

test("recency is refreshed on a hit, so the hot entry survives eviction", () => {
  configureHighlightCache({ maxEntries: 2, maxBytes: DEFAULT_MAX_BYTES });
  cachedHighlight("ts", "a", () => ["a"]);
  cachedHighlight("ts", "b", () => ["b"]);
  cachedHighlight("ts", "a", () => ["a"]); // hit promotes "a" above "b"
  cachedHighlight("ts", "c", () => ["c"]); // evicts the coldest entry ("b")
  assert.equal(highlightStats().entries, 2);
  assert.equal(highlightStats().evictions, 1);

  let renders = 0;
  cachedHighlight("ts", "a", () => {
    renders += 1;
    return ["a"];
  });
  assert.equal(renders, 0, "the recently used entry was promoted, not evicted");
});

test("the byte cap evicts even when the entry count is fine", () => {
  configureHighlightCache({ maxEntries: 100, maxBytes: 40 });
  cachedHighlight("ts", "first", () => ["x".repeat(20)]);
  cachedHighlight("ts", "second", () => ["y".repeat(20)]);
  cachedHighlight("ts", "third", () => ["z".repeat(20)]);
  const stats = highlightStats();
  assert.ok(stats.bytes <= 40, "bytes stay under the cap");
  assert.ok(stats.evictions > 0);
  assert.ok(stats.entries < 3);
});

test("an entry larger than the whole cache is rendered but never stored", () => {
  configureHighlightCache({ maxEntries: 100, maxBytes: 10 });
  const huge = cachedHighlight("ts", "huge", () => ["v".repeat(1000)]);
  assert.equal(huge.length, 1);
  assert.equal(highlightStats().entries, 0, "an oversized payload must not evict everything to hold itself");
});

test("theme invalidation drops only that theme's entries", () => {
  cachedHighlight("ts", "a", () => ["a"], { themeId: "dark" });
  cachedHighlight("ts", "b", () => ["b"], { themeId: "light" });
  assert.equal(highlightStats().entries, 2);
  invalidateTheme("dark");
  assert.equal(highlightStats().entries, 1);
  assert.equal(highlightStats().bytes > 0, true);
  invalidateTheme("light");
  assert.equal(highlightStats().entries, 0);
  assert.equal(highlightStats().bytes, 0, "byte accounting follows the deletions");
});

test("clear() empties the cache but keeps counters meaningful", () => {
  cachedHighlight("ts", "a", () => ["a"]);
  clearHighlightCache();
  assert.equal(highlightStats().entries, 0);
  assert.equal(highlightStats().bytes, 0);
});

test("bare tags, extensions, paths and full filenames all resolve", () => {
  assert.equal(resolveLanguage("ts"), "typescript");
  assert.equal(resolveLanguage("TS"), "typescript", "tags are case-insensitive");
  assert.equal(resolveLanguage("c++"), "cpp");
  assert.equal(resolveLanguage(".zig"), "zig");
  assert.equal(resolveLanguage("zon"), "zig");
  assert.equal(resolveLanguage("src/main.zig"), "zig");
  assert.equal(resolveLanguage("CMakeLists.txt"), "cmake");
  assert.equal(resolveLanguage("meson.build"), "meson");
  assert.equal(resolveLanguage("GNUmakefile"), "makefile");
  assert.equal(resolveLanguage("flake.nix"), "nix");
  assert.equal(resolveLanguage("Dockerfile"), "dockerfile");
  assert.equal(resolveLanguage("/home/x/.zshrc"), "bash");
  assert.equal(resolveLanguage("agent/main.go"), "go");
  assert.equal(resolveLanguage("shader.frag"), "glsl");
  assert.equal(resolveLanguage("thing.wgsl"), "wgsl");
  assert.equal(resolveLanguage("notes.md"), "markdown");
  assert.equal(resolveLanguage("data.jsonc"), "jsonc");
  assert.equal(resolveLanguage("x.patch"), "diff");
  assert.equal(resolveLanguage("a.toml"), "toml");
  assert.equal(resolveLanguage("a.psm1"), "powershell");
  assert.equal(resolveLanguage("a.luau"), "lua");
  assert.equal(resolveLanguage("a.exs"), "elixir");
  assert.equal(resolveLanguage("a.mli"), "ocaml");
  assert.equal(resolveLanguage("a.ipp"), "cpp");
  assert.equal(resolveLanguage("a.tf"), "hcl");
  assert.equal(resolveLanguage("a.proto"), "protobuf");
  assert.equal(resolveLanguage("a.gql"), "graphql");
});

test("unknown or empty hints stay unstyled", () => {
  assert.equal(resolveLanguage(undefined), undefined);
  assert.equal(resolveLanguage(""), undefined);
  assert.equal(resolveLanguage("   "), undefined);
  assert.equal(resolveLanguage("definitely-not-a-language"), undefined);
  assert.equal(resolveLanguage("file.unknownext"), undefined);
});

test("language registration is idempotent across reloads", () => {
  const first = registerHighlightLanguages();
  const second = registerHighlightLanguages();
  assert.deepEqual(first, second);
  assert.equal(new Set(first).size, first.length, "no duplicated keys");
  assert.ok(first.includes("typescript"));
});

test("tokenizer splits words, whitespace and punctuation", () => {
  assert.deepEqual(tokenizeInline("a.b c"), ["a", ".", "b", " ", "c"]);
  assert.deepEqual(tokenizeInline(""), []);
  assert.deepEqual(tokenizeInline("  "), ["  "]);
});

test("inline diff marks only the changed tokens", () => {
  const diff = computeInlineDiff("const a = 1;", "const b = 1;");
  assert.equal(diff.truncated, false);
  assert.equal(
    diff.a.map((span) => span.text).join(""),
    "const a = 1;",
    "spans must reassemble the original line exactly",
  );
  assert.equal(diff.b.map((span) => span.text).join(""), "const b = 1;");
  const changedA = diff.a.filter((span) => span.changed).map((span) => span.text);
  const changedB = diff.b.filter((span) => span.changed).map((span) => span.text);
  assert.deepEqual(changedA, ["a"]);
  assert.deepEqual(changedB, ["b"]);
});

test("identical lines produce a single unchanged span", () => {
  const diff = computeInlineDiff("same line", "same line");
  assert.deepEqual(diff.a, [{ text: "same line", changed: false }]);
  assert.deepEqual(diff.b, [{ text: "same line", changed: false }]);
});

test("adjacent spans with the same flag merge", () => {
  const diff = computeInlineDiff("a b c", "x y c");
  for (const spans of [diff.a, diff.b]) {
    for (let index = 1; index < spans.length; index += 1) {
      assert.notEqual(
        spans[index - 1]?.changed,
        spans[index]?.changed,
        "merged spans must alternate, otherwise ANSI sequences fragment",
      );
    }
  }
});

test("minified lines beyond maxTokens fall back to whole-line spans", () => {
  // Minified code: many punctuation-separated tokens on one line.
  const long = "a.".repeat(10);
  const diff = computeInlineDiff(long, long + "b", 4);
  assert.equal(diff.truncated, true);
  assert.deepEqual(diff.a, [{ text: long, changed: true }]);
  assert.deepEqual(diff.b, [{ text: long + "b", changed: true }]);
});

test("the default token cap is generous but bounded", () => {
  const diff = computeInlineDiff("x ".repeat(200), "x ".repeat(199) + "y");
  assert.equal(diff.truncated, true, "400 tokens exceed the 128 default");
});

test("a block is handed to the renderer as one multiline string", () => {
  const seen: string[] = [];
  highlightBlock(["if (a) {", "  /* open", "  still", "  closed */", "}"], "c", {
    render: (text) => {
      seen.push(text);
      return text.split("\n");
    },
  });
  assert.deepEqual(
    seen,
    ["if (a) {\n  /* open\n  still\n  closed */\n}"],
    "highlighting must see the whole block, otherwise multiline state is lost",
  );
});

test("the joined block is the cache unit, so a repaint costs one run", () => {
  let runs = 0;
  const render = (text: string) => {
    runs += 1;
    return text.split("\n");
  };
  const lines = ["a", "b", "c"];
  highlightBlock(lines, "ts", { render });
  const second = highlightBlock(lines, "ts", { render });
  assert.deepEqual(second, ["a", "b", "c"]);
  assert.equal(runs, 1, "200-line previews must not run the highlighter 200 times per frame");
});

test("no language, an empty block or blank text stays plain and uncached", () => {
  let runs = 0;
  const render = (text: string) => {
    runs += 1;
    return text.split("\n");
  };
  assert.deepEqual(highlightBlock(["x"], undefined, { render }), ["x"]);
  assert.deepEqual(highlightBlock([], "ts", { render }), []);
  assert.deepEqual(highlightBlock(["  ", ""], "ts", { render }), ["  ", ""]);
  assert.equal(runs, 0);
  assert.equal(highlightStats().entries, 0);
});

test("a renderer that drops lines cannot shift the gutter", () => {
  const out = highlightBlock(["one", "two"], "ts", { render: () => ["only"] });
  assert.deepEqual(out, ["only", "two"], "missing entries fall back to the plain line");
});

test("renderer output is returned per line", () => {
  const out = highlightBlock(["a", "b"], "ts", {
    render: (text) => text.split("\n").map((line) => "<" + line + ">"),
  });
  assert.deepEqual(out, ["<a>", "<b>"]);
});

test("the input array is never mutated", () => {
  const lines = ["a", "b"];
  highlightBlock(lines, "ts", { render: (text) => text.split("\n") });
  assert.deepEqual(lines, ["a", "b"]);
});

test("theme id is stable until the theme switches", () => {
  const first = highlightThemeId("poopterm-dark");
  assert.equal(highlightThemeId("poopterm-dark"), first);
  const next = bumpHighlightTheme();
  assert.notEqual(next, first);
  assert.equal(highlightThemeId(), next, "the bump changes the current id, not just its return value");
});

test("a theme bump invalidates paint produced by the old theme", () => {
  let runs = 0;
  const render = (text: string) => {
    runs += 1;
    return text.split("\n");
  };
  highlightBlock(["a"], "ts", { themeId: highlightThemeId(), render });
  assert.equal(runs, 1);
  highlightBlock(["a"], "ts", { themeId: highlightThemeId(), render });
  assert.equal(runs, 1, "same theme: served from cache");

  bumpHighlightTheme();
  highlightBlock(["a"], "ts", { themeId: highlightThemeId(), render });
  assert.equal(runs, 2, "new theme: repainted rather than served with stale colours");
  assert.equal(highlightStats().entries, 1, "the superseded entry was dropped, not kept");
});

test("an uncached block is rendered every time and never stored", () => {
  let runs = 0;
  const render = (text: string) => {
    runs += 1;
    return text.split("\n");
  };
  const lines = ["a", "b"];
  assert.deepEqual(highlightBlock(lines, "ts", { render, cache: false }), ["a", "b"]);
  assert.deepEqual(highlightBlock(lines, "ts", { render, cache: false }), ["a", "b"]);
  assert.equal(runs, 2, "a mutating block must not be served from a stale entry");
  assert.equal(highlightStats().entries, 0, "and must not evict stable entries either");
  assert.equal(highlightStats().hits, 0);
});
