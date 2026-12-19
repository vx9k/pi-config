import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatProjectDiagnostics,
  isLikelyTestFile,
  parseDiagnostics,
  parseGitBranches,
  parseGitStatusPorcelain,
  parseNumstat,
  scanDiffRisks,
} from "../parsers.ts";

test("parses TypeScript, Rust, clang, Python and generic diagnostics", () => {
  const output = [
    "src/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/ok.ts(1,1): warning TS1000: something",
    "error[E0308]: mismatched types",
    " --> src/main.rs:7:9",
    "src/lib.c:3:4: warning: unused variable [-Wunused-variable]",
    "src/util.py:9:13 - error: Cannot access attribute",
    "src/old.py:2: error: Incompatible return value type",
    "src/lint.py:4:1: F401 imported but unused",
    "file:///workspace/x.nix:2:3 error [E1] (nixd): undefined variable",
  ].join("\n");
  const diags = parseDiagnostics(output, "test", "/workspace");
  assert.ok(
    diags.some(
      (d) =>
        d.file === "src/app.ts" && d.code === "TS2322" && d.severity === "error" && d.line === 12 && d.column === 5,
    ),
  );
  assert.ok(diags.some((d) => d.file === "src/main.rs" && d.code === "E0308" && d.line === 7 && d.column === 9));
  assert.ok(diags.some((d) => d.file === "src/lib.c" && d.code === "-Wunused-variable" && d.severity === "warning"));
  assert.ok(diags.some((d) => d.file === "src/util.py" && d.line === 9 && d.severity === "error"));
  assert.ok(diags.some((d) => d.file === "src/old.py" && d.line === 2));
  assert.ok(diags.some((d) => d.file === "src/lint.py" && d.code === "F401"));
  assert.ok(diags.some((d) => d.file === "x.nix" && d.code === "E1"));
  assert.match(formatProjectDiagnostics(diags, "/workspace"), /error\(s\).*warning\(s\)/);
});

test("git status, branches and numstat parsers", () => {
  const status = parseGitStatusPorcelain(
    [
      "## main...origin/main [ahead 2, behind 1]",
      "M  staged.ts",
      " M unstaged.ts",
      "?? new.txt",
      "UU conflict.ts",
      "A  added.ts",
    ].join("\n"),
  );
  assert.equal(status.branch, "main");
  assert.equal(status.upstream, "origin/main");
  assert.equal(status.ahead, 2);
  assert.equal(status.behind, 1);
  assert.deepEqual(
    status.staged.map((x) => x.path),
    ["staged.ts", "added.ts"],
  );
  assert.deepEqual(
    status.unstaged.map((x) => x.path),
    ["unstaged.ts"],
  );
  assert.deepEqual(status.untracked, ["new.txt"]);
  assert.equal(status.conflicted[0]?.path, "conflict.ts");

  const branches = parseGitBranches("*\tmain\torigin/main\tabc1234\tsubject\n \tfeature\t\tdef5678\tother");
  assert.equal(branches[0]?.current, true);
  assert.equal(branches[0].name, "main");
  assert.equal(branches[1]?.upstream, undefined);

  const stats = parseNumstat("10\t2\tsrc/a.ts\n-\t-\timage.png\n1\t0\tb.ts");
  assert.deepEqual(stats[0], { path: "src/a.ts", insertions: 10, deletions: 2, binary: false });
  assert.equal(stats[1]?.binary, true);
});

