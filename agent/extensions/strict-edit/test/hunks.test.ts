import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { executeStrict, normalizeInput } from "../execute.ts";
import { applyHunks, EditMatchError } from "../hunks.ts";
import { defaultEditIo } from "../io.ts";

test("multiple disjoint hunks apply against the original file", () => {
  const original = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
  const result = applyHunks(
    original,
    [
      { oldText: "const a = 1;", newText: "const a = 10;" },
      { oldText: "const c = 3;", newText: "const c = 30;" },
    ],
    "a.ts",
  );
  assert.equal(result.applied, 2);
  assert.equal(result.content, "const a = 10;\nconst b = 2;\nconst c = 30;\n");
});

test("ambiguous matches are rejected with candidate line context", () => {
  const original = "function a() {\n  return 1;\n}\nfunction b() {\n  return 1;\n}\n";
  assert.throws(
    () => applyHunks(original, [{ oldText: "  return 1;", newText: "  return 2;" }], "a.ts"),
    (error: unknown) => {
      assert.ok(error instanceof EditMatchError);
      assert.equal(error.reason, "ambiguous");
      assert.match(error.message, /2 occurrences/);
      assert.ok(error.candidates.length > 0);
      assert.ok(error.candidates.every((candidate) => candidate.line >= 1));
      return true;
    },
  );
});

test("missing matches report nearby lines and overlap is rejected", () => {
  const original = "alpha beta gamma\nsecond line\n";
  assert.throws(
    () => applyHunks(original, [{ oldText: "alpha delta", newText: "x" }], "a.ts"),
    (error: unknown) => {
      assert.ok(error instanceof EditMatchError);
      assert.equal(error.reason, "not_found");
      assert.match(error.message, /alpha beta gamma/);
      return true;
    },
  );
  assert.throws(
    () =>
      applyHunks(
        original,
        [
          { oldText: "alpha beta", newText: "A" },
          { oldText: "beta gamma", newText: "B" },
        ],
        "a.ts",
      ),
    (error: unknown) => error instanceof EditMatchError && error.reason === "overlap",
  );
  assert.throws(
    () => applyHunks(original, [{ oldText: "", newText: "x" }], "a.ts"),
    (error: unknown) => error instanceof EditMatchError && error.reason === "empty",
  );
});

test("CRLF line endings outside the edit are preserved", () => {
  const original = "first\r\nsecond\r\nthird\r\n";
  const result = applyHunks(original, [{ oldText: "second\nthird", newText: "SECOND\nTHIRD" }], "a.ts");
  assert.equal(result.content, "first\r\nSECOND\r\nTHIRD\r\n");
});

test("atomic execution preserves BOM, mode and leaves the file untouched on failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-strict-edit-"));
  try {
    const file = join(dir, "script.sh");
    await writeFile(file, "\uFEFF#!/bin/sh\necho one\necho two\n", "utf8");
    await chmod(file, 0o755);
    const request = {
      cwd: dir,
      path: "script.sh",
      edits: [{ oldText: "echo one", newText: "echo ONE" }],
      toolCallId: "t1",
      io: defaultEditIo,
    };
    const result = await executeStrict(request, defaultEditIo);
    assert.match(result.content[0]?.text ?? "", /Successfully replaced 1 block/);
    const written = await readFile(file, "utf8");
    assert.equal(written.startsWith("\uFEFF"), true);
    assert.equal(written.includes("echo ONE"), true);
    const info = await import("node:fs/promises").then(async (fs) => await fs.stat(file));
    assert.equal(info.mode & 0o777, 0o755);

    await assert.rejects(
      async () =>
        await executeStrict(
          {
            ...request,
            edits: [
              { oldText: "echo ONE", newText: "echo A" },
              { oldText: "echo two", newText: "echo B" },
              { oldText: "missing line", newText: "boom" },
            ],
          },
          defaultEditIo,
        ),
      EditMatchError,
    );
    assert.equal(await readFile(file, "utf8"), written, "failed hunk leaves the file completely untouched");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("input normalization accepts legacy and JSON-string edits", () => {
  assert.deepEqual(normalizeInput({ path: "a.ts", edits: { oldText: "a", newText: "b" } }), {
    path: "a.ts",
    edits: [{ oldText: "a", newText: "b" }],
  });
  assert.deepEqual(normalizeInput({ path: "a.ts", oldText: "a", newText: "b" }), {
    path: "a.ts",
    edits: [{ oldText: "a", newText: "b" }],
  });
  assert.deepEqual(normalizeInput({ path: "a.ts", edits: '[{"oldText":"a","newText":"b"}]' }), {
    path: "a.ts",
    edits: [{ oldText: "a", newText: "b" }],
  });
  assert.throws(() => normalizeInput({ path: "a.ts", edits: [] }));
});
