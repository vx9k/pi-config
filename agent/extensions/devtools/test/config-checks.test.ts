import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_DEVTOOLS_CONFIG, parseDevtoolsConfig } from "../config.ts";
import { detectChecks, discoverChecks, formatCheckList, resolveChecks } from "../checks.ts";

test("devtools config defaults and validation", () => {
  assert.deepEqual(parseDevtoolsConfig(undefined), DEFAULT_DEVTOOLS_CONFIG);
  const cfg = parseDevtoolsConfig({
    git: { network: true, timeoutSec: 5, extraReadOnly: ["~/.ssh"], env: { GIT_AUTHOR_NAME: "Test" } },
    gh: { network: true, timeoutSec: 15, configDir: " ~/.gh ", tokenFromHost: false },
    checks: {
      auto: false,
      timeoutSec: 10,
      commands: {
        fmt: { command: "prettier --check .", kind: "lint", diagnostic: true },
        bad: { command: "" },
      },
    },
    diagnostics: { maxItems: 10 },
  });
  assert.equal(cfg.git.network, true);
  assert.equal(cfg.git.timeoutSec, 5);
  assert.deepEqual(cfg.git.extraReadOnly, ["~/.ssh"]);
  assert.equal(cfg.gh.network, true);
  assert.equal(cfg.gh.timeoutSec, 15);
  assert.equal(cfg.gh.configDir, "~/.gh");
  assert.equal(cfg.gh.tokenFromHost, false);
  assert.equal(cfg.checks.auto, false);
  assert.equal(cfg.checks.commands["fmt"]?.command, "prettier --check .");
  assert.equal(cfg.checks.commands["bad"], undefined);
  assert.equal(cfg.diagnostics.maxItems, 10);
});

test("auto detects package scripts, cargo, nix, make and python checks", () => {
  const checks = detectChecks({
    files: ["package.json", "pnpm-lock.yaml", "Cargo.toml", "flake.nix", "Makefile", "tests", "test_x.py"],
    packageJson: {
      scripts: {
        test: "vitest",
        typecheck: "tsc --noEmit",
        lint: "eslint .",
        dev: "vite",
      },
    },
    makefileContent: "check:\n\techo ok\n",
  });
  const ids = checks.map((c) => c.id);
  assert.ok(ids.includes("pnpm:test"));
  assert.ok(ids.includes("pnpm:typecheck"));
  assert.ok(ids.includes("pnpm:lint"));
  assert.ok(!ids.some((id) => id.includes("dev")));
  assert.ok(ids.includes("cargo:check"));
  assert.ok(ids.includes("cargo:test"));
  assert.ok(ids.includes("cargo:clippy"));
  assert.ok(ids.includes("nix:flake-check"));
  assert.ok(ids.includes("make:check"));
  assert.ok(ids.includes("python:pytest"));
  const typecheck = checks.find((c) => c.id === "pnpm:typecheck");
  assert.equal(typecheck?.kind, "typecheck");
  assert.equal(typecheck.diagnostic, true);
  const testCheck = checks.find((c) => c.id === "pnpm:test");
  assert.equal(testCheck?.diagnostic, false);
  assert.match(formatCheckList(checks), /pnpm:typecheck.*tsc --noEmit/);
});

test("the repo self-check is discovered only in the config repo", async () => {
  const config = parseDevtoolsConfig(undefined);
  const repo = await mkdtemp(join(tmpdir(), "devtools-checks-repo-"));
  const plain = await mkdtemp(join(tmpdir(), "devtools-checks-plain-"));
  try {
    await mkdir(join(repo, "agent", "bin"), { recursive: true });
    await writeFile(join(repo, "agent", "bin", "pi-extensions-ci.mjs"), "", "utf8");
    const repoChecks = await discoverChecks(repo, config);
    assert.ok(repoChecks.some((check) => check.id === "pi:extensions-ci"));
    const plainChecks = await discoverChecks(plain, config);
    assert.equal(plainChecks.some((check) => check.id === "pi:extensions-ci"), false);
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(plain, { recursive: true, force: true });
  }
});

test("config checks override auto checks and disable entries", () => {
  const auto = detectChecks({ files: ["package.json"], packageJson: { scripts: { test: "node --test" } } });
  const config = parseDevtoolsConfig({
    checks: {
      commands: {
        "npm:test": { command: "node --test --test-reporter=spec", timeoutSec: 30 },
        extra: { command: "echo custom", kind: "check", enabled: false },
      },
    },
  });
  const resolved = resolveChecks(config, auto);
  const testCheck = resolved.find((c) => c.id === "npm:test");
  assert.equal(testCheck?.command, "node --test --test-reporter=spec");
  assert.equal(testCheck.timeoutSec, 30);
  assert.equal(testCheck.source, "config");
  const extra = resolved.find((c) => c.id === "extra");
  assert.equal(extra?.enabled, false);
});