test("parses JSON, SARIF, LSP, ESLint and Ruff diagnostics", () => {
  const sarif = JSON.stringify({
    runs: [
      {
        results: [
          {
            level: "warning",
            ruleId: "R1",
            message: { text: "bad thing" },
            locations: [
              { physicalLocation: { artifactLocation: { uri: "src/a.ts" }, region: { startLine: 3, startColumn: 4 } } },
            ],
          },
        ],
      },
    ],
  });
  const fromSarif = parseDiagnostics(sarif, "sarif", "/workspace");
  assert.ok(
    fromSarif.some(
      (d) => d.file === "src/a.ts" && d.line === 3 && d.column === 4 && d.severity === "warning" && d.code === "R1",
    ),
  );

  const eslint = JSON.stringify([
    {
      filePath: "/workspace/src/b.ts",
      messages: [{ line: 2, column: 1, severity: 2, message: "bad", ruleId: "no-x" }],
    },
  ]);
  const fromEslint = parseDiagnostics(eslint, "eslint", "/workspace");
  assert.ok(fromEslint.some((d) => d.file === "src/b.ts" && d.line === 2 && d.code === "no-x"));

  const lsp = JSON.stringify([
    {
      uri: "file:///workspace/src/c.ts",
      range: { start: { line: 0, character: 2 } },
      severity: 2,
      message: "warn",
      code: "C1",
    },
  ]);
  const fromLsp = parseDiagnostics(lsp, "lsp", "/workspace");
  assert.ok(fromLsp.some((d) => d.file === "src/c.ts" && d.line === 1 && d.column === 3 && d.severity === "warning"));

  const ruff = JSON.stringify([
    { filename: "src/d.py", code: "E501", message: "too long", location: { row: 5, column: 7 } },
  ]);
  const fromRuff = parseDiagnostics(ruff, "ruff", "/workspace");
  assert.ok(fromRuff.some((d) => d.file === "src/d.py" && d.line === 5 && d.column === 7 && d.code === "E501"));

  const golangci = JSON.stringify({
    Issues: [{ FromLinter: "govet", Text: "unused variable", Pos: { Filename: "src/g.go", Line: 9, Column: 4 } }],
  });
  const fromGoLint = parseDiagnostics(golangci, "golangci", "/workspace");
  assert.ok(fromGoLint.some((d) => d.file === "src/g.go" && d.line === 9 && d.column === 4 && d.code === "govet"));

  const jsonl = [
    JSON.stringify({ file: "src/h.ts", line: 1, message: "first" }),
    JSON.stringify({ file: "src/i.ts", line: 2, message: "second" }),
  ].join("\n");
  const fromJsonl = parseDiagnostics(jsonl, "jsonl", "/workspace");
  assert.equal(fromJsonl.length, 2);

  const prefixed = `npm warn using config\n${eslint}`;
  const fromPrefixed = parseDiagnostics(prefixed, "eslint", "/workspace");
  assert.ok(fromPrefixed.some((d) => d.file === "src/b.ts" && d.code === "no-x"));
});

test("parses Go, dotnet and PHPStan text plus custom patterns", () => {
  const text = [
    "src/main.go:4:2: undefined: value",
    "src/App.cs(10,5): error CS1002: ; expected",
    "src/legacy.php:12: Missing return type",
  ].join("\n");
  const parsed = parseDiagnostics(text, "build", "/workspace");
  assert.ok(parsed.some((d) => d.file === "src/main.go" && d.line === 4 && d.column === 2 && d.severity === "error"));
  assert.ok(parsed.some((d) => d.file === "src/App.cs" && d.code === "CS1002"));
  assert.ok(parsed.some((d) => d.file === "src/legacy.php" && d.line === 12));

  const custom = parseDiagnostics("BUG src/e.ts:8:3: broken", "lint", "/workspace", {
    patterns: [
      {
        name: "bug",
        pattern: "^BUG (?<file>\\S+):(?<line>\\d+):(?<column>\\d+): (?<message>.+)$",
        severity: "warning",
      },
    ],
  });
  assert.ok(
    custom.some(
      (d) => d.file === "src/e.ts" && d.line === 8 && d.column === 3 && d.severity === "warning" && d.code === "bug",
    ),
  );
  assert.doesNotThrow(() =>
    parseDiagnostics("anything", "lint", "/workspace", { patterns: [{ name: "bad", pattern: "[" }] }),
  );
});

test("diff risk scanner and test path classifier", () => {
  const diff = [
    "+++ b/src/config.ts",
    "+const password = 'supersecret123'",
    "+const ok = 1;",
    "+-----BEGIN OPENSSH PRIVATE KEY-----",
  ].join("\n");
  const risks = scanDiffRisks(diff);
  assert.ok(risks.some((r) => r.kind === "secret-assignment"));
  assert.ok(risks.some((r) => r.kind === "private-key"));
  assert.equal(isLikelyTestFile("src/a.test.ts"), true);
  assert.equal(isLikelyTestFile("tests/unit.py"), true);
  assert.equal(isLikelyTestFile("src/main.ts"), false);
});
