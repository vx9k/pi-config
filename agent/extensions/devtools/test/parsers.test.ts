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
  assert.ok(diags.some((d) => d.file === "src/app.ts" && d.code === "TS2322" && d.severity === "error" && d.line === 12 && d.column === 5));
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
  assert.deepEqual(status.staged.map((x) => x.path), ["staged.ts", "added.ts"]);
  assert.deepEqual(status.unstaged.map((x) => x.path), ["unstaged.ts"]);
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
