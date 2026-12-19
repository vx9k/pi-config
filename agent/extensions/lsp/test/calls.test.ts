import assert from "node:assert/strict";
import { test } from "node:test";
import {
  dedupeCallEdges,
  formatCallHierarchy,
  parseCallEdges,
  parseCallHierarchyItem,
  parseCallHierarchyItems,
  type CallEdge,
  type CallHierarchyItemLike,
} from "../calls.ts";

const range = { start: { line: 3, character: 4 }, end: { line: 3, character: 8 } };
const item: CallHierarchyItemLike = {
  name: "main",
  kind: 12,
  uri: "file:///work/src/main.rs",
  range,
  selectionRange: range,
};

const edge: CallEdge = {
  name: "caller",
  uri: "file:///work/src/a.rs",
  line: 10,
  character: 2,
  ranges: [range],
  detail: "fn caller()",
};

test("call hierarchy items and edges parse defensively", () => {
  assert.deepEqual(parseCallHierarchyItem({ ...item }), item);
  assert.equal(parseCallHierarchyItem({ name: "x" }), undefined);
  assert.equal(parseCallHierarchyItems([item, null, { name: "bad" }]).length, 1);
  const incoming = parseCallEdges(
    [
      { from: { ...item, name: "caller" }, fromRanges: [range] },
      { from: { ...item, name: "caller" }, fromRanges: [range] },
      { to: { ...item, name: "wrong-field" }, fromRanges: [] },
    ],
    "incoming",
  );
  assert.equal(incoming.length, 2);
  const firstIncoming = incoming[0];
  assert.ok(firstIncoming);
  assert.equal(firstIncoming.name, "caller");
  assert.equal(firstIncoming.line, 3);
  const outgoing = parseCallEdges([{ to: { ...item, name: "callee" }, fromRanges: [] }], "outgoing");
  const firstOutgoing = outgoing[0];
  assert.ok(firstOutgoing);
  assert.equal(firstOutgoing.name, "callee");
  assert.equal(firstOutgoing.line, 3);
  assert.equal(dedupeCallEdges([edge, edge]).length, 1);
});

test("call hierarchy formatting is compact and capped", () => {
  const incoming = formatCallHierarchy("incoming", item, [edge], { baseDir: "/work" });
  assert.match(incoming, /Incoming calls for main \(src\/main\.rs:4:5\):/);
  assert.match(incoming, /- caller @ src\/a\.rs:11:3 — fn caller\(\)/);
  assert.match(formatCallHierarchy("incoming", item, [], {}), /No incoming call\(s\)\./);
  const many = Array.from({ length: 4 }, (_, index) => ({ ...edge, name: `caller${String(index)}` }));
  const capped = formatCallHierarchy("outgoing", item, many, { maxItems: 2 });
  assert.match(capped, /Outgoing calls from main/);
  assert.match(capped, /… showing 2 of 4 call\(s\)/);
});
