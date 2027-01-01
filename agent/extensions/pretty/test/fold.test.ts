import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_MAX_CONTEXT, foldContextLines } from "../fold.ts";
import { pairInlineDiffs } from "../diff-inline.ts";
import type { DisplayLine } from "../preview.ts";

const ctx = (text: string): DisplayLine => ({ kind: "ctx", text });
const add = (text: string): DisplayLine => ({ kind: "add", text });
const del = (text: string): DisplayLine => ({ kind: "del", text });
const meta = (text: string): DisplayLine => ({ kind: "meta", text });

const context = (count: number): DisplayLine[] =>
  Array.from({ length: count }, (_, index) => ctx(`line ${String(index + 1)}`));

test("a short context run is left alone", () => {
  const lines = context(DEFAULT_MAX_CONTEXT);
  assert.deepEqual(foldContextLines(lines), lines);
});

test("a long run keeps its edges and reports how much was hidden", () => {
  const out = foldContextLines([del("old"), ...context(10), add("new")], { keepEdge: 1 });
  assert.equal(out[0]?.kind, "del", "the change above the fold survives");
  assert.equal(out[1]?.text, "line 1", "first context line is kept");
  assert.equal(out[2]?.kind, "meta");
  assert.equal(out[2].text, "… 8 unchanged lines …");
  assert.equal(out[3]?.text, "line 10", "last context line is kept");
  assert.equal(out[4]?.kind, "add", "the change below the fold survives");
  assert.ok(out.length === 5, "11 lines collapsed into 5");
});

test("a run that would not shrink is not folded", () => {
  // Three context lines become keep + marker + keep, which is no saving at all.
  const lines = context(3);
  assert.deepEqual(foldContextLines(lines, { keepEdge: 1, maxContext: 0 }), lines);
});

test("the smallest foldable run saves exactly one line", () => {
  const out = foldContextLines(context(4), { keepEdge: 1, maxContext: 0 });
  assert.deepEqual(
    out.map((line) => line.text),
    ["line 1", "… 2 unchanged lines …", "line 4"],
  );
});

test("keepEdge 0 keeps only the marker", () => {
  const out = foldContextLines(context(6), { keepEdge: 0, maxContext: 0 });
  assert.deepEqual(out, [{ kind: "meta", text: "… 6 unchanged lines …" }]);
});

test("keepEdge 2 keeps two lines at each edge, and the count matches", () => {
  const out = foldContextLines(context(9), { keepEdge: 2 });
  assert.deepEqual(
    out.map((line) => line.text),
    ["line 1", "line 2", "… 5 unchanged lines …", "line 8", "line 9"],
  );
});

test("the smallest possible fold hides two lines", () => {
  const out = foldContextLines(context(4), { keepEdge: 1, maxContext: 0 });
  assert.deepEqual(
    out.map((line) => line.text),
    ["line 1", "… 2 unchanged lines …", "line 4"],
    "a fold always saves at least one line, so it never hides just one",
  );
});

test("multiple runs fold independently", () => {
  const out = foldContextLines([...context(6), add("x"), ...context(7)], { keepEdge: 1 });
  const markers = out.filter((line) => line.kind === "meta").map((line) => line.text);
  assert.deepEqual(markers, ["… 4 unchanged lines …", "… 5 unchanged lines …"]);
  assert.equal(out.filter((line) => line.kind === "add").length, 1);
});

test("non-context lines are never folded or reordered", () => {
  const lines = [meta("@@ -1 +1 @@"), add("a"), del("b"), { kind: "code" as const, text: "c", lineNumber: 9 }];
  assert.deepEqual(foldContextLines(lines), lines);
});

test("the input array is not mutated", () => {
  const lines = context(10);
  const snapshot = lines.map((line) => line.text);
  foldContextLines(lines);
  assert.deepEqual(
    lines.map((line) => line.text),
    snapshot,
  );
});

test("no context lines at all is a no-op", () => {
  assert.deepEqual(foldContextLines([]), []);
});

test("folding does not break the +/- pairing it sits between", () => {
  const lines = [...context(8), del("const a = 1;"), add("const b = 1;"), ...context(8)];
  const spans = pairInlineDiffs(foldContextLines(lines));
  assert.equal(spans.size, 2, "the changed lines stay paired after the context collapse");
  const delIndex = foldContextLines(lines).findIndex((line) => line.kind === "del");
  assert.deepEqual(
    spans
      .get(delIndex)
      ?.filter((span) => span.changed)
      .map((span) => span.text),
    ["a"],
  );
});
