import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { detectChecks, selectChecks, type VerificationCheck } from "../detect.ts";

test("selection matches extensions, globs and empty selectors", () => {
  const checks: VerificationCheck[] = [
    { id: "ts", command: "tsc", match: [".ts", ".tsx"], timeoutSec: 10, description: "ts" },
    { id: "rs", command: "cargo check", match: [".rs"], timeoutSec: 10, description: "rs" },
    { id: "all", command: "make check", match: [], timeoutSec: 10, description: "all" },
    { id: "dot", command: "x", match: ["*.vue"], timeoutSec: 10, description: "vue" },
  ];
  assert.deepEqual(
    selectChecks(checks, ["src/a.ts"]).map((check) => check.id),
    ["all", "ts"],
  );
  assert.deepEqual(
    selectChecks(checks, ["src/a.rs", "a.vue"]).map((check) => check.id),
    ["all", "dot", "rs"],
  );
  assert.deepEqual(
    selectChecks(checks, ["file.unknown"]).map((check) => check.id),
    ["all"],
  );
});

test("auto-detects package scripts, Cargo, Go and Makefile checks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-verify-detect-"));
  try {
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ scripts: { typecheck: "tsc --noEmit", test: "vitest", lint: "eslint ." } }),
      "utf8",
    );
    await writeFile(join(dir, "Cargo.toml"), "[package]\nname='x'\n", "utf8");
    await writeFile(join(dir, "go.mod"), "module x\n", "utf8");
    await writeFile(join(dir, "Makefile"), "check:\n\techo ok\n", "utf8");
    const detected = await detectChecks(dir, { enabled: true, configured: [], defaultTimeoutSec: 30 });
    const ids = detected.map((check) => check.id);
    assert.deepEqual(ids, ["cargo-check", "go-vet", "make-check", "pkg:typecheck"]);
    assert.match(detected.find((check) => check.id === "pkg:typecheck")?.command ?? "", /npm run typecheck/);
    assert.deepEqual(
      selectChecks(detected, ["src/a.rs"]).map((check) => check.id),
      ["cargo-check", "make-check"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("explicit config checks win and auto-detection can be disabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-verify-detect-"));
  try {
    await writeFile(join(dir, "Cargo.toml"), "[package]\nname='x'\n", "utf8");
    const configured: VerificationCheck[] = [
      { id: "custom", command: "check {file}", match: [".rs"], timeoutSec: 5, description: "custom" },
    ];
    const onlyConfig = await detectChecks(dir, { enabled: false, configured, defaultTimeoutSec: 30 });
    assert.deepEqual(
      onlyConfig.map((check) => check.id),
      ["custom"],
    );
    const withAuto = await detectChecks(dir, { enabled: true, configured, defaultTimeoutSec: 30 });
    assert.deepEqual(
      withAuto.map((check) => check.id),
      ["cargo-check", "custom"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
