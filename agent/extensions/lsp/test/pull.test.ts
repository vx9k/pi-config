import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePullReport, supportsPullDiagnostics } from "../pull.ts";

const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };

test("pull support is detected from the advertised capability", () => {
  assert.equal(supportsPullDiagnostics({ diagnosticProvider: { interFileDependencies: true } }), true);
  assert.equal(supportsPullDiagnostics({ diagnosticProvider: undefined }), false);
  assert.equal(supportsPullDiagnostics({}), false);
});

test("pull reports parse full, unchanged and related documents", () => {
  const full = parsePullReport({
    kind: "full",
    resultId: "r1",
    items: [{ range, severity: 1, message: "bad" }],
    relatedDocuments: {
      "file:///related.ts": { kind: "full", items: [{ range, message: "related" }] },
      "file:///unchanged.ts": { kind: "unchanged", resultId: "r2" },
      "file:///broken.ts": { items: "nope" },
    },
  });
  assert.ok(full);
  assert.equal(full.kind, "full");
  assert.equal(full.items.length, 1);
  assert.equal(full.resultId, "r1");
  assert.equal(full.related.length, 2);
  assert.equal(full.related[1]?.kind, "unchanged");
  const unchanged = parsePullReport({ kind: "unchanged", resultId: "r3" });
  assert.deepEqual(unchanged, { kind: "unchanged", items: [], resultId: "r3", related: [] });
  assert.equal(parsePullReport({ kind: "weird" }), undefined);
  assert.equal(parsePullReport(null), undefined);
});
