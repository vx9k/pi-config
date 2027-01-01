import assert from "node:assert/strict";
import { test } from "node:test";
import { DocumentTracker } from "../documents.ts";

test("document tracker emits open/change/save exactly once per state", () => {
  const tracker = new DocumentTracker();
  const uri = "file:///a.ts";
  const opened = tracker.sync(uri, "const a = 1;\n", "typescript");
  assert.deepEqual(opened, { kind: "open", uri, version: 1, text: "const a = 1;\n", languageId: "typescript" });
  assert.equal(tracker.sync(uri, "const a = 1;\n", "typescript"), undefined);
  const changed = tracker.sync(uri, "const a = 2;\n", "typescript");
  assert.ok(changed);
  assert.equal(changed.kind, "change");
  assert.equal(changed.version, 2);
  const saved = tracker.save(uri);
  assert.ok(saved);
  assert.equal(saved.kind, "save");
  assert.equal(saved.version, 2);
  assert.equal(tracker.save(uri), undefined);
  const languageChanged = tracker.sync(uri, "const a = 2;\n", "typescriptreact");
  assert.ok(languageChanged);
  assert.equal(languageChanged.kind, "change");
  assert.equal(languageChanged.version, 3);
  assert.equal(tracker.save(uri)?.version, 3);
});

test("closing and reopening restarts versions, close reports whether it existed", () => {
  const tracker = new DocumentTracker();
  const uri = "file:///a.ts";
  tracker.sync(uri, "x", "typescript");
  tracker.sync(uri, "y", "typescript");
  assert.equal(tracker.get(uri)?.version, 2);
  assert.equal(tracker.close(uri), true);
  assert.equal(tracker.close(uri), false);
  assert.equal(tracker.get(uri), undefined);
  assert.equal(tracker.sync(uri, "z", "typescript")?.version, 1);
  assert.equal(tracker.entries().length, 1);
  const snapshot = tracker.get(uri);
  assert.ok(snapshot);
  snapshot.version = 99;
  assert.equal(tracker.get(uri)?.version, 1, "get returns a copy");
  tracker.clear();
  assert.equal(tracker.size, 0);
});

test("save without a document and without a change is a no-op", () => {
  const tracker = new DocumentTracker();
  assert.equal(tracker.save("file:///missing.ts"), undefined);
  tracker.sync("file:///a.ts", "x", "typescript");
  assert.equal(tracker.save("file:///a.ts")?.version, 1);
  assert.equal(tracker.save("file:///a.ts"), undefined);
});
