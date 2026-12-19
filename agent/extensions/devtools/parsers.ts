// parsers.ts — structured parsers for checks, git output and diff risks (pure Node).
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileUriToPath } from "../shared/platform.ts";
import { hostPlatform } from "../shared/runtime.ts";

/**
 * Capture group `index` of a successful match. Groups that did not participate
 * read as "" — callers treat an empty code/branch the same as a missing one.
 */
function group(match: RegExpMatchArray, index: number): string {
  return match[index] ?? "";
}

export type DiagnosticSeverity = "error" | "warning" | "info" | "hint";

export interface ProjectDiagnostic {
  file: string;
  line: number;
  column: number;
  severity: DiagnosticSeverity;
  message: string;
  code?: string;
  source: string;
}

const ESC = String.fromCharCode(27);
const ANSI_RE = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g");

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

function normalizeFilePath(file: string, workspace?: string): string {
  let raw = file.trim();
  if (/^file:/i.test(raw)) {
    try {
      // Platform-aware: POSIX-style URIs work on Windows too.
      raw = fileUriToPath(raw, hostPlatform());
    } catch {
      // keep raw
    }
  }
  if (!workspace) return raw.replace(/\\/g, "/");
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(workspace, raw);
  const rel = relative(resolve(workspace), abs);
  if (rel && !rel.startsWith(".." + sep) && rel !== "..") return rel.split(sep).join("/");
  return abs.split(sep).join("/");
}

function normalizeSeverity(raw: string): DiagnosticSeverity {
  const s = raw.toLowerCase();
  if (s.includes("fatal")) return "error";
  if (s.includes("err")) return "error";
  if (s.includes("warn")) return "warning";
  if (s.includes("note") || s.includes("info")) return "info";
  if (s.includes("hint")) return "hint";
  return "error";
}

function extractCode(message: string): { message: string; code?: string | undefined } {
  const match = /^(.*?)\s+\[(-W[^\]]+|[A-Z]+\d+)\]\s*$/.exec(message);
  if (match) return { message: group(match, 1).trim(), code: group(match, 2) };
  return { message: message.trim() };
}

export interface DiagnosticPattern {
  /** Label used as the diagnostic code when the pattern has no `code` group. */
  name: string;
  /** Line-based regex with optional named groups: file, line, column, severity, message, code. */
  pattern: string;
  severity?: DiagnosticSeverity | undefined;
}

