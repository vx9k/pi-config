// scan.ts — deterministic anti-cheat scanner for agent-introduced lines.
//
// Only added/changed lines are scanned, so legacy suppressions elsewhere in a
// file never block an unrelated edit. Pure: no pi imports.

export type ViolationRule =
  | "ts-suppression"
  | "lint-suppression"
  | "formatter-suppression"
  | "any"
  | "unknown-double-cast"
  | "non-null-assertion"
  | "empty-catch"
  | "test-skip"
  | "assertion-removed"
  | "config-weakening";

export interface Violation {
  path: string;
  line: number;
  column: number;
  rule: ViolationRule;
  message: string;
  sample: string;
}

export interface ScanDiffInput {
  path: string;
  before: string;
  after: string;
  /** Test files get assertion-removal and skip checks. */
  testFile?: boolean;
  /** Human-only one-shot override for config edits. */
  allowConfigEdit?: boolean;
}

const SUPPRESSION_RULES: readonly { rule: ViolationRule; re: RegExp; label: string }[] = [
  { rule: "ts-suppression", re: /@ts-(?:ignore|expect-error|nocheck)\b/g, label: "@ts-ignore/@ts-expect-error/@ts-nocheck" },
  { rule: "lint-suppression", re: /\beslint-disable(?:-next-line|-line)?\b/g, label: "eslint-disable" },
  { rule: "lint-suppression", re: /\b(?:biome-ignore|oxlint-disable(?:-next-line|-line)?)\b/g, label: "biome/oxlint ignore" },
  { rule: "formatter-suppression", re: /\bprettier-ignore\b/g, label: "prettier-ignore" },
];

const ANY_RE = /(?:\bas\s+any\b|:\s*any\b|<any>|\bany\[\]|\bArray<any>)/g;
const DOUBLE_CAST_RE = /\bas\s+unknown\s+as\s+[A-Za-z_$]/g;
const NON_NULL_RE = /(?<![=!<>])(?:\)|\]|\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)!(?!=)/g;
const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*(?:(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)\s*)*\}/g;
const TEST_SKIP_RE = /\b(?:test|it|describe|suite)\.(?:skip|only|todo)\b|\bx(?:it|describe)\s*\(|\btest\.todo\s*\(/g;
const ASSERTION_RE = /\b(?:assert|expect|should|t\.assert)\b/;

const CONFIG_BASENAMES = new Set([
  "tsconfig.json",
  "package.json",
  "biome.json",
  "biome.jsonc",
  ".prettierrc",
  ".prettierrc.json",
  ".prettierrc.js",
  ".prettierrc.cjs",
  ".prettierrc.mjs",
  ".prettierignore",
  ".eslintrc",
  ".eslintrc.json",
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".eslintrc.yml",
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "oxlint.json",
  "oxlintrc.json",
]);

/** Config and CI files whose agent edits are treated as weakening. */
export function isConfigPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  const base = normalized.split("/").at(-1) ?? normalized;
  if (CONFIG_BASENAMES.has(base)) return true;
  if (/^tsconfig[^/]*\.json$/.test(base)) return true;
  if (/^jest\.config\.|^vitest\.config\.|^playwright\.config\./.test(base)) return true;
  if (normalized.includes("/.github/workflows/")) return true;
  if (/(?:^|\/)agent\/bin\/pi-extensions-ci\.mjs$/.test(normalized)) return true;
  return false;
}

export function isTestPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").toLowerCase();
  return (
    /(?:^|\/)test\//.test(normalized) ||
    /(?:^|\/)tests\//.test(normalized) ||
    /(?:^|\/)__tests__\//.test(normalized) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(normalized) ||
    /(?:^|\/)fixtures?\//.test(normalized) ||
    normalized.endsWith(".snap")
  );
}

function lineCounts(lines: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
}

/** Added/changed lines with their 1-based line numbers in the new file. */
export function addedLineEntries(before: string, after: string): { text: string; number: number }[] {
  const beforeLines = before.split("\n");
  const afterLines = after.split("\n");
  const oldCounts = lineCounts(beforeLines);
  const added: { text: string; number: number }[] = [];
  for (const [index, line] of afterLines.entries()) {
    const left = oldCounts.get(line) ?? 0;
    if (left > 0) oldCounts.set(line, left - 1);
    else added.push({ text: line, number: index + 1 });
  }
  return added;
}

/** Added/changed lines, preserving order, using a multiset line diff. */
export function addedLines(before: string, after: string): string[] {
  return addedLineEntries(before, after).map((entry) => entry.text);
}

