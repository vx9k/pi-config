import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatCodeActions,
  formatCompletions,
  formatDiagnostics,
  formatHover,
  formatLocations,
  formatSymbols,
} from "../format.ts";

const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } };

test("formatDiagnostics sorts, summarizes and caps", () => {
  const out = formatDiagnostics(
    [
      { uri: "file:///p/b.ts", range, severity: 1, code: "E1", message: "bad", source: "ts" },
      { uri: "file:///p/a.ts", range, severity: 2, message: "warn" },
    ],
    10,
  );
  assert.match(out, /\/p\/a\.ts:1:1 warning: warn/);
  assert.match(out, /\/p\/b\.ts:1:1 error \[E1\] \(ts\): bad/);
  assert.match(out, /1 error\(s\), 1 warning\(s\)/);
  assert.equal(formatDiagnostics([]), "No diagnostics.");
});

test("formatHover, locations, symbols and completions", () => {
  assert.equal(formatHover(null), "No hover information.");
  assert.match(formatHover({ contents: { kind: "markdown", value: "```ts\nconst x: number\n```" } }), /const x: number/);
  assert.match(
    formatLocations([{ uri: "file:///p/a.ts", range: { start: { line: 2, character: 4 }, end: { line: 2, character: 8 } } }]),
    /\/p\/a\.ts:3:5/,
  );
  const symbols = formatSymbols([
    {
      name: "foo",
      kind: 12,
      detail: "(x: number)",
      children: [{ name: "bar", kind: 13, location: { uri: "file:///p/a.ts", range } }],
    },
  ]);
  assert.match(symbols, /foo \[Function\] — \(x: number\)/);
  assert.match(symbols, / {2}bar \[Variable\] \/p\/a\.ts:1:1/);
  assert.match(formatCompletions([{ label: "alpha", detail: "string" }, { label: "beta" }]), /- alpha — string/);
  assert.match(formatCodeActions([{ title: "Fix", kind: "quickfix", isPreferred: true }]), /1\. Fix \(quickfix\) \[preferred\]/);
});