export interface DiagnosticParseOptions {
  patterns?: readonly DiagnosticPattern[] | undefined;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function arrayValue(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function messageText(value: unknown): string | undefined {
  const direct = stringValue(value);
  if (direct) return direct;
  const rec = recordValue(value);
  if (!rec) return undefined;
  return stringValue(rec["text"]) ?? stringValue(rec["message"]) ?? stringValue(rec["description"]);
}

function severityFromValue(value: unknown, fallback: DiagnosticSeverity = "error"): DiagnosticSeverity {
  if (typeof value === "number") {
    if (value === 2) return "warning";
    if (value === 3) return "info";
    if (value === 4) return "hint";
    return "error";
  }
  if (typeof value === "string") return normalizeSeverity(value);
  return fallback;
}

function normalizeDiagnosticFile(file: string, workspace: string | undefined): string {
  return file.startsWith("<") ? file : normalizeFilePath(file, workspace);
}

interface RawLocation {
  file: string;
  line: number;
  column: number;
}

function locationFromRecord(rec: Record<string, unknown>): RawLocation | undefined {
  const directFile =
    stringValue(rec["file"]) ??
    stringValue(rec["filename"]) ??
    stringValue(rec["Filename"]) ??
    stringValue(rec["filePath"]) ??
    stringValue(rec["uri"]);
  const range = recordValue(rec["range"]);
  const start = recordValue(range?.["start"]);
  const location = recordValue(rec["location"]);
  const pos = recordValue(rec["pos"]) ?? recordValue(rec["Pos"]);
  const pathValue = rec["path"];
  const pathText = stringValue(pathValue) ?? stringValue(recordValue(pathValue)?.["file"]);
  const locationPath =
    stringValue(location?.["path"]) ??
    stringValue(recordValue(location?.["path"])?.["file"]) ??
    stringValue(location?.["file"]);
  const file = directFile ?? pathText ?? locationPath ?? stringValue(pos?.["Filename"]);
  if (!file) return undefined;
  if (start) {
    return {
      file,
      line: Math.max(1, (numberValue(start["line"]) ?? 0) + 1),
      column: Math.max(1, (numberValue(start["character"]) ?? 0) + 1),
    };
  }
  const line =
    numberValue(rec["line"]) ??
    numberValue(rec["startLine"]) ??
    numberValue(location?.["line"]) ??
    numberValue(location?.["row"]) ??
    numberValue(pos?.["line"]) ??
    numberValue(pos?.["Line"]);
  const column =
    numberValue(rec["column"]) ??
    numberValue(rec["startColumn"]) ??
    numberValue(location?.["column"]) ??
    numberValue(location?.["col"]) ??
    numberValue(pos?.["column"]) ??
    numberValue(pos?.["Column"]);
  return {
    file,
    line: Math.max(1, line ?? 1),
    column: Math.max(1, column ?? 1),
  };
}

function diagnosticFromRecord(
  rec: Record<string, unknown>,
  source: string,
  workspace: string | undefined,
): ProjectDiagnostic | undefined {
  const location = locationFromRecord(rec);
  const message =
    messageText(rec["message"]) ??
    stringValue(rec["text"]) ??
    stringValue(rec["Text"]) ??
    stringValue(rec["description"]);
  if (!location || !message) return undefined;
  const code =
    stringValue(rec["code"]) ??
    stringValue(rec["ruleId"]) ??
    stringValue(rec["rule"]) ??
    stringValue(rec["category"]) ??
    stringValue(rec["FromLinter"]);
  return {
    file: normalizeDiagnosticFile(location.file, workspace),
    line: location.line,
    column: location.column,
    severity: severityFromValue(rec["severity"] ?? rec["level"] ?? rec["kind"]),
    message: message.trim(),
    ...(code ? { code } : {}),
    source,
  };
}

function sarifDiagnostics(
  raw: unknown,
  source: string,
  workspace: string | undefined,
): ProjectDiagnostic[] | undefined {
  const runs = arrayValue(recordValue(raw)?.["runs"]);
  if (!runs) return undefined;
  const out: ProjectDiagnostic[] = [];
  for (const runRaw of runs) {
    const run = recordValue(runRaw);
    const results = arrayValue(run?.["results"]);
    if (!results) continue;
    for (const resultRaw of results) {
      const result = recordValue(resultRaw);
      const message = messageText(result?.["message"]);
      if (!result || !message) continue;
      const locations = arrayValue(result["locations"]);
      const location = recordValue(locations?.[0]);
      const physical = recordValue(location?.["physicalLocation"]);
      const artifact = recordValue(physical?.["artifactLocation"]);
      const region = recordValue(physical?.["region"]);
      const file = stringValue(artifact?.["uri"]) ?? "<sarif>";
      const ruleId = stringValue(result["ruleId"]) ?? stringValue(recordValue(result["rule"])?.["id"]);
      out.push({
        file: normalizeDiagnosticFile(file, workspace),
        line: Math.max(1, numberValue(region?.["startLine"]) ?? 1),
        column: Math.max(1, numberValue(region?.["startColumn"]) ?? 1),
        severity: severityFromValue(result["level"]),
        message,
        ...(ruleId ? { code: ruleId } : {}),
        source,
      });
    }
  }
  return out;
}

function eslintJsonDiagnostics(
  raw: unknown,
  source: string,
  workspace: string | undefined,
): ProjectDiagnostic[] | undefined {
  const items = arrayValue(raw);
  if (!items) return undefined;
  let recognized = false;
  const out: ProjectDiagnostic[] = [];
  for (const itemRaw of items) {
    const item = recordValue(itemRaw);
    const messages = arrayValue(item?.["messages"]);
    const file = stringValue(item?.["filePath"]) ?? stringValue(item?.["file"]);
    if (!item || !messages || !file) continue;
    recognized = true;
    for (const messageRaw of messages) {
      const message = recordValue(messageRaw);
      const text = messageText(message?.["message"]);
      if (!message || !text) continue;
      const severityRaw = message["severity"];
      const severity: DiagnosticSeverity =
        severityRaw === 1 ? "warning" : severityRaw === 2 ? "error" : severityFromValue(severityRaw);
      const ruleId = stringValue(message["ruleId"]) ?? stringValue(message["rule"]);
      out.push({
        file: normalizeDiagnosticFile(file, workspace),
        line: Math.max(1, numberValue(message["line"]) ?? 1),
        column: Math.max(1, numberValue(message["column"]) ?? 1),
        severity,
        message: text,
        ...(ruleId ? { code: ruleId } : {}),
        source,
      });
    }
  }
  return recognized ? out : undefined;
}

function lspJsonDiagnostics(
  raw: unknown,
  source: string,
  workspace: string | undefined,
): ProjectDiagnostic[] | undefined {
  const items = arrayValue(raw);
  if (!items) return undefined;
  const out: ProjectDiagnostic[] = [];
  for (const itemRaw of items) {
    const item = recordValue(itemRaw);
    const range = recordValue(item?.["range"]);
    const start = recordValue(range?.["start"]);
    const file = stringValue(item?.["uri"]) ?? stringValue(item?.["file"]);
    const message = messageText(item?.["message"]);
    if (!item || !start || !file || !message) continue;
    const code = stringValue(item["code"]);
    out.push({
      file: normalizeDiagnosticFile(file, workspace),
      line: Math.max(1, (numberValue(start["line"]) ?? 0) + 1),
      column: Math.max(1, (numberValue(start["character"]) ?? 0) + 1),
      severity: severityFromValue(item["severity"]),
      message,
      ...(code ? { code } : {}),
      source,
    });
  }
  return out.length > 0 ? out : undefined;
}

function jsonDiagnostics(raw: unknown, source: string, workspace: string | undefined): ProjectDiagnostic[] | undefined {
  const sarif = sarifDiagnostics(raw, source, workspace);
  if (sarif) return sarif;
  const eslint = eslintJsonDiagnostics(raw, source, workspace);
  if (eslint) return eslint;
  const lsp = lspJsonDiagnostics(raw, source, workspace);
  if (lsp) return lsp;

  const rec = recordValue(raw);
  if (rec) {
    for (const key of ["diagnostics", "messages", "errors", "Issues", "issues", "results"]) {
      const items = arrayValue(rec[key]);
      if (!items) continue;
      const out: ProjectDiagnostic[] = [];
      for (const itemRaw of items) {
        const item = recordValue(itemRaw);
        const diagnostic = item ? diagnosticFromRecord(item, source, workspace) : undefined;
        if (diagnostic) out.push(diagnostic);
      }
      return out;
    }
    const single = diagnosticFromRecord(rec, source, workspace);
    return single ? [single] : undefined;
  }

  const items = arrayValue(raw);
  if (items) {
    const out: ProjectDiagnostic[] = [];
    for (const itemRaw of items) {
      const item = recordValue(itemRaw);
      const diagnostic = item ? diagnosticFromRecord(item, source, workspace) : undefined;
      if (diagnostic) out.push(diagnostic);
    }
    return out.length > 0 ? out : undefined;
  }
  return undefined;
}

function parseJsonValue(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return undefined;
  }
}

export function parseStructuredDiagnostics(
  output: string,
  source: string,
  workspace?: string,
): ProjectDiagnostic[] | undefined {
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = parseJsonValue(trimmed);
    if (parsed) {
      const diagnostics = jsonDiagnostics(parsed.value, source, workspace);
      if (diagnostics) return diagnostics;
    }
  }
  // Tools often print a banner before a JSON document; try the outer JSON slice.
  const starts = [trimmed.indexOf("{"), trimmed.indexOf("[")].filter((index) => index >= 0);
  if (starts.length > 0) {
    const start = Math.min(...starts);
    const end = Math.max(trimmed.lastIndexOf("}"), trimmed.lastIndexOf("]"));
    if (end > start) {
      const parsed = parseJsonValue(trimmed.slice(start, end + 1));
      if (parsed) {
        const diagnostics = jsonDiagnostics(parsed.value, source, workspace);
        if (diagnostics) return diagnostics;
      }
    }
  }
  const jsonLines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{") || line.startsWith("["));
  if (jsonLines.length === 0) return undefined;
  const merged: ProjectDiagnostic[] = [];
  let recognized = false;
  for (const line of jsonLines) {
    const parsed = parseJsonValue(line);
    if (!parsed) return undefined;
    const diagnostics = jsonDiagnostics(parsed.value, source, workspace);
    if (diagnostics) {
      recognized = true;
      merged.push(...diagnostics);
    }
  }
  return recognized ? merged : undefined;
}

export function parseDiagnostics(
  output: string,
  source: string,
  workspace?: string,
  options: DiagnosticParseOptions = {},
): ProjectDiagnostic[] {
  const structured = parseStructuredDiagnostics(output, source, workspace);
  if (structured) return structured;
  const diagnostics: ProjectDiagnostic[] = [];
  const seen = new Set<string>();
  const add = (file: string, line: number, column: number, severityRaw: string, message: string, code?: string) => {
    const cleanFile = normalizeDiagnosticFile(file, workspace);
    const cleanMessage = message.trim();
    if (!cleanFile || !cleanMessage) return;
    const key = `${cleanFile}:${line}:${column}:${severityRaw}:${code ?? ""}:${cleanMessage}`;
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push({
      file: cleanFile,
      line: Math.max(1, line),
      column: Math.max(1, column),
      severity: normalizeSeverity(severityRaw),
      message: cleanMessage,
      ...(code ? { code } : {}),
      source,
    });
  };

  let pendingRust: { severity: string; code?: string; message: string } | undefined;
  const lines = stripAnsi(output).split(/\r?\n/);
  const customPatterns: { regex: RegExp; name: string; severity?: DiagnosticSeverity }[] = [];
  for (const pattern of options.patterns ?? []) {
    try {
      customPatterns.push({
        regex: new RegExp(pattern.pattern),
        name: pattern.name,
        ...(pattern.severity !== undefined ? { severity: pattern.severity } : {}),
      });
    } catch {
      // Ignore invalid user patterns; built-in parsing still runs.
    }
  }

  for (const rawLine of lines) {
    const line = rawLine;
    let matchedCustom = false;
    for (const pattern of customPatterns) {
      const match = pattern.regex.exec(line);
      if (!match) continue;
      const groups = match.groups;
      const file = groups?.["file"] ?? group(match, 1);
      if (!file) continue;
      const message = groups?.["message"] ?? group(match, 5);
      const lineNo = Number(groups?.["line"] ?? group(match, 2)) || 1;
      const column = Number(groups?.["column"] ?? group(match, 3)) || 1;
      const severity = groups?.["severity"] ?? pattern.severity ?? "error";
      const code = groups?.["code"] ?? pattern.name;
      add(file, lineNo, column, severity, message, code);
      matchedCustom = true;
      break;
    }
    if (matchedCustom) continue;
    // Rust cargo: "error[E0308]: mismatched types" followed by " --> src/main.rs:3:5"
    const rustHead = /^\s*(error|warning)(?:\[([A-Z]\d+)\])?:\s*(.+)$/.exec(line);
    if (rustHead && !/^\s*\d/.test(line)) {
      pendingRust = { severity: group(rustHead, 1), code: group(rustHead, 2), message: group(rustHead, 3) };
      // Also handle single-line "error: msg" from rustc without location? skip.
      continue;
    }
    const rustLoc = /^\s*-->\s+(.+?):(\d+):(\d+)\s*$/.exec(line);
    if (rustLoc && pendingRust) {
      add(
        group(rustLoc, 1),
        Number(group(rustLoc, 2)),
        Number(group(rustLoc, 3)),
        pendingRust.severity,
        pendingRust.message,
        pendingRust.code,
      );
      pendingRust = undefined;
      continue;
    }

    // TypeScript/dotnet: path(line,col): error CODE: message
    let m = /^(.+?)\((\d+),(\d+)\):\s+(error|warning|info)\s+([A-Za-z]+\d+):\s*(.*)$/.exec(line);
    if (m) {
      add(group(m, 1), Number(group(m, 2)), Number(group(m, 3)), group(m, 4), group(m, 6), group(m, 5));
      continue;
    }
    // TypeScript pretty: path:line:col - error TS1234: message
    m = /^(.+?):(\d+):(\d+)\s+-\s+(error|warning|info)\s+([A-Za-z]+\d+):\s*(.*)$/.exec(line);
    if (m) {
      add(group(m, 1), Number(group(m, 2)), Number(group(m, 3)), group(m, 4), group(m, 6), group(m, 5));
      continue;
    }
    // Clang / GCC / rustc short: path:line:col: (fatal )?(error|warning|note): message [-Wcode]
    m = /^(.+?):(\d+):(\d+):\s+(fatal error|error|warning|note):\s*(.*)$/.exec(line);
    if (m) {
      const extracted = extractCode(group(m, 5));
      add(group(m, 1), Number(group(m, 2)), Number(group(m, 3)), group(m, 4), extracted.message, extracted.code);
      continue;
    }
    // Rust short with code: path:line:col: error[E0308]: message
    m = /^(.+?):(\d+):(\d+):\s+(error|warning)(?:\[([A-Z]\d+)\])?:\s*(.*)$/.exec(line);
    if (m) {
      add(group(m, 1), Number(group(m, 2)), Number(group(m, 3)), group(m, 4), group(m, 6), group(m, 5));
      continue;
    }
    // Pyright: path:line:col - error: message
    m = /^(.+?):(\d+):(\d+)\s+-\s+(error|warning|information|info|hint):\s*(.*)$/.exec(line);
    if (m) {
      add(group(m, 1), Number(group(m, 2)), Number(group(m, 3)), group(m, 4), group(m, 5));
      continue;
    }
    // mypy / pylint: path:line: (error|warning|note): message
    m = /^(.+?):(\d+):\s+(error|warning|note|info):\s*(.*)$/.exec(line);
    if (m && !group(m, 1).startsWith(" ") && group(m, 1).includes(".")) {
      add(group(m, 1), Number(group(m, 2)), 1, group(m, 3), group(m, 4));
      continue;
    }
    // flake8 / ruff: path:line:col: CODE message
    m = /^(.+?):(\d+):(\d+):\s+([A-Za-z]+\d+)\s+(.*)$/.exec(line);
    if (m) {
      const sev = group(m, 4).startsWith("W") ? "warning" : "error";
      add(group(m, 1), Number(group(m, 2)), Number(group(m, 3)), sev, group(m, 5), group(m, 4));
      continue;
    }
    // Generic LSP-ish or compiler line: path:line:col severity: message
    m = /^(.+?):(\d+):(\d+)\s+(error|warning|info|hint)(?:\s+\[([^\]]+)\])?(?:\s+\([^)]+\))?:\s*(.*)$/i.exec(line);
    if (m) {
      add(group(m, 1), Number(group(m, 2)), Number(group(m, 3)), group(m, 4), group(m, 6), group(m, 5));
      continue;
    }
    // Go/Ruby/PHP/Stylelint and similar: path:line:col: message (no severity)
    m = /^(.+?):(\d+):(\d+):\s+(.+)$/.exec(line);
    if (m && !group(m, 1).includes("://") && /\.[A-Za-z0-9]+$/.test(group(m, 1))) {
      add(group(m, 1), Number(group(m, 2)), Number(group(m, 3)), "error", group(m, 4));
      continue;
    }
    // PHPStan/Psalm and similar: path:line: message (no column/severity)
    m = /^(.+?):(\d+):\s+(.+)$/.exec(line);
    if (m && !group(m, 1).includes("://") && !group(m, 1).startsWith(" ") && /\.[A-Za-z0-9]+$/.test(group(m, 1))) {
      add(group(m, 1), Number(group(m, 2)), 1, "error", group(m, 3));
      continue;
    }
    // eslint stylish-ish: "  12:4  error  message  rule"
    const eslint = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)(?:\s{2,}(\S+))?\s*$/.exec(line);
    if (eslint) {
      add(
        "<eslint>",
        Number(group(eslint, 1)),
        Number(group(eslint, 2)),
        group(eslint, 3),
        group(eslint, 4),
        group(eslint, 5),
      );
      continue;
    }
  }
  diagnostics.sort(
    (a, b) =>
      a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column || a.severity.localeCompare(b.severity),
  );
  return diagnostics;
}

