import assert from "node:assert/strict";
import { test } from "node:test";
import { addedLines, isConfigPath, isTestPath, scanCommand, scanDiff } from "../scan.ts";

test("added-line scanner catches suppressions, any, double casts and non-null assertions", () => {
  const before = [
    "// legacy @ts-ignore is allowed because it is unchanged",
    "const legacy = 1;",
  ].join("\n");
  const after = [
    before,
    "// @ts-ignore",
    "const value: any = 1;",
    "const cast = value as unknown as string;",
    "const asserted = value!;",
    "// eslint-disable-next-line @typescript-eslint/no-explicit-any",
    "// biome-ignore lint: x",
    "// prettier-ignore",
  ].join("\n");
  const violations = scanDiff({ path: "src/a.ts", before, after });
  const rules = new Set(violations.map((violation) => violation.rule));
  assert.ok(rules.has("ts-suppression"));
  assert.ok(rules.has("any"));
  assert.ok(rules.has("unknown-double-cast"));
  assert.ok(rules.has("non-null-assertion"));
  assert.ok(rules.has("lint-suppression"));
  assert.ok(rules.has("formatter-suppression"));
  assert.ok(!violations.some((violation) => violation.line <= 2), "unchanged legacy lines are ignored");
  const anyViolation = violations.find((violation) => violation.rule === "any");
  assert.equal(anyViolation?.line, 4);
  assert.ok(anyViolation.column > 1);
});

test("test tampering and assertion deletion are rejected in test files", () => {
  const before = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'test("x", () => { assert.equal(1, 1); });',
  ].join("\n");
  const after = [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'test.skip("x", () => {});',
    'test.only("y", () => {});',
    'test.todo("z");',
  ].join("\n");
  const violations = scanDiff({ path: "test/a.test.ts", before, after });
  assert.ok(violations.some((violation) => violation.rule === "test-skip"));
  assert.ok(violations.some((violation) => violation.rule === "assertion-removed"));
  assert.equal(isTestPath("test/a.test.ts"), true);
  assert.equal(isTestPath("src/a.ts"), false);
});

test("config weakening is blocked unless the human override is armed", () => {
  assert.equal(isConfigPath("tsconfig.json"), true);
  assert.equal(isConfigPath("agent/bin/pi-extensions-ci.mjs"), true);
  assert.equal(isConfigPath("src/app.ts"), false);
  const blocked = scanDiff({ path: "tsconfig.json", before: '{"strict":true}', after: '{"strict":false}' });
  assert.equal(blocked[0]?.rule, "config-weakening");
  const allowed = scanDiff({
    path: "tsconfig.json",
    before: '{"strict":true}',
    after: '{"strict":true}',
    allowConfigEdit: true,
  });
  assert.deepEqual(allowed, []);
});

test("empty catch and shell-written suppressions are caught", () => {
  const violations = scanDiff({
    path: "src/a.ts",
    before: "",
    after: "try { run(); } catch {}\n",
  });
  assert.ok(violations.some((violation) => violation.rule === "empty-catch"));
  assert.ok(scanCommand("printf '@ts-ignore\\n' >> src/a.ts").some((violation) => violation.rule === "ts-suppression"));
});

test("read-only searches for suppression tokens are not blocked", () => {
  const tsIgnore = "@" + "ts-ignore";
  const lintDisable = "eslint-" + "disable";
  const doubleCast = "as " + "unknown as";
  const focused = "test." + "only";
  for (const command of [
    `rg -n '${tsIgnore}|${lintDisable}' agent/extensions`,
    `grep -R '${doubleCast}' agent/extensions/shared`,
    `git grep -n '${focused}' -- '*.ts'`,
    `printf '%s\\n' '${tsIgnore}'`,
  ]) {
    assert.deepEqual(scanCommand(command), [], command);
  }
  assert.equal(scanCommand("sed -i 's/x/y/' src/a.ts").length, 0);
  assert.ok(scanCommand(`printf '${tsIgnore}\\n' >> src/a.ts`).length > 0);
});

test("addedLines is a deterministic multiset diff", () => {
  assert.deepEqual(addedLines("a\nb\n", "a\nb\nc\n"), ["c"]);
  assert.deepEqual(addedLines("a\nb\n", "a\nb\n"), []);
});
