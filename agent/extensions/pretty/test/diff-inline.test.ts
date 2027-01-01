import assert from "node:assert/strict";
import test from "node:test";

import { pairInlineDiffs } from "../diff-inline.ts";
import type { DisplayLine } from "../preview.ts";

const code = (text: string): DisplayLine => ({ kind: "code", text });
const add = (text: string): DisplayLine => ({ kind: "add", text });
const del = (text: string): DisplayLine => ({ kind: "del", text });
const meta = (text: string): DisplayLine => ({ kind: "meta", text });

function changedSigns(spans: readonly { text: string; changed: boolean }[]): string[] {
  return spans.filter((span) => span.changed).map((span) => span.text);
}

test("an equal-length pair is emphasized token by token", () => {
  const spans = pairInlineDiffs([del("const a = 1;"), add("const b = 1;")]);
  assert.deepEqual(changedSigns(spans.get(0) ?? []), ["a"]);
  assert.deepEqual(changedSigns(spans.get(1) ?? []), ["b"]);
});

test("spans always reassemble the rendered line", () => {
  const lines = [del("foo(bar, baz)"), add("foo(qux, baz)")];
  const spans = pairInlineDiffs(lines);
  for (const [index, list] of spans) {
    assert.equal(list.map((span) => span.text).join(""), lines[index]?.text ?? "");
  }
});

test("a run longer than its counterpart emphasizes only the paired lines", () => {
  const spans = pairInlineDiffs([del("a = 1"), del("b = 2"), add("a = 1")]);
  assert.equal(spans.has(0), true, "first removal is paired");
  assert.equal(spans.has(1), false, "the unpaired removal stays a solid line");
  assert.equal(spans.has(2), true);
});

test("add-then-del order pairs the same way", () => {
  const spans = pairInlineDiffs([add("let x = 2"), del("let x = 1")]);
  assert.deepEqual(changedSigns(spans.get(0) ?? []), ["2"]);
  assert.deepEqual(changedSigns(spans.get(1) ?? []), ["1"]);
});

test("runs separated by context are not paired with each other", () => {
  const spans = pairInlineDiffs([del("old"), code("unchanged"), add("new")]);
  assert.equal(spans.size, 0, "a context line breaks the pair");
});

test("code and meta lines never receive spans", () => {
  const spans = pairInlineDiffs([del("x"), add("y"), meta("@@ -1 +1 @@"), code("z")]);
  assert.deepEqual([...spans.keys()], [0, 1]);
});

test("oversized lines are skipped instead of double-painted", () => {
  const long = "a.".repeat(40);
  const spans = pairInlineDiffs([del(long), add(long + "b")], 8);
  assert.equal(spans.size, 0, "truncated diffs keep the solid add/del rendering");
});

test("an empty diff list produces no spans", () => {
  assert.equal(pairInlineDiffs([]).size, 0);
});