export function formatProjectDiagnostics(
  diagnostics: readonly ProjectDiagnostic[],
  workspace: string,
  maxItems = 200,
): string {
  if (diagnostics.length === 0) return "No diagnostics found.";
  const counts = { error: 0, warning: 0, info: 0, hint: 0 };
  for (const d of diagnostics) counts[d.severity]++;
  const shown = diagnostics.slice(0, maxItems);
  const lines = shown.map((d) => {
    const code = d.code ? ` [${d.code}]` : "";
    return `${d.file}:${d.line}:${d.column} ${d.severity}${code} (${d.source}): ${d.message}`;
  });
  if (diagnostics.length > shown.length) {
    lines.push(`... ${diagnostics.length - shown.length} more diagnostic(s) omitted`);
  }
  lines.push(
    `${counts.error} error(s), ${counts.warning} warning(s), ${counts.info} info, ${counts.hint} hint · workspace ${workspace}`,
  );
  return lines.join("\n");
}

// --- git output parsers -------------------------------------------------

export interface GitPathStatus {
  path: string;
  status: string;
}

export interface GitStatus {
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  staged: GitPathStatus[];
  unstaged: GitPathStatus[];
  untracked: string[];
  conflicted: GitPathStatus[];
  detached: boolean;
}

export function parseGitStatusBranch(
  line: string,
): Pick<GitStatus, "branch" | "upstream" | "ahead" | "behind" | "detached"> {
  // Examples:
  // ## main...origin/main [ahead 1, behind 2]
  // ## HEAD (no branch)
  // ## No commits yet on main
  const clean = line.replace(/^##\s*/, "").trim();
  if (clean.startsWith("HEAD (no branch)")) {
    return { branch: "HEAD", ahead: 0, behind: 0, detached: true };
  }
  const noCommits = /^No commits yet on (.+)$/.exec(clean);
  if (noCommits) return { branch: group(noCommits, 1), ahead: 0, behind: 0, detached: false };
  const meta = /^(.+?)(?:\s+\[([^\]]+)\])?$/.exec(clean);
  const branchPart = meta?.[1] ?? clean;
  const bits = branchPart.split("...");
  const branch = bits[0] || "HEAD";
  const upstream = bits[1];
  const aheadMatch = meta?.[2]?.match(/ahead (\d+)/);
  const behindMatch = meta?.[2]?.match(/behind (\d+)/);
  return {
    branch,
    ...(upstream ? { upstream } : {}),
    ahead: aheadMatch ? Number(aheadMatch[1]) : 0,
    behind: behindMatch ? Number(behindMatch[1]) : 0,
    detached: false,
  };
}

