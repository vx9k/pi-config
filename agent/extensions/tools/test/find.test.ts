import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildFindArgs,
  formatFind,
  fuzzyRank,
  fuzzyScore,
  parsePathList,
  shellQuote,
} from "../find.ts";

const ROOT = "/work/repo";
const opts = { root: ROOT, respectGitignore: true };

test("buildFindArgs: defaults emit NUL-separated paths from the root", () => {
  assert.deepEqual(buildFindArgs({}, opts), ["--color=never", "--print0", ".", ROOT]);
});

test("buildFindArgs: glob, type, extension, depth, size, mtime, excludes", () => {
  const args = buildFindArgs(
    {
      pattern: "**/*.ts",
      type: "file",
      extension: ["ts", "tsx"],
      maxDepth: 4,
      minSize: "+1M",
      changedWithin: "2d",
      exclude: [".git", "node_modules"],
      hidden: true,
      follow: true,
    },
    opts,
  );
  for (const pair of [
    ["--type", "file"],
    ["--max-depth", "4"],
    ["--size", "+1M"],
    ["--changed-within", "2d"],
  ]) {
    const [flag, value] = pair;
    const index = args.indexOf(flag!);
    assert.ok(index >= 0, flag);
    assert.equal(args[index + 1], value, `${flag} ${value}`);
  }
  const joined = args.join(" ");
  assert.ok(joined.includes("--glob **/*.ts " + ROOT), "glob pattern then root");
  assert.ok(joined.includes("--extension ts --extension tsx"), "extension repeats");
  assert.ok(joined.includes("--exclude .git --exclude node_modules"), "excludes repeat");
  assert.ok(args.includes("--hidden"));
  assert.ok(args.includes("--follow"));
  assert.equal(args[args.length - 1], ROOT);
});

test("buildFindArgs: nul:false for fzf pipelines, no-ignore when disabled", () => {
  const args = buildFindArgs({}, { root: ROOT, respectGitignore: false, nul: false });
  assert.ok(!args.includes("--print0"));
  assert.ok(args.includes("--no-ignore"));
});

test("parsePathList handles NUL and newline output", () => {
  assert.deepEqual(parsePathList("/a.ts\0/b.ts\0"), ["/a.ts", "/b.ts"]);
  assert.deepEqual(parsePathList("/a.ts\n /b.ts \n\n"), ["/a.ts", "/b.ts"]);
  assert.deepEqual(parsePathList(""), []);
});

test("fuzzyScore rewards boundary starts and consecutive runs", () => {
  assert.equal(fuzzyScore("", "anything"), 0);
  assert.equal(fuzzyScore("zzz", "abc.ts"), -1);
  // Boundary match beats scattered match.
  assert.ok(fuzzyScore("app", "src/app.ts") > fuzzyScore("app", "src/xaXpXp.ts"));
  // Consecutive beats gapped when boundaries are equal.
  assert.ok(fuzzyScore("abc", "xabc.ts") > fuzzyScore("abc", "xaxbxc.ts"));
  // Shorter paths win ties.
  assert.ok(fuzzyScore("foo", "foo.ts") > fuzzyScore("foo", "deep/nested/foo.ts"));
});

test("fuzzyRank filters, sorts and caps", () => {
  const paths = ["src/app.ts", "src/applications.tsx", "docs/readme.md", "test/app.test.ts"];
  const ranked = fuzzyRank(paths, "app", 2);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0], "src/app.ts");
  // Non-matches are dropped entirely.
  assert.deepEqual(fuzzyRank(paths, "zzz", 10), []);
  // Empty query keeps the original order up to the limit.
  assert.deepEqual(fuzzyRank(paths, "  ", 2), ["src/app.ts", "src/applications.tsx"]);
});

test("shellQuote quotes only what needs it", () => {
  assert.equal(shellQuote("/nix/store/x/rg"), "/nix/store/x/rg");
  assert.equal(shellQuote("--glob=**/*.ts"), "'--glob=**/*.ts'");
  assert.equal(shellQuote("a b"), "'a b'");
  assert.equal(shellQuote("it's"), `'it'\\''s'`);
  assert.equal(shellQuote(""), "''");
});

test("formatFind caps and truncates", () => {
  assert.equal(
    formatFind(["/work/repo/a.ts", "/work/repo/b.ts"], {
      maxResults: 10,
      maxBytes: 10_000,
      formatPath: (p) => p.replace("/work/repo/", ""),
    }),
    "a.ts\nb.ts",
  );
  const capped = formatFind(["/a", "/b", "/c"], { maxResults: 2, maxBytes: 10_000 });
  assert.equal(capped, "/a\n/b\n… 1 more paths (limit 2)");
  const truncated = formatFind(["/" + "x".repeat(200), "/y"], { maxResults: 10, maxBytes: 50 });
  assert.match(truncated, /output truncated to 50 bytes$/);
});
