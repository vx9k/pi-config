import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildGrepArgs,
  formatGrep,
  parseGrepJson,
  parseGrepPlain,
  type GrepParseResult,
} from "../grep.ts";

const ROOT = "/work/repo";
const opts = { root: ROOT, respectGitignore: true };

test("buildGrepArgs: content mode uses --json with line and column", () => {
  const args = buildGrepArgs({ pattern: "foo" }, opts);
  assert.deepEqual(args, [
    "--json",
    "--line-number",
    "--column",
    "--color=never",
    "--no-messages",
    "--smart-case",
    "-e",
    "foo",
    ROOT,
  ]);
});

test("buildGrepArgs: files and count modes use plain output", () => {
  assert.deepEqual(buildGrepArgs({ pattern: "foo", output: "files" }, opts), [
    "--files-with-matches",
    "--color=never",
    "--no-messages",
    "--smart-case",
    "-e",
    "foo",
    ROOT,
  ]);
  assert.deepEqual(buildGrepArgs({ pattern: "foo", output: "count" }, opts), [
    "--count",
    "--color=never",
    "--no-messages",
    "--smart-case",
    "-e",
    "foo",
    ROOT,
  ]);
});

test("buildGrepArgs: context, before/after precedence and clamping", () => {
  const withContext = buildGrepArgs({ pattern: "x", context: 3 }, opts);
  assert.ok(withContext.includes("--context=3"));
  const withBefore = buildGrepArgs({ pattern: "x", before: 2, after: 1, context: 3 }, opts);
  assert.ok(withBefore.includes("--before-context=2"));
  assert.ok(withBefore.includes("--after-context=1"));
  assert.ok(!withBefore.includes("--context=3"));
  const clamped = buildGrepArgs({ pattern: "x", context: 99 }, opts);
  assert.ok(clamped.includes("--context=10"));
  // Zero context adds nothing.
  assert.ok(!buildGrepArgs({ pattern: "x", context: 0 }, opts).some((a) => a.includes("context")));
});

test("buildGrepArgs: case modes, fixed, multiline, hidden, no-ignore", () => {
  const insensitive = buildGrepArgs({ pattern: "x", case: "insensitive" }, opts);
  assert.ok(insensitive.includes("--ignore-case"));
  const sensitive = buildGrepArgs({ pattern: "x", case: "sensitive" }, opts);
  assert.ok(sensitive.includes("--case-sensitive"));
  const rich = buildGrepArgs(
    { pattern: "a\\nb", fixed: true, multiline: true, hidden: true, noIgnore: true },
    opts,
  );
  for (const flag of ["--fixed-strings", "--multiline", "--multiline-dotall", "--hidden", "--no-ignore"]) {
    assert.ok(rich.includes(flag), flag);
  }
  // respectGitignore:false forces --no-ignore even without the param.
  assert.ok(buildGrepArgs({ pattern: "x" }, { root: ROOT, respectGitignore: false }).includes("--no-ignore"));
});

test("buildGrepArgs: type and globs, and dash-leading patterns stay patterns", () => {
  const args = buildGrepArgs({ pattern: "-foo", type: "ts", glob: "src/**", globs: ["!*.test.ts", ""] }, opts);
  assert.ok(args.includes("--type=ts"));
  assert.ok(args.includes("--glob=src/**"));
  assert.ok(args.includes("--glob=!*.test.ts"));
  assert.ok(!args.includes("--glob="));
  // `-e` separates the pattern from the flags.
  const index = args.indexOf("-e");
  assert.equal(args[index + 1], "-foo");
  assert.equal(args[index + 2], ROOT);
});

const RG_JSON = [
  JSON.stringify({ type: "begin", data: { path: { text: "/work/repo/src/a.ts" } } }),
  JSON.stringify({
    type: "match",
    data: {
      path: { text: "/work/repo/src/a.ts" },
      lines: { text: "const foo = 1;\n" },
      line_number: 3,
      submatches: [{ match: { text: "foo" }, start: 6, end: 9 }],
    },
  }),
  JSON.stringify({
    type: "context",
    data: { path: { text: "/work/repo/src/a.ts" }, lines: { text: "const bar = 2;\n" }, line_number: 4 },
  }),
  JSON.stringify({ type: "end", data: { stats: {} } }),
  JSON.stringify({ type: "begin", data: { path: { text: "/work/repo/src/b.ts" } } }),
  JSON.stringify({
    type: "match",
    data: {
      path: { text: "/work/repo/src/b.ts" },
      lines: { text: "  multiline(\n  foo\n);\n" },
      line_number: 10,
      submatches: [{ match: { text: "foo" }, start: 2, end: 5 }],
    },
  }),
  JSON.stringify({ type: "summary", data: { elapsed_total: { human: "0.001s" } } }),
].join("\n");

test("formatGrep deduplicates overlapping context lines and prefers matches", () => {
  const result: GrepParseResult = {
    hits: [
      { path: "a.ts", line: 10, column: 0, text: "before", context: true },
      { path: "a.ts", line: 11, column: 3, text: "hit", context: false },
      { path: "a.ts", line: 10, column: 0, text: "before", context: true },
      { path: "a.ts", line: 11, column: 3, text: "hit-again", context: false },
      { path: "a.ts", line: 12, column: 0, text: "after", context: true },
    ],
    files: ["a.ts"],
    counts: [{ path: "a.ts", count: 1 }],
    matchCount: 1,
  };
  const text = formatGrep(result, { mode: "content", maxResults: 20, maxBytes: 4096 });
  assert.equal(text.split("\n").filter((line) => line.includes("before")).length, 1);
  assert.equal(text.split("\n").filter((line) => line.includes("hit")).length, 1);
  assert.match(text, /a\.ts:11:3:hit-again/);
  assert.match(text, /a\.ts-12-after/);
});