export function parseGitStatusPorcelain(output: string): GitStatus {
  const status: GitStatus = {
    branch: "HEAD",
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: [],
    detached: false,
  };
  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine) continue;
    if (rawLine.startsWith("## ")) {
      Object.assign(status, parseGitStatusBranch(rawLine));
      continue;
    }
    if (rawLine.length < 3) continue;
    const x = rawLine.charAt(0);
    const y = rawLine.charAt(1);
    const path = rawLine.slice(3).trim();
    if (!path) continue;
    const displayed = path.includes(" -> ") ? path.split(" -> ").pop() || path : path;
    if (x === "?" && y === "?") {
      status.untracked.push(displayed);
      continue;
    }
    if (x === "!" && y === "!") continue;
    const conflictCodes = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
    if (conflictCodes.has(`${x}${y}`)) {
      status.conflicted.push({ path: displayed, status: `${x}${y}` });
      continue;
    }
    if (x !== " ") status.staged.push({ path: displayed, status: x });
    if (y !== " ") status.unstaged.push({ path: displayed, status: y });
  }
  return status;
}

export interface GitBranchInfo {
  current: boolean;
  name: string;
  upstream?: string;
  commit?: string;
  subject?: string;
}

export function parseGitBranches(output: string): GitBranchInfo[] {
  const branches: GitBranchInfo[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [head, name, upstream, commit, subject] = line.split("\t");
    if (!name) continue;
    branches.push({
      current: head === "*",
      name,
      ...(upstream ? { upstream } : {}),
      ...(commit ? { commit } : {}),
      ...(subject ? { subject } : {}),
    });
  }
  return branches;
}

