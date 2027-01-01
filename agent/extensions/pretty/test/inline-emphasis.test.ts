import assert from "node:assert/strict";
import test from "node:test";

import { changedRanges, emphasizePainted, type ColumnOps } from "../inline-emphasis.ts";
import type { InlineSpan } from "../../shared/highlight.ts";

const span = (text: string, changed: boolean): InlineSpan => ({ text, changed });

/**
 * A miniature stand-in for pi-tui: `<c>`-style markers are zero-width, every
 * other character is one column. `slice` keeps markers whole, like the real one
 * keeps escape sequences whole.
 */
const MARKER = /^(?:<\/?[a-z]*>)/u;

const chars = (text: string): readonly string[] => Array.from(text);
const stripMarkers = (text: string): string => text.replace(/<\/?[a-z]*>/gu, "");

const ops: ColumnOps = {
  width: (text) => chars(stripMarkers(text)).length,
  slice: (painted, start, length) => {
    let column = 0;
    let out = "";
    let openMarkers = "";
    let index = 0;
    while (index < painted.length) {
      const rest = painted.slice(index);
      const marker = MARKER.exec(rest)?.[0];
      if (marker !== undefined) {
        openMarkers += marker;
        index += marker.length;
        continue;
      }
      const char = chars(rest)[0] ?? "";
      const charWidth = chars(stripMarkers(char)).length;
      if (column >= start && column < start + length) out += char;
      column += charWidth;
      index += char.length;
    }
    return openMarkers + out;
  },
};

const wrap = (text: string): string => "<inv>" + text + "<off>";

test("changed spans become column ranges and unchanged spans do not", () => {
  const ranges = changedRanges([span("const ", false), span("a", true), span(" = 1;", false)], (text) =>
    ops.width(text),
  );
  assert.deepEqual(ranges, [{ start: 6, end: 7 }]);
});

test("adjacent changed spans merge into one range", () => {
  const ranges = changedRanges([span("a", true), span("b", true), span("c", false)], (text) => ops.width(text));
  assert.deepEqual(ranges, [{ start: 0, end: 2 }], "one change must not open and close inverse twice");
});

test("separated changed spans stay separate", () => {
  const ranges = changedRanges([span("a", true), span(" ", false), span("b", true)], (text) => ops.width(text));
  assert.deepEqual(ranges, [
    { start: 0, end: 1 },
    { start: 2, end: 3 },
  ]);
});

test("all-unchanged and empty inputs produce no ranges", () => {
  assert.deepEqual(
    changedRanges([], (text) => ops.width(text)),
    [],
  );
  assert.deepEqual(
    changedRanges([span("same", false)], (text) => ops.width(text)),
    [],
  );
  assert.deepEqual(
    changedRanges([span("", true)], (text) => ops.width(text)),
    [],
    "a zero-width span has no columns to mark",
  );
});

test("wide characters advance columns by their display width, not by code unit", () => {
  const wide: ColumnOps = { ...ops, width: (text) => text.length };
  const ranges = changedRanges([span("日本", false), span("語", true)], (text) => chars(text).length);
  assert.deepEqual(ranges, [{ start: 2, end: 3 }], "columns follow the display width of the CJK text");
  assert.equal(wide.width("a"), 1);
});

test("no ranges leaves the painted line untouched", () => {
  const painted = "<k>const</> a = 1;";
  assert.equal(emphasizePainted(painted, [], wrap, ops), painted);
});

test("only the changed columns are wrapped, the rest is passed through", () => {
  const painted = "<k>const</> <v>a</> = <n>1</>;";
  const out = emphasizePainted(painted, [{ start: 6, end: 7 }], wrap, ops);
  const wrapped = [...out.matchAll(/<inv>(.*?)<off>/gu)].map((match) => (match[1] ?? "").replace(/<\/?[a-z]*>/gu, ""));
  assert.deepEqual(wrapped, ["a"], "exactly the changed visible text is wrapped");
  assert.equal(ops.width(out), ops.width(painted), "visible width is preserved");
});

test("every visible character survives exactly once", () => {
  const painted = '<k>let</> x = <s>"hi"</>;';
  const ranges = [{ start: 4, end: 5 }];
  const out = emphasizePainted(painted, ranges, wrap, ops);
  const strip = stripMarkers;
  assert.equal(strip(out), strip(painted));
});

test("ranges beyond the line are clamped instead of truncated", () => {
  const painted = "abc";
  const out = emphasizePainted(painted, [{ start: 1, end: 99 }], wrap, ops);
  assert.equal(out, "a<inv>bc<off>");
});

test("overlapping and out-of-order ranges never duplicate text", () => {
  const painted = "abcdef";
  const out = emphasizePainted(
    painted,
    [
      { start: 0, end: 3 },
      { start: 2, end: 4 },
    ],
    wrap,
    ops,
  );
  assert.equal(out, "<inv>abc<off><inv>d<off>ef", "the overlap is consumed once, in order");
  assert.equal(ops.width(out), 6);
});

test("an empty painted line is returned as is", () => {
  assert.equal(emphasizePainted("", [{ start: 0, end: 1 }], wrap, ops), "");
});

test("emphasis at the very start and very end stays balanced", () => {
  const out = emphasizePainted(
    "abc",
    [
      { start: 0, end: 1 },
      { start: 2, end: 3 },
    ],
    wrap,
    ops,
  );
  assert.equal(out, "<inv>a<off>b<inv>c<off>");
});