test("parseGrepJson: matches, context, multiline text, files and counts", () => {
  const parsed = parseGrepJson(RG_JSON);
  assert.equal(parsed.matchCount, 2);
  assert.deepEqual(parsed.files, ["/work/repo/src/a.ts", "/work/repo/src/b.ts"]);
  assert.deepEqual(parsed.counts, [
    { path: "/work/repo/src/a.ts", count: 1 },
    { path: "/work/repo/src/b.ts", count: 1 },
  ]);
  assert.equal(parsed.hits.length, 3);
  assert.deepEqual(parsed.hits[0], {
    path: "/work/repo/src/a.ts",
    line: 3,
    column: 7,
    text: "const foo = 1;",
    context: false,
  });
  assert.equal(parsed.hits[1]?.context, true);
  assert.equal(parsed.hits[1].column, 0);
  // Trailing newline stripped, inner newlines kept.
  assert.equal(parsed.hits[2]?.text, "  multiline(\n  foo\n);");
});

test("parseGrepJson: non-UTF8 bytes, malformed lines and empty input", () => {
  const withBytes = [
    JSON.stringify({
      type: "match",
      data: {
        path: { bytes: Buffer.from("/work/repo/bin.txt").toString("base64") },
        lines: { bytes: Buffer.from("caf\u00e9\n").toString("base64") },
        line_number: 1,
        submatches: [],
      },
    }),
  ].join("\n");
  const parsed = parseGrepJson(withBytes);
  assert.equal(parsed.hits[0]?.path, "/work/repo/bin.txt");
  assert.equal(parsed.hits[0].text, "café");
  assert.equal(parsed.hits[0].column, 0);

  // Garbage and unknown event types are skipped without losing the rest.
  const mixed = `not json\n${JSON.stringify({ type: "match", data: {} })}\n{"type":"match"}\n`;
  assert.equal(parseGrepJson(mixed).matchCount, 0);
  assert.deepEqual(parseGrepJson(""), { hits: [], files: [], counts: [], matchCount: 0 });
});

test("parseGrepPlain: files and count modes", () => {
  assert.deepEqual(parseGrepPlain("/a.ts\n/b.ts\n\n", "files").files, ["/a.ts", "/b.ts"]);
  const counts = parseGrepPlain("/a.ts:3\n/b.ts:1\n", "count");
  assert.deepEqual(counts.counts, [
    { path: "/a.ts", count: 3 },
    { path: "/b.ts", count: 1 },
  ]);
  assert.equal(counts.matchCount, 4);
});

function parsedFixture(): GrepParseResult {
  return {
    hits: [
      { path: "/work/repo/src/a.ts", line: 3, column: 7, text: "const foo = 1;", context: false },
      { path: "/work/repo/src/a.ts", line: 4, column: 0, text: "const bar = 2;", context: true },
      { path: "/work/repo/src/b.ts", line: 10, column: 3, text: "foo()", context: false },
    ],
    files: ["/work/repo/src/a.ts", "/work/repo/src/b.ts"],
    counts: [
      { path: "/work/repo/src/a.ts", count: 1 },
      { path: "/work/repo/src/b.ts", count: 1 },
    ],
    matchCount: 2,
  };
}

test("formatGrep: content uses rg's path:line:col:text convention with -- separators", () => {
  const out = formatGrep(parsedFixture(), {
    mode: "content",
    maxResults: 200,
    maxBytes: 100_000,
    formatPath: (p) => p.replace("/work/repo/", ""),
  });
  assert.equal(
    out,
    ["src/a.ts:3:7:const foo = 1;", "src/a.ts-4-const bar = 2;", "--", "src/b.ts:10:3:foo()"].join("\n"),
  );
});

test("formatGrep: files and count modes", () => {
  const files = formatGrep(parsedFixture(), { mode: "files", maxResults: 200, maxBytes: 10_000 });
  assert.equal(files, "/work/repo/src/a.ts\n/work/repo/src/b.ts");
  const counts = formatGrep(parsedFixture(), { mode: "count", maxResults: 200, maxBytes: 10_000 });
  assert.equal(counts, "/work/repo/src/a.ts:1\n/work/repo/src/b.ts:1");
});

test("formatGrep: caps matches at a group boundary and reports the remainder", () => {
  const out = formatGrep(parsedFixture(), { mode: "content", maxResults: 1, maxBytes: 100_000 });
  assert.match(out, /\/work\/repo\/src\/a\.ts:3:7:const foo = 1;/);
  assert.ok(!out.includes("src/b.ts"));
  assert.match(out, /… 1 more matches \(limit 1\)$/);
});

test("formatGrep: byte cap and multi-line indentation", () => {
  const long = formatGrep(
    {
      hits: [{ path: "/a.ts", line: 1, column: 1, text: "x".repeat(1000), context: false }],
      files: ["/a.ts"],
      counts: [{ path: "/a.ts", count: 1 }],
      matchCount: 1,
    },
    { mode: "content", maxResults: 10, maxBytes: 120 },
  );
  assert.match(long, /output truncated to 120 bytes$/);

  const multiline = formatGrep(
    {
      hits: [{ path: "/a.ts", line: 2, column: 1, text: "start\nmiddle\nend", context: false }],
      files: ["/a.ts"],
      counts: [{ path: "/a.ts", count: 1 }],
      matchCount: 1,
    },
    { mode: "content", maxResults: 10, maxBytes: 10_000 },
  );
  assert.equal(multiline, "/a.ts:2:1:start\n  middle\n  end");
});
