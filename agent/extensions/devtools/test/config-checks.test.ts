import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_DEVTOOLS_CONFIG, loadDevtoolsConfigResult, parseDevtoolsConfig } from "../config.ts";
import {
  detectChecks,
  discoverChecks,
  formatCheckList,
  resolveChecks,
  checkAvailability,
  checkTouchesChanges,
} from "../checks.ts";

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
  assert.deepEqual(cfg.diagnostics.patterns, []);
});

test("diagnostic patterns are parsed and invalid entries are ignored", () => {
  const cfg = parseDevtoolsConfig({
    diagnostics: {
      patterns: [
        { name: "go", pattern: "^(?<file>\\S+):(?<line>\\d+): (?<message>.+)$", severity: "warning" },
        { pattern: "^plain (?<file>\\S+) (?<message>.+)$" },
        { name: "empty", pattern: "" },
        { name: "bad-severity", pattern: "x", severity: "fatal" },
      ],
    },
  });
  assert.equal(cfg.diagnostics.patterns.length, 3);
  assert.deepEqual(cfg.diagnostics.patterns[0], {
    name: "go",
    pattern: "^(?<file>\\S+):(?<line>\\d+): (?<message>.+)$",
    severity: "warning",
  });
  const plain = cfg.diagnostics.patterns[1];
  assert.ok(plain);
  assert.equal(plain.name, "custom");
  assert.equal(plain.severity, undefined);
  const badSeverity = cfg.diagnostics.patterns[2];
  assert.ok(badSeverity);
  assert.equal(badSeverity.name, "bad-severity");
  assert.equal(badSeverity.severity, undefined);
});

test("auto detects Go, Swift, Maven, Gradle and Ruby checks", () => {
  const checks = detectChecks({
    files: ["go.mod", "Package.swift", "pom.xml", "gradlew", "Gemfile", "spec", "build.zig"],
  });
  const ids = checks.map((check) => check.id);
  assert.ok(ids.includes("go:test"));
  assert.ok(ids.includes("go:vet"));
  assert.ok(ids.includes("swift:test"));
  assert.ok(ids.includes("maven:test"));
  assert.ok(ids.includes("gradle:test"));
  assert.ok(ids.includes("ruby:rspec"));
  assert.ok(ids.includes("zig:build"));
  assert.ok(ids.includes("zig:test"));
  assert.ok(ids.includes("zig:fmt"));
  assert.equal(checks.find((check) => check.id === "gradle:test")?.command, "./gradlew test");
});

