import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatCodeActions,
  formatCompletions,
  formatDiagnostics,
  formatHover,
  formatInlayHints,
  formatLocations,
  formatSignatureHelp,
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
  assert.match(
    formatHover({ contents: { kind: "markdown", value: "```ts\nconst x: number\n```" } }),
    /const x: number/,
  );
  assert.match(
    formatLocations([
      { uri: "file:///p/a.ts", range: { start: { line: 2, character: 4 }, end: { line: 2, character: 8 } } },
    ]),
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
  assert.match(
    formatCodeActions([{ title: "Fix", kind: "quickfix", isPreferred: true }]),
    /1\. Fix \(quickfix\) \[preferred\]/,
  );
});

test("formatInlayHints and formatSignatureHelp handle server payloads", () => {
  const hints = formatInlayHints([
    { position: { line: 1, character: 4 }, label: ": u32" },
    {
      position: { line: 0, character: 2 },
      label: [{ value: "x", location: { uri: "file:///p/a.zig" } }, { value: ": i32" }],
    },
  ]);
  assert.match(hints, /1:3 x: i32/);
  assert.match(hints, /2:5 : u32/);
  assert.equal(formatInlayHints([]), "No inlay hints.");

  const help = formatSignatureHelp({
    activeSignature: 0,
    activeParameter: 1,
    signatures: [
      {
        label: "fn add(a: i32, b: i32) i32",
        documentation: { value: "Adds numbers." },
        parameters: [{ label: "a: i32" }, { label: "b: i32", documentation: "second" }],
      },
    ],
  });
  assert.match(help, /fn add/);
  assert.match(help, /Adds numbers/);
  assert.match(help, /→ b: i32 — second/);
  assert.equal(formatSignatureHelp(null), "No signature help.");
});

test("truncation metadata is explicit for every capped list", () => {
  const locs = Array.from({ length: 5 }, () => ({
    uri: "file:///p/a.ts",
    range,
  }));
  assert.match(formatLocations(locs, 2), /… showing 2 of 5 location\(s\)/);
  const symbols = Array.from({ length: 5 }, () => ({ name: "s", kind: 12 }));
  assert.match(formatSymbols(symbols, 2), /… showing 2 of 5 symbol\(s\)/);
  assert.match(formatCompletions([{ label: "a" }, { label: "b" }], 1), /… showing 1 of 2 completion\(s\)/);
  assert.match(
    formatInlayHints(
      [
        { position: { line: 0, character: 0 }, label: ": i32" },
        { position: { line: 1, character: 0 }, label: ": u32" },
      ],
      1,
    ),
    /… showing 1 of 2 inlay hint\(s\)/,
  );
});