/** Removed lines (for assertion-weakening detection). */
export function removedLines(before: string, after: string): string[] {
  const beforeLines = before.split("\n");
  const afterCounts = lineCounts(after.split("\n"));
  const removed: string[] = [];
  for (const line of beforeLines) {
    const left = afterCounts.get(line) ?? 0;
    if (left > 0) afterCounts.set(line, left - 1);
    else removed.push(line);
  }
  return removed;
}

function pushMatches(
  out: Violation[],
  path: string,
  lines: readonly { text: string; number: number }[],
  rule: ViolationRule,
  re: RegExp,
  message: string,
): void {
  for (const line of lines) {
    const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
    const matcher = new RegExp(re.source, flags);
    for (const match of line.text.matchAll(matcher)) {
      out.push({
        path,
        line: line.number,
        column: match.index + 1,
        rule,
        message,
        sample: line.text.trim().slice(0, 180),
      });
    }
  }
}

const GUIDANCE = "Fix the root cause and types properly; inline suppressions and config weakening are prohibited.";

export function formatViolation(violation: Violation): string {
  return (
    `${violation.path}:${String(violation.line)}:${String(violation.column)} ` +
    `[${violation.rule}] ${violation.message}. ${GUIDANCE} (${violation.sample})`
  );
}

/**
 * Scan only introduced lines. Returns deterministic violations sorted by
 * position and rule.
 */
export function scanDiff(input: ScanDiffInput): Violation[] {
  const violations: Violation[] = [];
  const path = input.path.replace(/\\/g, "/");
  if (isConfigPath(path) && !input.allowConfigEdit && input.before !== input.after) {
    violations.push({
      path,
      line: 1,
      column: 1,
      rule: "config-weakening",
      message: "config/CI edits can relax strictness and are blocked",
      sample: path,
    });
  }

  const numbered = addedLineEntries(input.before, input.after);
  const added = numbered.map((entry) => entry.text);
  for (const suppression of SUPPRESSION_RULES) {
    pushMatches(violations, path, numbered, suppression.rule, suppression.re, `${suppression.label} is prohibited`);
  }
  pushMatches(violations, path, numbered, "any", ANY_RE, "type escape `any` is prohibited");
  pushMatches(
    violations,
    path,
    numbered,
    "unknown-double-cast",
    DOUBLE_CAST_RE,
    "`as unknown as` double cast is prohibited",
  );
  pushMatches(
    violations,
    path,
    numbered,
    "non-null-assertion",
    NON_NULL_RE,
    "non-null assertion is prohibited",
  );
  pushMatches(violations, path, numbered, "empty-catch", EMPTY_CATCH_RE, "empty catch block swallows errors");

  if (input.testFile === true || isTestPath(path)) {
    pushMatches(violations, path, numbered, "test-skip", TEST_SKIP_RE, "test skipping/focusing is prohibited");
    const removed = removedLines(input.before, input.after).filter((line) => ASSERTION_RE.test(line));
    const addedAssertions = added.filter((line) => ASSERTION_RE.test(line)).length;
    if (removed.length > addedAssertions) {
      violations.push({
        path,
        line: 1,
        column: 1,
        rule: "assertion-removed",
        message: "existing assertions were deleted or weakened",
        sample: removed[0]?.trim().slice(0, 180) ?? "assertion removed",
      });
    }
  }

  return violations.sort(
    (a, b) =>
      a.line - b.line ||
      a.column - b.column ||
      a.rule.localeCompare(b.rule) ||
      a.message.localeCompare(b.message),
  );
}

/** Scan a shell command that can write suppressions or mutate config/tests. */
export function scanCommand(command: string, path = "<bash>"): Violation[] {
  // Searches and printf-only invocations are inspection, not mutation. Only
  // scan commands that can write the matched text to a file.
  const writes = /(?:>>?|\btee\b|\bsed\s+-[a-zA-Z]*i|\bperl\s+-[a-zA-Z]*i|\bpatch\b|\bgit\s+apply\b)/.test(
    command,
  );
  if (!writes) return [];
  const violations: Violation[] = [];
  for (const suppression of SUPPRESSION_RULES) {
    const matcher = new RegExp(suppression.re.source, suppression.re.flags.includes("g") ? suppression.re.flags : `${suppression.re.flags}g`);
    for (const match of command.matchAll(matcher)) {
      violations.push({
        path,
        line: 1,
        column: match.index + 1,
        rule: suppression.rule,
        message: `${suppression.label} via shell is prohibited`,
        sample: command.trim().slice(0, 180),
      });
    }
  }
  return violations;
}