test("auto detects CMake, Meson, Ninja and Makefile build checks", () => {
  const cmake = detectChecks({ files: ["CMakeLists.txt"] }).map((check) => check.id);
  assert.deepEqual(cmake, ["cmake:build", "cmake:test"]);
  const cmakeBuild = detectChecks({ files: ["CMakeLists.txt"] }).find((check) => check.id === "cmake:build");
  assert.match(cmakeBuild?.command ?? "", /-DCMAKE_EXPORT_COMPILE_COMMANDS=ON/);
  assert.match(cmakeBuild?.command ?? "", /cmake --build build/);
  assert.equal(cmakeBuild?.diagnostic, true);

  const meson = detectChecks({ files: ["meson.build"] }).map((check) => check.id);
  assert.deepEqual(meson, ["meson:build", "meson:test"]);
  const mesonBuild = detectChecks({ files: ["meson.build"] }).find((check) => check.id === "meson:build");
  assert.match(mesonBuild?.command ?? "", /meson setup builddir && meson compile -C builddir/);

  const ninja = detectChecks({ files: ["build.ninja"] }).map((check) => check.id);
  assert.deepEqual(ninja, ["ninja:build"]);

  const make = detectChecks({
    files: ["Makefile"],
    makefileContent: "all:\n\techo build\n\ntest:\n\techo test\n\ncheck:\n\techo check\n",
  });
  const makeIds = make.map((check) => check.id);
  assert.deepEqual(makeIds, ["make:build", "make:test", "make:check"]);
  assert.equal(make.find((check) => check.id === "make:build")?.command, "make");
  assert.equal(make.find((check) => check.id === "make:test")?.command, "make test");

  const generated = detectChecks({
    files: ["CMakeLists.txt", "Makefile"],
    makefileContent: "all:\n\techo build\n",
  }).map((check) => check.id);
  assert.ok(!generated.includes("make:build"));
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
  assert.ok(ids.includes("cargo:fmt"));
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

test("monorepo package scripts get path-scoped ids and cwd", () => {
  const checks = detectChecks({
    files: ["package.json", "pnpm-lock.yaml"],
    packages: [
      { dir: ".", packageJson: { scripts: { test: "node --test" } } },
      { dir: "packages/app", packageJson: { scripts: { test: "jest", typecheck: "tsc --noEmit" } } },
    ],
  });
  const ids = checks.map((check) => check.id);
  assert.ok(ids.includes("pnpm:test"));
  assert.ok(ids.includes("packages/app:pnpm:test"));
  const nested = checks.find((check) => check.id === "packages/app:pnpm:typecheck");
  assert.ok(nested);
  assert.equal(nested.cwd, "packages/app");
  assert.match(nested.name, /packages\/app: pnpm script "typecheck"/);
  assert.equal(checks.find((check) => check.id === "pnpm:test")?.cwd, undefined);

  const resolved = resolveChecks(
    parseDevtoolsConfig({
      checks: { commands: { "packages/app:pnpm:test": { command: "pnpm test -- --runInBand" } } },
    }),
    checks,
  );
  assert.equal(resolved.find((check) => check.id === "packages/app:pnpm:test")?.cwd, "packages/app");
});

test("the repo self-check is discovered only in the config repo", async () => {
  const config = parseDevtoolsConfig(undefined);
  const repo = await mkdtemp(join(tmpdir(), "devtools-checks-repo-"));
  const plain = await mkdtemp(join(tmpdir(), "devtools-checks-plain-"));
  try {
    await mkdir(join(repo, "agent", "bin"), { recursive: true });
    await writeFile(join(repo, "agent", "bin", "pi-extensions-ci.mjs"), "", "utf8");
    await mkdir(join(repo, "packages", "app"), { recursive: true });
    await writeFile(join(repo, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }), "utf8");
    await writeFile(join(repo, "pnpm-lock.yaml"), "", "utf8");
    await writeFile(
      join(repo, "packages", "app", "package.json"),
      JSON.stringify({ scripts: { test: "jest" } }),
      "utf8",
    );
    const repoChecks = await discoverChecks(repo, config);
    assert.ok(repoChecks.some((check) => check.id === "pi:extensions-ci"));
    assert.ok(repoChecks.some((check) => check.id === "packages/app:pnpm:test"));
    const plainChecks = await discoverChecks(plain, config);
    assert.equal(
      plainChecks.some((check) => check.id === "pi:extensions-ci"),
      false,
    );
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

test("invalid devtools config reports an error while falling back to defaults", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "devtools-config-error-"));
  try {
    await writeFile(join(agentDir, "devtools.json"), "{ invalid", "utf8");
    const loaded = loadDevtoolsConfigResult(agentDir);
    assert.deepEqual(loaded.config, DEFAULT_DEVTOOLS_CONFIG);
    assert.match(loaded.error ?? "", /devtools\.json/);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("check availability marks missing tools and changed filtering respects cwd", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "devtools-availability-test-"));
  try {
    const missing = checkAvailability({ command: "./gradlew test", cwd: "packages/app" }, workspace);
    assert.equal(missing.available, false);
    assert.equal(missing.requiredExecutable, "./gradlew");
    const unknown = checkAvailability({ command: "FOO=1 echo hi" }, workspace);
    assert.equal(unknown.available, true);
    assert.equal(checkTouchesChanges({ cwd: "packages/app" }, ["packages/app/src/main.zig"]), true);
    assert.equal(checkTouchesChanges({ cwd: "packages/app" }, ["packages/other/src/main.zig"]), false);
    assert.equal(checkTouchesChanges({}, ["README.md"]), true);
    const checks = detectChecks({ files: ["package.json"], packageJson: { scripts: { test: "node --test" } } });
    assert.match(
      formatCheckList(checks.map((check) => ({ ...check, available: false, requiredExecutable: "npm" }))),
      /\[missing: npm\]/,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
