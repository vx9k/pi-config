import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  addNote,
  formatMemoryForPrompt,
  formatNotesList,
  memoryFiles,
  readNotes,
  readMemorySnapshot,
  removeNote,
  replaceNote,
  writeNotes,
  type MemoryLimits,
} from "../memory.ts";

const limits: MemoryLimits = { maxNoteChars: 100, maxNotesPerScope: 3 };

async function withTemp(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "context-manager-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("memory file paths are project-scoped and deterministic", () => {
  const a = memoryFiles("/agent", "/home/tester/project-a");
  const b = memoryFiles("/agent", "/home/tester/project-a");
  const c = memoryFiles("/agent", "/home/tester/project-b");
  assert.equal(a.projectFile, b.projectFile);
  assert.notEqual(a.projectFile, c.projectFile);
  assert.equal(a.globalFile, c.globalFile);
  assert.match(a.projectFile, /project-home-tester-project-a-[0-9a-f]{8}\.json$/);
  // Platform-safe: join() produces `\agent\memory` on Windows.
  assert.equal(a.dir, join("/agent", "memory"));
  assert.equal(a.globalFile, join("/agent", "memory", "global.json"));
});

test("add, list, replace, and remove notes", async () => {
  await withTemp(async (dir) => {
    const file = join(dir, "notes.json");
    const first = await addNote(file, "  User prefers NixOS  ", limits, new Date("2026-01-01T00:00:00Z"));
    assert.equal(first.text, "User prefers NixOS");
    assert.equal(first.id.length, 8);
    const second = await addNote(file, "Use tabs for shell scripts", limits, new Date("2026-01-02T00:00:00Z"));

    let notes = await readNotes(file);
    assert.equal(notes.length, 2);
    assert.equal(notes[0]?.text, "User prefers NixOS");

    const replaced = await replaceNote(
      file,
      first.id.slice(0, 4),
      "User prefers NixOS unstable",
      limits,
      new Date("2026-01-03T00:00:00Z"),
    );
    assert.ok(replaced);
    assert.equal(replaced.id, first.id);
    assert.equal(replaced.text, "User prefers NixOS unstable");
    assert.equal(replaced.updatedAt, "2026-01-03T00:00:00.000Z");

    assert.equal(await replaceNote(file, "missing", "nope", limits), undefined);

    notes = await readNotes(file);
    assert.equal(notes.length, 2);
    assert.equal(notes[1]?.id, second.id);

    assert.equal(await removeNote(file, "missing"), false);
    assert.equal(await removeNote(file, second.id), true);
    notes = await readNotes(file);
    assert.equal(notes.length, 1);
  });
});

test("add validates text and capacity", async () => {
  await withTemp(async (dir) => {
    const file = join(dir, "notes.json");
    await assert.rejects(() => addNote(file, "   ", limits), /empty/);
    await assert.rejects(() => addNote(file, "x".repeat(101), limits), /too long/);
    await addNote(file, "one", limits);
    await addNote(file, "two", limits);
    await addNote(file, "three", limits);
    await assert.rejects(() => addNote(file, "four", limits), /full/);
  });
});

test("corrupt or missing files read as empty", async () => {
  await withTemp(async (dir) => {
    const file = join(dir, "broken.json");
    assert.deepEqual(await readNotes(file), []);
    await writeFile(file, "{not json", "utf8");
    assert.deepEqual(await readNotes(file), []);
    await writeNotes(file, []);
    assert.deepEqual(await readNotes(file), []);
  });
});

test("formatMemoryForPrompt combines project and global notes and respects cap", async () => {
  await withTemp(async (dir) => {
    const files = memoryFiles(dir, "/work/repo");
    await writeNotes(files.projectFile, [
      { id: "p1", text: "Project uses pnpm\nand vitest", createdAt: "t", updatedAt: "t" },
    ]);
    await writeNotes(files.globalFile, [
      { id: "g1", text: "User prefers concise answers", createdAt: "t", updatedAt: "t" },
    ]);

    const { snapshot } = await readMemorySnapshot(dir, "/work/repo");
    const formatted = formatMemoryForPrompt(snapshot, 3500);
    assert.ok(formatted);
    assert.match(formatted, /Project memory:/);
    assert.match(formatted, /\[p1\] Project uses pnpm and vitest/);
    assert.match(formatted, /Global memory:/);
    assert.match(formatted, /\[g1\] User prefers concise answers/);
    assert.match(formatNotesList(snapshot), /Project:/);

    const tiny = formatMemoryForPrompt(snapshot, 120);
    assert.ok(tiny);
    assert.ok(tiny.length <= 120);
    assert.match(tiny, /omitted/);
  });
});

test("empty memory gives undefined prompt section", () => {
  assert.equal(formatMemoryForPrompt({ global: [], project: [] }, 1000), undefined);
});
