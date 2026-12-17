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

// eslint-disable-next-line no-control-regex -- matching the ESC byte of ANSI sequences is the point
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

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

export function parseDiagnostics(
  output: string,
  source: string,
  workspace?: string,
): ProjectDiagnostic[] {
  const diagnostics: ProjectDiagnostic[] = [];
  const seen = new Set<string>();
  const add = (
    file: string,
    line: number,
    column: number,
    severityRaw: string,
    message: string,
    code?: string,
  ) => {
    const cleanFile = normalizeFilePath(file, workspace);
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

  for (const rawLine of lines) {
    const line = rawLine;
    // Rust cargo: "error[E0308]: mismatched types" followed by " --> src/main.rs:3:5"
    const rustHead = /^\s*(error|warning)(?:\[([A-Z]\d+)\])?:\s*(.+)$/.exec(line);
    if (rustHead && !/^\s*\d/.test(line)) {
      pendingRust = { severity: group(rustHead, 1), code: group(rustHead, 2), message: group(rustHead, 3) };
      // Also handle single-line "error: msg" from rustc without location? skip.
      continue;
    }
    const rustLoc = /^\s*-->\s+(.+?):(\d+):(\d+)\s*$/.exec(line);
    if (rustLoc && pendingRust) {
      add(group(rustLoc, 1), Number(group(rustLoc, 2)), Number(group(rustLoc, 3)), pendingRust.severity, pendingRust.message, pendingRust.code);
      pendingRust = undefined;
      continue;
    }

    // TypeScript: path(line,col): error TS1234: message
    let m = /^(.+?)\((\d+),(\d+)\):\s+(error|warning|info)\s+(TS\d+):\s*(.*)$/.exec(line);
    if (m) {
      add(group(m, 1), Number(group(m, 2)), Number(group(m, 3)), group(m, 4), group(m, 6), group(m, 5));
      continue;
    }
    // TypeScript pretty: path:line:col - error TS1234: message
    m = /^(.+?):(\d+):(\d+)\s+-\s+(error|warning|info)\s+(TS\d+):\s*(.*)$/.exec(line);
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
    // eslint stylish-ish: "  12:4  error  message  rule"
    const eslint = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)(?:\s{2,}(\S+))?\s*$/.exec(line);
    if (eslint) {
      add("<eslint>", Number(group(eslint, 1)), Number(group(eslint, 2)), group(eslint, 3), group(eslint, 4), group(eslint, 5));
    }
  }
  diagnostics.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.column - b.column ||
      a.severity.localeCompare(b.severity),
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

export function parseGitStatusBranch(line: string): Pick<GitStatus, "branch" | "upstream" | "ahead" | "behind" | "detached"> {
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
  { kind: "secret-assignment", regex: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*["'][^"'\s]{6,}["']/i },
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
