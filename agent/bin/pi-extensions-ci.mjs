#!/usr/bin/env node
// pi-extensions-ci — discover and validate every extension in this config repo.
//
// Cross-platform (Linux, macOS, Windows) Node implementation. Covers all
// existing and future extensions automatically:
//   • unit tests for extension directories with test/*.test.ts
//   • shell scripts with `bash -n` (and shellcheck when installed)
//   • PowerShell scripts with the PowerShell parser (when pwsh is installed)
//   • plain .mjs/.js modules with `node --check`
//   • every tracked JSON file
//   • extension loading through `pi --mode rpc`
//   • typecheck (tsconfig.json) and lint (eslint.config.mjs) with the toolchain
//     pinned in agent/ci/package.json, installed into agent/.cache/
//
// Usage: node agent/bin/pi-extensions-ci.mjs [--no-rpc] [--offline] [--no-static]
//   --no-rpc     skip the pi RPC load check
//   --offline    never run npm; use the cached toolchain or fail
//   --no-static  skip typecheck + lint (reported as SKIPPED; not for commits)
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const EXT_DIR = join(REPO_DIR, "agent", "extensions");
const IS_WIN = process.platform === "win32";
const PATH_EXT = (process.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD")
  .split(";")
  .map((entry) => entry.trim().toLowerCase())
  .filter((entry) => entry.startsWith("."));

let failures = 0;
let checks = 0;

const color = (code) => (process.stdout.isTTY ? `\u001b[${code}m` : "");
const reset = color("0");
let nodeTsFlagsCache;
/** Node versions before 22.18/23.6 need --experimental-strip-types for .ts tests. */
function nodeTsFlags() {
  if (nodeTsFlagsCache !== undefined) return nodeTsFlagsCache;
  const probe = run(process.execPath, ["--experimental-strip-types", "-e", ""], { timeoutSec: 30 });
  nodeTsFlagsCache = probe.status === 0 ? ["--experimental-strip-types"] : [];
  return nodeTsFlagsCache;
}
const ok = (message) => process.stdout.write(`  ${color("32")}ok${reset}   ${message}\n`);
const fail = (message) => {
  failures += 1;
  process.stdout.write(`  ${color("31")}FAIL${reset} ${message}\n`);
};
const note = (message) => process.stdout.write(`  ${color("33")}skip${reset} ${message}\n`);
const section = (title) => process.stdout.write(`\n== ${title} ==\n`);

function quoteCmd(value) {
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

/** Resolve a command through PATH/PATHEXT. */
function which(name) {
  if (name.includes("/") || name.includes("\\")) return existsSync(name) ? name : undefined;
  const dirs = (process.env["PATH"] ?? process.env["Path"] ?? "").split(IS_WIN ? ";" : ":");
  // PATHEXT before the bare name: npm ships an extensionless POSIX shim that
  // Windows cannot execute next to npm.cmd.
  const extensions = IS_WIN && !/\.[a-z0-9]+$/i.test(name) ? [...PATH_EXT, ""] : [""];
  for (const dir of dirs) {
    if (dir === "") continue;
    for (const extension of extensions) {
      const candidate = join(dir, `${name}${extension}`);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return undefined;
}

/** Run a command, wrapping Windows .cmd/.bat shims in cmd.exe. */
function run(file, args, options = {}) {
  let command = file;
  let commandArgs = args;
  let verbatim = false;
  if (IS_WIN && /\.(cmd|bat)$/i.test(file)) {
    command = process.env["COMSPEC"] ?? "cmd.exe";
    commandArgs = ["/d", "/s", "/c", `"${[file, ...args].map(quoteCmd).join(" ")}"`];
    // Node would escape the quotes and cmd.exe would see one long file name.
    verbatim = true;
  }
  return spawnSync(command, commandArgs, {
    windowsVerbatimArguments: verbatim,
    cwd: options.cwd ?? REPO_DIR,
    env: options.env ?? process.env,
    encoding: "utf8",
    timeout: options.timeoutSec ? options.timeoutSec * 1000 : undefined,
    input: options.input,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
}

function tail(text, lines = 30) {
  const split = text.trimEnd().split(/\r?\n/);
  return split.slice(-lines).join("\n");
}

function parseArgs(argv) {
  const options = { rpc: true, static: true, offline: false, help: false };
  for (const arg of argv) {
    if (arg === "--no-rpc") options.rpc = false;
    else if (arg === "--no-static") options.static = false;
    else if (arg === "--offline") options.offline = true;
    else if (arg === "-h" || arg === "--help") options.help = true;
    else {
      process.stderr.write(`pi-extensions-ci: unknown option: ${arg}\n`);
      process.exit(2);
    }
  }
  return options;
}

function extensionDirs() {
  if (!existsSync(EXT_DIR)) return [];
  return readdirSync(EXT_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function testFiles(dir) {
  const testDir = join(dir, "test");
  if (!existsSync(testDir)) return [];
  return readdirSync(testDir)
    .filter((name) => name.endsWith(".test.ts"))
    .sort()
    .map((name) => join(testDir, name));
}

function runTests() {
  section("extension unit tests");
  for (const name of extensionDirs()) {
    const dir = join(EXT_DIR, name);
    const hasPackage = existsSync(join(dir, "package.json"));
    const hasIndex = existsSync(join(dir, "index.ts"));
    if (!hasPackage && !hasIndex && !existsSync(join(dir, "test"))) continue;
    checks += 1;
    const files = testFiles(dir);
    if (files.length === 0) {
      fail(`${name}: no test/*.test.ts found`);
      continue;
    }
    const result = run(process.execPath, [...nodeTsFlags(), "--test", ...files], { cwd: REPO_DIR, timeoutSec: 900 });
    if (result.status === 0) {
      const summary = ((result.stdout ?? "").match(/^# (pass|fail) .*$/gm) ?? []).join(" ").replace(/^# /gm, "");
      ok(`${name}: ${summary || "passed"}`);
    } else {
      fail(`${name}: tests failed`);
      process.stdout.write(`${tail(`${result.stdout ?? ""}\n${result.stderr ?? ""}`, 30).replace(/^/gm, "       ")}\n`);
    }
  }
}

function runShellChecks() {
  section("scripts");
  const binDir = join(REPO_DIR, "agent", "bin");
  if (!existsSync(binDir)) return;
  const bash = which("bash");
  const shellcheck = which("shellcheck");
  const pwsh = which("pwsh") ?? which("pwsh.exe");
  for (const name of readdirSync(binDir).sort()) {
    const file = join(binDir, name);
    try {
      if (!statSync(file).isFile()) continue;
    } catch {
      continue;
    }
    if (/\.(mjs|js)$/.test(name)) {
      checks += 1;
      const result = run(process.execPath, ["--check", file]);
      if (result.status === 0) ok(`${name}: syntax`);
      else fail(`${name}: ${tail(result.stderr ?? "", 5)}`);
      continue;
    }
    if (/\.ps1$/i.test(name)) {
      checks += 1;
      if (pwsh === undefined) {
        note(`${name}: PowerShell parser unavailable`);
        continue;
      }
      const escaped = file.replace(/'/g, "''");
      const script =
        `$errors = $null; [System.Management.Automation.Language.Parser]::ParseFile('${escaped}', [ref]$null, [ref]$errors) | Out-Null; ` +
        "if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Output $_.Message }; exit 1 }";
      const result = run(pwsh, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { timeoutSec: 60 });
      if (result.status === 0) ok(`${name}: PowerShell syntax`);
      else fail(`${name}: PowerShell syntax`);
      continue;
    }
    // Binaries and Windows shims are not text scripts: skip them.
    if (/\.(cmd|bat|exe|dll|so|dylib)$/i.test(name)) continue;
    checks += 1;
    if (bash === undefined) {
      note(`${name}: bash unavailable, syntax not checked`);
      continue;
    }
    const result = run(bash, ["-n", file], { timeoutSec: 60 });
    if (result.status === 0) ok(`${name}: syntax`);
    else fail(`${name}: ${tail(result.stderr ?? "", 10)}`);
    if (shellcheck !== undefined) {
      checks += 1;
      const lint = run(shellcheck, ["-x", "-S", "warning", file], { timeoutSec: 120 });
      if (lint.status === 0) ok(`${name}: shellcheck`);
      else {
        fail(`${name}: shellcheck`);
        process.stdout.write(`${tail(`${lint.stdout ?? ""}\n${lint.stderr ?? ""}`, 40).replace(/^/gm, "       ")}\n`);
      }
    }
  }
}

function trackedJsonFiles() {
  const git = which("git");
  if (git !== undefined) {
    const result = run(git, ["-C", REPO_DIR, "ls-files", "--", "agent/*.json"]);
    if (result.status === 0) {
      return result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .map((line) => join(REPO_DIR, line));
    }
  }
  const fallback = readdirSync(join(REPO_DIR, "agent"))
    .filter((name) => name.endsWith(".json"))
    .map((name) => join(REPO_DIR, "agent", name));
  for (const name of extensionDirs()) {
    const manifest = join(EXT_DIR, name, "package.json");
    if (existsSync(manifest)) fallback.push(manifest);
  }
  return fallback;
}

function runJsonChecks() {
  section("json config");
  for (const file of trackedJsonFiles()) {
    if (!existsSync(file)) continue;
    checks += 1;
    try {
      JSON.parse(readFileSync(file, "utf8"));
      ok(`${file.slice(REPO_DIR.length + 1)}: valid JSON`);
    } catch (err) {
      fail(`${file.slice(REPO_DIR.length + 1)}: invalid JSON (${err.message})`);
    }
  }
}

function runRpcCheck() {
  section("extension load (RPC)");
  if (!options.rpc) {
    note("--no-rpc");
    return;
  }
  checks += 1;
  const pi = resolvePiRuntime();
  if (pi === undefined) {
    fail(
      "no pi runtime found: none on PATH and none under agent/install/releases/*/node_modules/" +
        "@earendil-works/pi-coding-agent/dist/cli.js; cannot check extension loading",
    );
    return;
  }
  const result = runPi(pi, ["--mode", "rpc", "--no-session", "--offline"], {
    input: '{"id":"1","type":"get_commands"}\n',
    timeoutSec: 30,
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (output.includes("Failed to load extension")) {
    fail("pi reported extension load failures");
    const relevant = output
      .split(/\r?\n/)
      .filter((line) => line.includes("Failed to load") || line.includes("Error:"))
      .slice(0, 20)
      .join("\n");
    process.stdout.write(`${relevant.replace(/^/gm, "       ")}\n`);
  } else if (output.includes('"command":"get_commands","success":true')) {
    const count = (output.match(/"source":"extension"/g) ?? []).length;
    ok(`pi loaded extensions and returned commands via ${pi.label} (extension commands/entries: ${count})`);
  } else {
    fail("pi RPC get_commands did not return success");
    process.stdout.write(`${tail(output, 20).replace(/^/gm, "       ")}\n`);
  }
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function lockHash() {
  const parts = [join(CI_PKG_DIR, "package.json"), join(CI_PKG_DIR, "package-lock.json")]
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, "utf8"));
  return sha256(parts.join("\n"));
}

function toolBin(name) {
  const file = join(TOOLCHAIN_DIR, "node_modules", ".bin", IS_WIN ? `${name}.cmd` : name);
  return existsSync(file) ? file : undefined;
}

function ensureToolchain() {
  const stampPath = join(TOOLCHAIN_DIR, ".lock-sha256");
  const want = lockHash();
  const tsc = toolBin("tsc");
  const eslint = toolBin("eslint");
  if (
    tsc !== undefined &&
    eslint !== undefined &&
    existsSync(stampPath) &&
    readFileSync(stampPath, "utf8").trim() === want
  ) {
    return { tsc, eslint };
  }
  if (options.offline) {
    return { error: "toolchain missing or stale and --offline was given; run once without --offline" };
  }
  const npm = which(IS_WIN ? "npm.cmd" : "npm") ?? which("npm");
  if (npm === undefined) return { error: "npm not found on PATH (needed once to install agent/ci/package.json)" };
  mkdirSync(TOOLCHAIN_DIR, { recursive: true });
  copyFileSync(join(CI_PKG_DIR, "package.json"), join(TOOLCHAIN_DIR, "package.json"));
  copyFileSync(join(CI_PKG_DIR, "package-lock.json"), join(TOOLCHAIN_DIR, "package-lock.json"));
  const install = run(npm, ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"], {
    cwd: TOOLCHAIN_DIR,
    timeoutSec: 900,
  });
  if (install.status !== 0) {
    return { error: `npm ci failed:\n${tail(`${install.stdout ?? ""}\n${install.stderr ?? ""}`, 20)}` };
  }
  writeFileSync(stampPath, `${want}\n`);
  const installedTsc = toolBin("tsc");
  const installedEslint = toolBin("eslint");
  if (installedTsc === undefined || installedEslint === undefined) {
    return { error: "npm ci completed but tsc/eslint were not installed" };
  }
  return { tsc: installedTsc, eslint: installedEslint };
}

function linkDir(target, linkPath) {
  try {
    symlinkSync(target, linkPath, IS_WIN ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

function makeStaticRoot(workDir) {
  const root = join(workDir, "static-root");
  mkdirSync(root, { recursive: true });
  if (!linkDir(join(TOOLCHAIN_DIR, "node_modules"), join(root, "node_modules"))) return undefined;
  if (!linkDir(join(REPO_DIR, "agent"), join(root, "agent"))) return undefined;
  copyFileSync(join(REPO_DIR, "tsconfig.json"), join(root, "tsconfig.json"));
  copyFileSync(join(REPO_DIR, "eslint.config.mjs"), join(root, "eslint.config.mjs"));
  return root;
}

/**
 * Compare two dotted version strings without a semver dependency.
 */
function versionRank(version) {
  return version
    .split(/[.\-+]/u)
    .slice(0, 3)
    .map((part) => {
      const value = Number.parseInt(part, 10);
      return Number.isFinite(value) ? value : 0;
    });
}

function compareVersions(left, right) {
  const a = versionRank(left);
  const b = versionRank(right);
  for (let index = 0; index < 3; index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

/**
 * Locate the pi runtime to test against.
 *
 * `pi` on PATH is the user's own launcher and is preferred. The per-machine
 * install under `agent/install/releases/<version>` is the same runtime this
 * config actually loads, and it is present even when PATH does not expose the
 * binary (trimmed PATH, sandbox, npm-global outside PATH, fresh shell without
 * the install dir). Testing the pinned release is also stricter: the type pins
 * and the loaded extensions are then guaranteed to be the same build.
 */
function resolvePiRuntime() {
  const onPath = which("pi");
  if (onPath !== undefined) return { command: onPath, prefix: [], label: "pi on PATH" };

  const releases = join(REPO_DIR, "agent", "install", "releases");
  if (!existsSync(releases)) return undefined;
  const pinned = pinnedPiVersion();
  const candidates = [];
  for (const name of readdirSync(releases)) {
    const cli = join(releases, name, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
    if (existsSync(cli)) candidates.push({ version: name, cli });
  }
  if (candidates.length === 0) return undefined;
  candidates.sort((left, right) => compareVersions(right.version, left.version));
  const chosen = candidates.find((candidate) => candidate.version === pinned) ?? candidates[0];
  return {
    command: process.execPath,
    prefix: [chosen.cli],
    label: `agent/install/releases/${chosen.version} (node)`,
  };
}

function runPi(pi, args, options = {}) {
  return run(pi.command, [...pi.prefix, ...args], options);
}

function pinnedPiVersion() {
  try {
    const manifest = JSON.parse(readFileSync(join(CI_PKG_DIR, "package.json"), "utf8"));
    return manifest.devDependencies?.["@earendil-works/pi-coding-agent"] ?? "";
  } catch {
    return "";
  }
}

function runStatic(workDir) {
  section("static analysis (typecheck + lint)");
  if (!options.static) {
    process.stdout.write("  SKIPPED (--no-static): typecheck and lint did not run\n");
    return;
  }
  checks += 1;
  const toolchain = ensureToolchain();
  if (toolchain.error !== undefined) {
    fail(`toolchain unavailable: ${toolchain.error}`);
    return;
  }
  const tsc = toolchain.tsc;
  const eslint = toolchain.eslint;
  const tscVersion = (run(tsc, ["--version"]).stdout ?? "").trim();
  const eslintVersion = (run(eslint, ["--version"]).stdout ?? "").trim();
  ok(`toolchain: agent/ci/package.json (${tscVersion}, eslint ${eslintVersion})`);

  checks += 1;
  const pinned = pinnedPiVersion();
  const pi = resolvePiRuntime();
  const running = pi === undefined ? "" : (runPi(pi, ["--version"]).stdout ?? "").replace(/\s+/g, "");
  if (running === "") {
    fail(
      `pi --version failed; cannot confirm the pinned types match the running pi (${pinned}): ` +
        "install pi or keep agent/install/releases/<version> next to this repo",
    );
  } else if (running !== pinned) {
    fail(
      `pi is ${running} but agent/ci/package.json pins @earendil-works/* at ${pinned}: bump the four pins, ` +
        "run 'npm install --package-lock-only --ignore-scripts' in agent/ci, then fix any new type errors",
    );
  } else {
    ok(`pinned pi types match running pi ${running} via ${pi?.label ?? "unknown runtime"}`);
  }

  const root = makeStaticRoot(workDir);
  if (root === undefined) {
    fail("could not create the static-analysis scratch root (symlink/junction failed)");
    return;
  }

  checks += 1;
  const tscResult = run(tsc, ["-p", "tsconfig.json"], { cwd: root, timeoutSec: 900 });
  if (tscResult.status === 0) {
    const list = run(tsc, ["-p", "tsconfig.json", "--listFilesOnly"], { cwd: root, timeoutSec: 900 });
    const count = ((list.stdout ?? "").match(/[\\/]agent[\\/]extensions[\\/]/g) ?? []).length;
    ok(`tsc (tsconfig.json, maximal strictness): ${count || "?"} file(s), 0 errors`);
  } else {
    const errors = ((tscResult.stdout ?? "").match(/error TS/g) ?? []).length;
    fail(`tsc: ${errors} error(s)`);
    process.stdout.write(`${tail(tscResult.stdout ?? "", 60).replace(/^/gm, "       ")}\n`);
  }

  checks += 1;
  const eslintResult = run(eslint, ["--max-warnings", "0", "agent/extensions/**/*.ts", "agent/extensions/**/*.mjs"], {
    cwd: root,
    timeoutSec: 900,
  });
  if (eslintResult.status === 0) {
    ok("eslint (eslint.config.mjs): 0 problems");
  } else {
    const summary = ((eslintResult.stdout ?? "").match(/\d+ problems?/) ?? ["unknown problems"]).pop();
    fail(`eslint: ${summary}`);
    const cleaned = `${eslintResult.stdout ?? ""}\n${eslintResult.stderr ?? ""}`
      .split("\n")
      .map((line) => line.replace(`${root}${IS_WIN ? "\\" : "/"}`, ""))
      .slice(0, 80)
      .join("\n");
    process.stdout.write(`${cleaned.replace(/^/gm, "       ")}\n`);
  }
}

// --- main -----------------------------------------------------------------

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  process.stdout.write(
    readFileSync(fileURLToPath(import.meta.url), "utf8")
      .split("\n")
      .slice(0, 24)
      .join("\n"),
  );
  process.stdout.write("\n");
  process.exit(0);
}

const CI_PKG_DIR = join(REPO_DIR, "agent", "ci");
const TOOLCHAIN_DIR = join(REPO_DIR, "agent", ".cache", "pi-extensions-ci");

mkdirSync(TOOLCHAIN_DIR, { recursive: true });
const workDir = mkdtempSync(join(tmpdir(), "pi-ext-ci-"));
try {
  process.stdout.write(
    `pi-extensions-ci: ${REPO_DIR} (${process.platform}/${process.arch}, node ${process.version})\n`,
  );
  runTests();
  runShellChecks();
  runJsonChecks();
  runRpcCheck();
  runStatic(workDir);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

process.stdout.write(`\n== summary ==\n${checks} check(s), ${failures} failure(s)\n`);
process.exitCode = failures > 0 ? 1 : 0;
