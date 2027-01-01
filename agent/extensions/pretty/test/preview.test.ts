import assert from "node:assert/strict";
import { test } from "node:test";
import {
  displayPath,
  formatElapsed,
  previewDisplayLines,
  previewFromArgs,
  scalarText,
  summarizeToolCall,
  updatePreview,
  withPreviewPhase,
} from "../preview.ts";

test("previewFromArgs extracts write and edit arguments", () => {
  const write = previewFromArgs("id1", "write", { path: "src/a.ts", content: "const a = 1;\n" });
  assert.ok(write);
  assert.equal(write.toolName, "write");
  assert.equal(write.path, "src/a.ts");
  assert.equal(write.content, "const a = 1;\n");

  const edit = previewFromArgs("id2", "edit", {
    path: "src/b.ts",
    edits: [
      { oldText: "old", newText: "new" },
      { oldText: "x", newText: "" },
    ],
  });
  assert.ok(edit);
  assert.equal(edit.toolName, "edit");
  assert.equal(edit.edits.length, 2);
  assert.equal(edit.edits[0]?.newText, "new");

  assert.equal(previewFromArgs("id3", "read", { path: "x" }), undefined);
});

test("write preview follows tail while streaming and shows head when done", () => {
  const preview = previewFromArgs("id", "write", {
    path: "a.txt",
    content: Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n"),
  });
  assert.ok(preview);
  const streaming = previewDisplayLines(preview, 4);
  assert.equal(streaming.lines.length, 4);
  assert.equal(streaming.lines[0]?.lineNumber, 9);
  assert.match(streaming.info, /12 lines/);
  assert.match(streaming.info, /lines 9-12/);

  const done = withPreviewPhase(preview, "id", "done");
  const finished = previewDisplayLines(done, 4);
  assert.equal(finished.lines[0]?.lineNumber, 1);
  assert.equal(finished.lines[0].text, "line 1");
});

test("edit preview renders old/new lines then final diff", () => {
  const preview = previewFromArgs("id", "edit", {
    path: "a.ts",
    edits: [{ oldText: "a\nb", newText: "a\nc" }],
  });
  assert.ok(preview);
  const live = previewDisplayLines(preview, 10);
  assert.deepEqual(
    live.lines.map((l) => l.kind),
    ["del", "del", "add", "add"],
  );
  assert.equal(live.lines[2]?.text, "a");
  assert.equal(live.lines[3]?.text, "c");

  const done = withPreviewPhase(preview, "id", "done", { diff: "@@ -1,2 +1,2 @@\n a\n-b\n+c" });
  const final = previewDisplayLines(done, 10);
  assert.deepEqual(
    final.lines.map((l) => l.kind),
    ["meta", "ctx", "del", "add"],
  );
  assert.equal(final.lines[3]?.text, "c");
});

test("updatePreview ignores unrelated tool calls", () => {
  const write = previewFromArgs("id1", "write", { path: "a", content: "x" });
  assert.ok(write);
  assert.equal(updatePreview(write, "id1", "read", { path: "a" }, "running")?.toolCallId, "id1");
  assert.equal(updatePreview(write, "id2", "read", { path: "a" }, "running")?.toolCallId, "id1");
  assert.equal(updatePreview(write, "id2", "write", { path: "b", content: "y" }, "streaming")?.path, "b");
});

test("tool labels, paths, and elapsed formatting", () => {
  assert.equal(summarizeToolCall("write", { path: "src/x.ts" }), "src/x.ts");
  assert.equal(
    summarizeToolCall("write", { path: "/home/tester/project/src/x.ts" }, "/home/tester/project", "/home/tester"),
    "src/x.ts",
  );
  assert.equal(summarizeToolCall("bash", { command: "echo   hello\nworld" }), "echo hello world");
  assert.equal(
    summarizeToolCall("bash", { command: "cd /home/tester/project && ls" }, "/home/tester/project", "/home/tester"),
    "cd . && ls",
  );
  assert.equal(summarizeToolCall("read", { path: "a.ts", offset: 10, limit: 5 }), "a.ts @10+5");
  assert.equal(displayPath("/home/tester/project/src/a.ts", "/home/tester/project", "/home/tester"), "src/a.ts");
  assert.equal(displayPath("/home/tester/other/a.ts", "/home/tester/project", "/home/tester"), "~/other/a.ts");
  assert.equal(formatElapsed(250), "250ms");
  assert.equal(formatElapsed(1250), "1.3s");
  assert.equal(formatElapsed(65_000), "1m 5s");
});

test("previewDisplayLines supports scrolling and edit stats", () => {
  const write = previewFromArgs("w", "write", {
    path: "a.txt",
    content: Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n"),
  });
  assert.ok(write);
  const scrolled = previewDisplayLines(write, 3, 4);
  assert.deepEqual(
    scrolled.lines.map((l) => l.text),
    ["line 5", "line 6", "line 7"],
  );
  assert.equal(scrolled.start, 4);
  assert.equal(scrolled.total, 10);
  assert.equal(scrolled.maxStart, 7);
  assert.equal(previewDisplayLines(write, 3, 999).start, 7);

  const edit = previewFromArgs("e", "edit", {
    path: "a.ts",
    edits: [{ oldText: "old", newText: "new" }],
  });
  assert.ok(edit);
  const live = previewDisplayLines(edit, 10);
  assert.match(live.info, /1 edit · \+1 -1/);
});

test("scalarText renders model args without [object Object]", () => {
  assert.equal(scalarText(10), "10");
  assert.equal(scalarText("5"), "5");
  assert.equal(scalarText(true), "true");
  assert.equal(scalarText({ n: 1 }), '{"n":1}');
  assert.equal(scalarText(null), "null");
  assert.equal(scalarText(undefined), "undefined");
});

test("summarizeToolCall shows read offset/limit even when the model sends strings", () => {
  const text = summarizeToolCall("read", { path: "a.ts", offset: "10", limit: 5 });
  assert.match(text, /@10\+5/);
});

test("a read of an image becomes an image preview", () => {
  const preview = previewFromArgs("id9", "read", { file_path: "assets/shot.png" });
  assert.ok(preview !== undefined);
  assert.equal(preview.toolName, "read");
  assert.equal(preview.path, "assets/shot.png");
  assert.deepEqual(preview.edits, []);
  assert.equal(preview.phase, "streaming");
});

test("a read of a text file stays out of the sidebar", () => {
  for (const path of ["src/a.ts", "README.md", "notes.txt", "icon.svg"]) {
    assert.equal(previewFromArgs("id9", "read", { file_path: path }), undefined, path);
  }
});

test("a read without a path is ignored", () => {
  assert.equal(previewFromArgs("id9", "read", {}), undefined);
  assert.equal(previewFromArgs("id9", "read", { file_path: "" }), undefined);
});

test("an image read preview has no text lines to paginate", () => {
  const preview = previewFromArgs("id9", "read", { file_path: "shot.jpeg" });
  assert.ok(preview !== undefined);
  const view = previewDisplayLines(preview, 10);
  assert.deepEqual(view.lines, [], "the thumbnail renders from the file, not from lines");
  assert.equal(view.total, 0);
  assert.equal(view.info, "image");
});

test("updating a read preview keeps its path and phase bookkeeping", () => {
  const first = previewFromArgs("id9", "read", { file_path: "shot.png" });
  const next = updatePreview(first, "id9", "read", { file_path: "shot.png" }, "done");
  assert.ok(next !== undefined);
  assert.equal(next.toolName, "read");
  assert.equal(next.phase, "done");
});
