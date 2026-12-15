import assert from "node:assert/strict";
import { test } from "node:test";
import { buildLsArgs, formatLs } from "../ls.ts";

const ROOT = "/work/repo";
const opts = { root: ROOT, respectGitignore: true };

test("buildLsArgs: model-readable long listing by default", () => {
  assert.deepEqual(buildLsArgs({}, opts), [
    "--color=never",
    "--icons=never",
    "--time-style=long-iso",
    "--group-directories-first",
    "--long",
    "--git-ignore",
    ROOT,
  ]);
});

test("buildLsArgs: tree mode, depth and sorting", () => {
  const args = buildLsArgs({ tree: true, level: 3, sort: "time", reverse: true }, opts);
  assert.ok(args.includes("--tree"));
  assert.ok(args.includes("--level=3"));
  assert.ok(args.includes("--sort=time"));
  assert.ok(args.includes("--reverse"));

  // Depth is clamped to the eza range.
  assert.ok(buildLsArgs({ tree: true, level: 99 }, opts).includes("--level=10"));
  assert.ok(buildLsArgs({ tree: true, level: 0 }, opts).includes("--level=1"));
  // Only in tree mode.
  assert.ok(!buildLsArgs({ level: 3 }, opts).some((arg) => arg.startsWith("--level")));
});

test("buildLsArgs: hidden, ignored, git status and no-default flags", () => {
  const hidden = buildLsArgs({ all: true, gitStatus: true }, opts);
  assert.ok(hidden.includes("--all"));
  assert.ok(hidden.includes("--git"));
  // Ignored entries arrive together with --all and skip the gitignore filter.
  const ignored = buildLsArgs({ ignored: true }, opts);
  assert.ok(ignored.includes("--all"));
  assert.ok(ignored.includes("--no-ignore-glob"));
  assert.ok(!ignored.includes("--git-ignore"));
  // Explicit opt-outs.
  const plain = buildLsArgs({ long: false, dirsFirst: false }, { root: ROOT, respectGitignore: false });
  assert.ok(!plain.includes("--long"));
  assert.ok(!plain.includes("--group-directories-first"));
  assert.ok(!plain.includes("--git-ignore"));
  assert.equal(plain[plain.length - 1], ROOT);
});

test("formatLs caps entries with a footer", () => {
  const listing = ["a/", "b.ts", "c.md", "d.json", ""].join("\n");
  assert.equal(formatLs(listing, { maxEntries: 10, maxBytes: 10_000 }), "a/\nb.ts\nc.md\nd.json");
  assert.equal(
    formatLs(listing, { maxEntries: 2, maxBytes: 10_000 }),
    "a/\nb.ts\n… 2 more entries (limit 2)",
  );
});

test("formatLs truncates by bytes and handles empty output", () => {
  const long = Array.from({ length: 50 }, (_, index) => `/work/repo/very-long-entry-name-${index}`).join("\n");
  const cut = formatLs(long, { maxEntries: 100, maxBytes: 100 });
  assert.match(cut, /output truncated to 100 bytes$/);
  assert.equal(formatLs("", { maxEntries: 10, maxBytes: 100 }), "");
  assert.equal(formatLs("\n\n", { maxEntries: 10, maxBytes: 100 }), "");
});
