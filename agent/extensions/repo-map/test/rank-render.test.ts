import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileSummary } from "../cache.ts";
import { rankRepoMap, resolveImports } from "../rank.ts";
import { renderRepoMap } from "../render.ts";

function summary(path: string, symbols: string[], imports: string[] = []): FileSummary {
  return {
    path,
    mtimeMs: 1,
    size: 1,
    imports,
    refs: Object.fromEntries(symbols.map((name) => [name, 3])),
    symbols: symbols.map((name, index) => ({
      name,
      kind: "function",
      line: index + 1,
      signature: `export function ${name}()`,
      exported: true,
    })),
  };
}

test("import ranking favors depended-on files and resolves relative imports", () => {
  const files = [
    summary("src/core.ts", ["core"]),
    summary("src/a.ts", ["a"], ["./core"]),
    summary("src/b.ts", ["b"], ["./core"]),
    summary("src/c.ts", ["c"], ["./b"]),
    summary("src/leaf.ts", ["leaf"], ["./a", "./b"]),
  ];
  const edges = resolveImports(new Map(files.map((file) => [file.path, file])));
  assert.deepEqual(edges.get("src/leaf.ts"), ["src/a.ts", "src/b.ts"]);
  const ranked = rankRepoMap(files);
  assert.equal(ranked[0]?.summary.path, "src/core.ts");
  assert.ok(
    ranked.findIndex((file) => file.summary.path === "src/core.ts") <
      ranked.findIndex((file) => file.summary.path === "src/leaf.ts"),
  );
});

test("changed, recent and focus paths boost ranking deterministically", () => {
  const files = [
    summary("src/core.ts", ["core"]),
    summary("docs/readme.ts", ["docs"]),
    summary("src/feature.ts", ["feature"]),
  ];
  const focused = rankRepoMap(files, {
    changedFiles: ["docs/readme.ts"],
    recentFiles: ["src/feature.ts"],
    focusPaths: ["src/feature.ts"],
    focusText: "please change feature in src/feature.ts",
  });
  assert.equal(focused[0]?.summary.path, "src/feature.ts");
  const again = rankRepoMap(files, {
    changedFiles: ["docs/readme.ts"],
    recentFiles: ["src/feature.ts"],
    focusPaths: ["src/feature.ts"],
    focusText: "please change feature in src/feature.ts",
  });
  assert.deepEqual(
    again.map((file) => file.summary.path),
    focused.map((file) => file.summary.path),
    "ranking is deterministic",
  );
});

test("renderer respects the token budget and never includes bodies", () => {
  const files = [
    summary("src/core.ts", ["core", "helper"]),
    summary("src/other.ts", ["other"]),
    summary("src/third.ts", ["third", "fourth"]),
  ];
  const ranked = rankRepoMap(files);
  const rendered = renderRepoMap(ranked, { tokenBudget: 50 });
  assert.ok(rendered.estimatedTokens <= 50, `budget exceeded: ${rendered.estimatedTokens}`);
  assert.match(rendered.text, /signatures only/);
  assert.match(rendered.text, /src\/core\.ts/);
  assert.equal(rendered.text.includes("return"), false);
  assert.equal(rendered.truncated, true);
  const full = renderRepoMap(ranked, { tokenBudget: 1500 });
  assert.equal(full.truncated, false);
  assert.equal(full.files, 3);
  const tiny = renderRepoMap(ranked, { tokenBudget: 10 });
  assert.ok(tiny.estimatedTokens <= 60, "minimum budget still bounded");
  const empty = renderRepoMap([], { tokenBudget: 100 });
  assert.match(empty.text, /No supported source files/);
});
