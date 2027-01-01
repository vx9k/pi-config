import assert from "node:assert/strict";
import { test } from "node:test";
import {
  diagnosticDelta,
  dedupeDiagnostics,
  formatCompactDiagnostics,
  formatNewProblems,
  newProblems,
  normalizeDiagnostics,
  rankDiagnostics,
  type DiagnosticEntry,
} from "../diagnostics.ts";

const range = { start: { line: 1, character: 2 }, end: { line: 1, character: 6 } };

function entry(overrides: Partial<DiagnosticEntry> = {}): DiagnosticEntry {
  return {
    uri: "file:///work/src/a.ts",
    range,
    severity: 1,
    code: "TS1",
    message: "boom",
    ...overrides,
  };
}

test("dedupe removes exact duplicates but keeps distinct codes/severities", () => {
  const duplicates = [entry(), entry(), entry({ code: "TS2" }), entry({ severity: 2 })];
  const unique = dedupeDiagnostics(duplicates);
  assert.equal(unique.length, 3);
});

test("ranking puts edited files first, then severity", () => {
  const warning = entry({ uri: "file:///work/src/edited.ts", severity: 2, message: "warn", code: "W" });
  const errorOther = entry({ uri: "file:///work/src/other.ts", severity: 1, message: "error", code: "E" });
  const infoEdited = entry({ uri: "file:///work/src/edited.ts", severity: 3, message: "info", code: "I" });
  const ranked = rankDiagnostics([errorOther, infoEdited, warning], {
    editedPaths: ["/work/src/edited.ts"],
  });
  assert.deepEqual(
    ranked.map((item) => item.code),
    ["W", "I", "E"],
  );
  const bySeverity = rankDiagnostics([infoEdited, errorOther, warning]);
  assert.deepEqual(
    bySeverity.map((item) => item.code),
    ["E", "W", "I"],
  );
});

test("delta and newProblems only report genuinely new entries", () => {
  const before = [entry({ message: "old" })];
  const after = [
    entry({ message: "old" }),
    entry({ message: "new error" }),
    entry({ message: "new warning", severity: 2, code: "W" }),
  ];
  const delta = diagnosticDelta(before, after);
  assert.equal(delta.added.length, 2);
  assert.equal(delta.removed.length, 0);
  assert.deepEqual(
    newProblems(before, after).map((item) => item.message),
    ["new error", "new warning"],
  );
  assert.deepEqual(
    newProblems(before, after, [1]).map((item) => item.message),
    ["new error"],
  );
  const removed = diagnosticDelta(after, before);
  assert.equal(removed.removed.length, 2);
  assert.equal(removed.added.length, 0);
});

test("compact output is relative, ranked, bounded and never silent about truncation", () => {
  const entries = Array.from({ length: 5 }, (_, index) =>
    entry({
      message: `problem ${String(index)}`,
      range: { start: { line: index, character: 0 }, end: { line: index, character: 1 } },
    }),
  );
  const output = formatCompactDiagnostics(entries, { maxItems: 3, baseDir: "/work" });
  assert.match(output, /src\/a\.ts:1:1 error \[TS1\]: problem 0/);
  assert.match(output, /… showing 3 of 5 diagnostic\(s\)/);
  assert.match(output, /5 error\(s\), 0 warning\(s\)/);
  assert.equal(formatCompactDiagnostics([], {}), "No diagnostics.");
  const newOutput = formatNewProblems(entries, { maxItems: 2, baseDir: "/work" });
  assert.match(newOutput, /… 3 more/);
});

test("normalization drops malformed server entries", () => {
  const normalized = normalizeDiagnostics("file:///a.ts", [
    { range, severity: 1, message: "ok", code: 42 },
    { range, message: "no code" },
    { range: {}, message: "bad range" },
    { message: "no range" },
    "junk",
    { range, severity: 9, message: "high severity" },
  ]);
  assert.equal(normalized.length, 3);
  assert.equal(normalized[0]?.code, 42);
  assert.equal(normalized[1]?.severity, 1);
  assert.equal(normalized[2]?.severity, 9);
  assert.equal(
    normalized.every((item) => item.uri === "file:///a.ts"),
    true,
  );
});
