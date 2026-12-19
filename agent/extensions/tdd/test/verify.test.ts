import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyTestOutcome, compactCheckOutput, stripAnsi, targetedTestCommand, validRedFile } from "../verify.ts";

test("red verification accepts assertion failures but rejects vacuous/import failures", () => {
  const failing = classifyTestOutcome({
    exitCode: 1,
    stdout: "not ok 1 - parses\n  AssertionError: expected 1\n",
    stderr: "",
  });
  assert.equal(failing.failed, true);
  assert.equal(failing.vacuous, false);
  const passing = classifyTestOutcome({ exitCode: 0, stdout: "ok 1 - parses\npass 1\n", stderr: "" });
  assert.equal(passing.failed, false);
  assert.equal(passing.vacuous, true);
  const broken = classifyTestOutcome({
    exitCode: 1,
    stdout: "SyntaxError: Unexpected token\n",
    stderr: "",
  });
  assert.equal(broken.failed, false);
  assert.equal(broken.uncompilable, true);
  assert.equal(broken.vacuous, false);
});

test("compact output strips ANSI, keeps actionable lines and caps bytes", () => {
  const raw = `\x1b[31mFAIL\x1b[0m src/a.ts:4:2 [rule] bad\n`;
  const compact = compactCheckOutput(raw, 10, 300);
  assert.ok(!compact.includes("\x1b["));
  assert.ok(compact.includes("src/a.ts:4:2"));
  assert.ok(Buffer.byteLength(compact, "utf8") <= 320);
  assert.equal(stripAnsi("\x1b[32mok\x1b[0m"), "ok");
});

test("targeted command and red file validation", () => {
  assert.equal(targetedTestCommand(undefined, ["test/a.test.ts"]), "node --test test/a.test.ts");
  assert.equal(targetedTestCommand("npm test", ["test/a.test.ts"]), "npm test -- test/a.test.ts");
  assert.equal(targetedTestCommand("npm test", []), "npm test");
  assert.equal(validRedFile("test('x', () => { assert.equal(1, 2); })").ok, false);
  assert.equal(
    validRedFile('import assert from "node:assert/strict";\ntest("x", () => { assert.equal(1, 2); });').ok,
    true,
  );
});
