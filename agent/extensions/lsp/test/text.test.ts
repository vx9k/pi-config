import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyTextEdits,
  documentRange,
  isLspTextEdit,
  offsetToPosition,
  pathToUri,
  positionToOffset,
  toLspPosition,
  uriToPath,
} from "../text.ts";

test("position/offset conversion handles lines and UTF-16 characters", () => {
  const text = "const a = 1;\nconst b = '😀';\n";
  assert.equal(positionToOffset(text, { line: 0, character: 0 }), 0);
  assert.equal(positionToOffset(text, { line: 1, character: 6 }), text.indexOf("const b") + 6);
  assert.equal(positionToOffset(text, { line: 1, character: 999 }), text.indexOf("\n", text.indexOf("const b")));
  assert.equal(positionToOffset(text, { line: 99, character: 0 }), text.length);
  const offset = text.indexOf("b =");
  const pos = offsetToPosition(text, offset);
  assert.equal(pos.line, 1);
  assert.equal(positionToOffset(text, pos), offset);
  assert.deepEqual(toLspPosition(text, 2, 7), { line: 1, character: 6 });
  assert.deepEqual(toLspPosition(text, 0, 0), { line: 0, character: 0 });
  assert.deepEqual(documentRange("a\r\nb\r\n"), {
    start: { line: 0, character: 0 },
    end: { line: 2, character: 0 },
  });
});

test("applyTextEdits handles multiple descending edits", () => {
  const text = "hello world\nsecond line\n";
  const result = applyTextEdits(text, [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "hi" },
    { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 6 } }, newText: "2nd" },
  ]);
  assert.equal(result.applied, 2);
  assert.equal(result.text, "hi world\n2nd line\n");
  assert.throws(
    () =>
      applyTextEdits(text, [
        { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } }, newText: "a" },
        { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 8 } }, newText: "b" },
      ]),
    /Overlapping/,
  );
});

test("file URI conversion round-trips", () => {
  const path = "/home/user/project/a b.ts";
  const uri = pathToUri(path);
  assert.match(uri, /^file:\/\//);
  assert.equal(uriToPath(uri), path);
  assert.throws(() => uriToPath("https://example.com/x"), /non-file URI/);
});

test("isLspTextEdit accepts well-formed edits and rejects malformed server data", () => {
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } };
  assert.equal(isLspTextEdit({ range, newText: "foo" }), true);
  assert.equal(isLspTextEdit({ range, newText: 42 }), false);
  assert.equal(isLspTextEdit({ range: { start: { line: 0 } }, newText: "x" }), false);
  assert.equal(isLspTextEdit({ newText: "x" }), false);
  assert.equal(isLspTextEdit(null), false);
  assert.equal(isLspTextEdit("edit"), false);
});
