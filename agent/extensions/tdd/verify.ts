// verify.ts — command detection, compact test output, and red-phase validity.
// Pure except for read-only filesystem detection.

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export interface CommandSet {
  test: string | undefined;
  typecheck: string | undefined;
  lint: string | undefined;
  format: string | undefined;
}

const ESC = String.fromCharCode(27);
const ANSI_RE = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g");

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

export function compactCheckOutput(text: string, maxLines: number, maxBytes: number): string {
  const clean = stripAnsi(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (clean === "") return "";
  const lines = clean.split("\n");
  const actionable = lines.filter((line) =>
    /\b(?:error|warning|FAIL|✖|not ok)\b|\.(?:ts|tsx|js|jsx|mjs|cjs):\d+(?::\d+)?/i.test(line),
  );
  const selected = (actionable.length > 0 ? actionable : lines).slice(0, maxLines);
  let out = selected.join("\n");
  if (Buffer.byteLength(out, "utf8") > maxBytes) {
    out = Buffer.from(out, "utf8").subarray(0, maxBytes).toString("utf8");
    const cut = out.lastIndexOf("\n");
    if (cut > 0) out = out.slice(0, cut);
    out += "\n… output truncated";
  }
  if (lines.length > selected.length) out += `\n… ${String(lines.length - selected.length)} more line(s)`;
  return out;
}

export interface TestOutcome {
  /** Tests executed and at least one failed (the desired red state). */
  failed: boolean;
  /** Unusable suite: syntax/import/type/runner error rather than an assertion. */
  uncompilable: boolean;
  /** Exit 0 or all skipped: a red suite may not pass vacuously. */
  vacuous: boolean;
  reason: string;
  summary: string;
}

const BROKEN_RE =
  /(?:SyntaxError|Cannot find module|ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_FILE_EXTENSION|Unknown file extension|TSError|TS\d{4,5}:|ReferenceError: (?:describe|it|test) is not defined|failed to load|Failed to load|EACCES)/i;
const FAIL_MARKER_RE = /(?:^|\n)\s*(?:not ok|✖|FAIL|failing|AssertionError|Error:)/m;
const PASS_MARKER_RE = /(?:^|\n)\s*(?:ok|✔|pass)\s+\d+/m;

/** Classify a test run for the red phase: must fail by assertion, not by syntax. */
export function classifyTestOutcome(input: {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}): TestOutcome {
  const output = `${input.stdout}\n${input.stderr}`;
  const clean = stripAnsi(output);
  const uncompilable = BROKEN_RE.test(clean);
  const failedMarker = FAIL_MARKER_RE.test(clean);
  const passMarker = PASS_MARKER_RE.test(clean);
  const skipped = /#\s*skipped\s+[1-9]/i.test(clean) || /\bskipped\s+[1-9]/i.test(clean);
  const failed = (input.exitCode ?? 1) !== 0 && failedMarker && !uncompilable;
  const vacuous = !failed && (uncompilable ? false : (input.exitCode ?? 0) === 0 || (!failedMarker && !passMarker) || skipped);
  const reason = uncompilable
    ? "test suite failed to compile/import (red must fail on assertions)"
    : failed
      ? "tests failed as expected"
      : (input.exitCode ?? 0) === 0
        ? "tests passed; red phase requires a failing assertion"
        : "no failing assertion marker found";
  return {
    failed,
    uncompilable,
    vacuous: vacuous && !failed,
    reason,
    summary: compactCheckOutput(output, 40, 6000),
  };
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function bin(workspace: string, name: string): string | undefined {
  const file = process.platform === "win32" ? `${name}.cmd` : name;
  const candidates = [
    join(workspace, "node_modules", ".bin", file),
    join(workspace, "agent", ".cache", "pi-extensions-ci", "node_modules", ".bin", file),
  ];
  return candidates.find((path) => existsSync(path));
}

/** Detect the repository's existing commands; explicit config always wins. */
export async function detectCommands(
  workspace: string,
  overrides: Partial<CommandSet>,
): Promise<CommandSet> {
  const pkg = await readJson(join(workspace, "package.json"));
  const scripts =
    pkg !== undefined && typeof pkg["scripts"] === "object" && pkg["scripts"] !== null
      ? (pkg["scripts"] as Record<string, unknown>)
      : {};
  const hasTsconfig = existsSync(join(workspace, "tsconfig.json"));
  const eslintConfig = [
    "eslint.config.mjs",
    "eslint.config.js",
    "eslint.config.cjs",
    "eslint.config.ts",
    ".eslintrc",
    ".eslintrc.json",
  ].find((name) => existsSync(join(workspace, name)));
  const prettierConfig = [".prettierrc", ".prettierrc.json", "prettier.config.js", "prettier.config.mjs"].find(
    (name) => existsSync(join(workspace, name)),
  );

  const hasTests =
    existsSync(join(workspace, "test")) ||
    existsSync(join(workspace, "tests")) ||
    existsSync(join(workspace, "agent", "extensions"));
  const test =
    overrides.test ??
    (typeof scripts["test"] === "string" ? "npm test" : hasTests ? "node --test" : undefined);
  const typecheck =
    overrides.typecheck ??
    (typeof scripts["typecheck"] === "string"
      ? "npm run typecheck"
      : typeof scripts["type-check"] === "string"
        ? "npm run type-check"
        : hasTsconfig
          ? `${bin(workspace, "tsc") ?? "tsc"} --noEmit --pretty false`
          : undefined);
  const lint =
    overrides.lint ??
    (typeof scripts["lint"] === "string"
      ? "npm run lint"
      : eslintConfig
        ? `${bin(workspace, "eslint") ?? "eslint"} .`
        : undefined);
  const format =
    overrides.format ??
    (typeof scripts["format:check"] === "string"
      ? "npm run format:check"
      : prettierConfig
        ? `${bin(workspace, "prettier") ?? "prettier"} --check .`
        : undefined);

  return { test, typecheck, lint, format };
}

/** Targeted test command for red suites; package test scripts get file args. */
export function targetedTestCommand(command: string | undefined, files: readonly string[]): string | undefined {
  if (files.length === 0) return command;
  const quoted = files.map((file) => (/\s/.test(file) ? `'${file.replace(/'/g, `'\\''`)}'` : file)).join(" ");
  if (command === undefined) return `node --test ${quoted}`;
  if (command === "npm test") return `npm test -- ${quoted}`;
  if (/\s/.test(command)) return `${command} ${quoted}`;
  return `${command} ${quoted}`;
}

/** Red files must not be unchanged copies or empty placeholders. */
export function validRedFile(content: string): { ok: boolean; reason: string } {
  const trimmed = content.trim();
  if (trimmed.length < 80) return { ok: false, reason: "test file is too small to contain a real suite" };
  if (!/\b(?:test|it|describe|suite)\s*\(/.test(trimmed)) {
    return { ok: false, reason: "test file has no test()/it()/describe() call" };
  }
  if (!/\b(?:assert|expect)\b/.test(trimmed)) {
    return { ok: false, reason: "test file has no assertion" };
  }
  return { ok: true, reason: "ok" };
}