export interface NumstatEntry {
  path: string;
  insertions: number;
  deletions: number;
  binary: boolean;
}

export function parseNumstat(output: string): NumstatEntry[] {
  const out: NumstatEntry[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [insRaw, delRaw, ...rest] = parts;
    const path = rest.join("\t");
    if (insRaw === "-" || delRaw === "-") {
      out.push({ path, insertions: 0, deletions: 0, binary: true });
    } else {
      out.push({ path, insertions: Number(insRaw) || 0, deletions: Number(delRaw) || 0, binary: false });
    }
  }
  return out;
}

export interface DiffRisk {
  kind: string;
  message: string;
  diffLine: number;
}

const RISK_PATTERNS: { kind: string; regex: RegExp }[] = [
  { kind: "private-key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { kind: "openai-key", regex: /\bsk-(?:proj-|or-)?[A-Za-z0-9_-]{16,}\b/ },
  { kind: "github-token", regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { kind: "aws-access-key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { kind: "slack-token", regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  {
    kind: "secret-assignment",
    regex: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*["'][^"'\s]{6,}["']/i,
  },
];

export function scanDiffRisks(diffText: string): DiffRisk[] {
  const risks: DiffRisk[] = [];
  const seen = new Set<string>();
  let diffLine = 0;
  for (const line of diffText.split(/\r?\n/)) {
    diffLine++;
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const added = line.slice(1);
    for (const { kind, regex } of RISK_PATTERNS) {
      if (!regex.test(added)) continue;
      const key = `${kind}:${added.trim().slice(0, 80)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      risks.push({
        kind,
        message: `Possible ${kind} added in diff: ${added.trim().slice(0, 120)}`,
        diffLine,
      });
    }
  }
  return risks;
}

export function isLikelyTestFile(path: string): boolean {
  return /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[^/]+$/i.test(path);
}
