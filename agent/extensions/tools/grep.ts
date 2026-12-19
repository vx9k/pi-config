// grep.ts — pure ripgrep argv building, --json parsing and model-facing
// formatting. No pi imports, no I/O: unit-testable with `node --test`.

export type GrepOutputMode = "content" | "files" | "count";
export type GrepCaseMode = "smart" | "sensitive" | "insensitive";

export interface GrepParams {
  pattern: string;
  /** Search root; relative to the tool cwd or absolute. */
  path?: string | undefined;
  /** Single glob filter (built-in compatible). */
  glob?: string;
  /** Several glob filters. */
  globs?: string[];
  /** ripgrep file type, e.g. "ts", "rust", "py". */
  type?: string;
  case?: GrepCaseMode;
  /** Treat the pattern as a fixed string rather than a regex. */
  fixed?: boolean;
  /** Let `.` match newlines and search across lines. */
  multiline?: boolean;
  /** Context lines around each match. */
  context?: number;
  before?: number;
  after?: number;
  output?: GrepOutputMode;
  /** Cap on matching lines (default from config). */
  maxResults?: number;
  /** Include dotfiles and gitignored-adjacent hidden files. */
  hidden?: boolean;
  /** Search ignored files too (turns off .gitignore/.ignore handling). */
  noIgnore?: boolean;
}

export interface GrepBuildOptions {
  /** Absolute, policy-validated search root. */
  root: string;
  /** Default result cap used by the caller (not encoded in argv). */
  respectGitignore: boolean;
}

/**
 * Build the ripgrep argv (without the binary itself).
 *
 * `--json` is used for content mode because it survives multi-line matches and
 * gives exact line/column data; files/count modes use rg's plain output.
 */
export function buildGrepArgs(params: GrepParams, opts: GrepBuildOptions): string[] {
  const mode: GrepOutputMode = params.output ?? "content";
  const args: string[] = [];

  if (mode === "files") args.push("--files-with-matches");
  else if (mode === "count") args.push("--count");
  else args.push("--json", "--line-number", "--column");

  args.push("--color=never", "--no-messages");

  if (params.multiline) args.push("--multiline", "--multiline-dotall");
  if (params.fixed) args.push("--fixed-strings");
  if (params.hidden) args.push("--hidden");
  if (params.noIgnore || !opts.respectGitignore) args.push("--no-ignore");

  switch (params.case ?? "smart") {
    case "insensitive":
      args.push("--ignore-case");
      break;
    case "sensitive":
      args.push("--case-sensitive");
      break;
    default:
      args.push("--smart-case");
  }

  if (mode === "content") {
    const context = clamp(params.context, 0, 10);
    const before = clamp(params.before, 0, 10);
    const after = clamp(params.after, 0, 10);
    if (before > 0) args.push(`--before-context=${before}`);
    if (after > 0) args.push(`--after-context=${after}`);
    else if (context > 0) args.push(`--context=${context}`);
  }

  if (params.type) args.push(`--type=${params.type}`);
  const globs = [...(params.glob ? [params.glob] : []), ...(params.globs ?? [])];
  for (const glob of globs) {
    if (glob.length > 0) args.push(`--glob=${glob}`);
  }

  // `-e` keeps patterns that start with `-` from being parsed as flags.
  args.push("-e", params.pattern, opts.root);
  return args;
}

function clamp(value: number | undefined, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export interface GrepHit {
  path: string;
  line: number;
  /** 1-based byte column of the first submatch; 0 when unknown. */
  column: number;
  text: string;
  context: boolean;
}

export interface GrepParseResult {
  hits: GrepHit[];
  /** Unique paths with at least one match, in first-seen order. */
  files: string[];
  /** Match counts per path, in first-seen order. */
  counts: { path: string; count: number }[];
  matchCount: number;
}

/**
 * Collapse overlapping context windows. rg can repeat the same physical line
 * for adjacent matches; a match wins over context, later matches on the same
 * line win over earlier duplicates, and one line is rendered once.
 */
export function dedupeGrepHits(hits: readonly GrepHit[]): GrepHit[] {
  const byLine = new Map<string, number>();
  const out: GrepHit[] = [];
  for (const hit of hits) {
    const key = hit.path + "\u0000" + String(hit.line);
    const index = byLine.get(key);
    if (index === undefined) {
      byLine.set(key, out.length);
      out.push(hit);
      continue;
    }
    const existing = out[index];
    if (existing === undefined) continue;
    if (existing.context && !hit.context) out[index] = hit;
    else if (!existing.context && !hit.context) out[index] = hit;
  }
  return out;
}

function decodeField(field: unknown): string {
  if (field === null || typeof field !== "object") return "";
  const record = field as Record<string, unknown>;
  if (typeof record["text"] === "string") return record["text"];
  if (typeof record["bytes"] === "string") {
    try {
      return Buffer.from(record["bytes"], "base64").toString("utf8");
    } catch {
      return "";
    }
  }
  return "";
}

function stripTrailingNewline(text: string): string {
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

/**
 * Parse `rg --json` output. Malformed lines are skipped (rg can interleave
 * warnings on stderr, but a broken line must never lose the whole result).
 */
export function parseGrepJson(stdout: string): GrepParseResult {
  const hits: GrepHit[] = [];
  const files: string[] = [];
  const counts = new Map<string, number>();
  let matchCount = 0;

  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (line.length === 0 || !line.startsWith("{")) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = event["type"];
    if (type !== "match" && type !== "context") continue;
    const data = (event["data"] ?? {}) as Record<string, unknown>;
    const path = decodeField(data["path"]);
    if (!path) continue;
    const text = stripTrailingNewline(decodeField(data["lines"]));
    const lineNumber = typeof data["line_number"] === "number" ? data["line_number"] : 0;
    const submatches = Array.isArray(data["submatches"]) ? data["submatches"] : [];
    const first = (submatches[0] ?? {}) as Record<string, unknown>;
    const column = type === "match" && typeof first["start"] === "number" ? first["start"] + 1 : 0;

    hits.push({ path, line: lineNumber, column, text, context: type === "context" });
    if (type === "match") {
      matchCount++;
      counts.set(path, (counts.get(path) ?? 0) + 1);
      if (!files.includes(path)) files.push(path);
    }
  }

  return {
    hits,
    files,
    counts: [...counts.entries()].map(([path, count]) => ({ path, count })),
    matchCount,
  };
}

export interface GrepFormatOptions {
  mode: GrepOutputMode;
  maxResults: number;
  maxBytes: number;
  /** Path presentation (e.g. relative to the tool cwd). */
  formatPath?: (path: string) => string;
}

/** Parse rg's plain output for `--files-with-matches` and `--count` modes. */
export function parseGrepPlain(stdout: string, mode: GrepOutputMode): GrepParseResult {
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (mode === "count") {
    const counts: { path: string; count: number }[] = [];
    for (const line of lines) {
      const separator = line.lastIndexOf(":");
      if (separator <= 0) continue;
      const path = line.slice(0, separator);
      const count = Number.parseInt(line.slice(separator + 1), 10);
      if (!Number.isFinite(count)) continue;
      counts.push({ path, count });
    }
    return {
      hits: [],
      files: counts.map((entry) => entry.path),
      counts,
      matchCount: counts.reduce((sum, entry) => sum + entry.count, 0),
    };
  }
  return { hits: [], files: lines, counts: [], matchCount: lines.length };
}

const MAX_LINE_CHARS = 400;

function indentMultiline(text: string): string {
  const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
  return trimmed
    .split("\n")
    .map((part, index) =>
      part.length > MAX_LINE_CHARS ? `${part.slice(0, MAX_LINE_CHARS)}…` : index === 0 ? part : `  ${part}`,
    )
    .join("\n");
}

function truncateBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  let cut = text.slice(0, maxBytes);
  const lastNewline = cut.lastIndexOf("\n");
  if (lastNewline > maxBytes * 0.5) cut = cut.slice(0, lastNewline);
  return { text: cut, truncated: true };
}

/**
 * Format a parsed result the way the model expects to read it: ripgrep's own
 * convention (`path:line:col:text` for matches, `path-line-text` for context,
 * `--` between files), or a plain path list for files/count modes.
 */
export function formatGrep(result: GrepParseResult, opts: GrepFormatOptions): string {
  const display = opts.formatPath ?? ((path: string) => path);

  if (opts.mode === "files") {
    const cap = Math.max(1, opts.maxResults);
    const shown = result.files.slice(0, cap);
    const out = shown.map(display).join("\n");
    const hidden = result.files.length - shown.length;
    const body = hidden > 0 ? `${out}\n… ${hidden} more files (limit ${cap})` : out;
    return truncateBytes(body, opts.maxBytes).text;
  }

  if (opts.mode === "count") {
    const cap = Math.max(1, opts.maxResults);
    const shown = result.counts.slice(0, cap);
    const out = shown.map((entry) => `${display(entry.path)}:${entry.count}`).join("\n");
    const hidden = result.counts.length - shown.length;
    const body = hidden > 0 ? `${out}\n… ${hidden} more files (limit ${cap})` : out;
    return truncateBytes(body, opts.maxBytes).text;
  }

  const cap = Math.max(1, opts.maxResults);
  const distinctHits = dedupeGrepHits(result.hits);
  // Keep whole file groups: cut on a match boundary, never mid-group.
  let matchedShown = 0;
  let lastHitIndex = -1;
  for (const [i, hit] of distinctHits.entries()) {
    if (!hit.context) {
      if (matchedShown >= cap) break;
      matchedShown++;
      lastHitIndex = i;
    } else if (lastHitIndex >= 0) {
      lastHitIndex = i;
    }
  }
  const hits = distinctHits.slice(0, lastHitIndex + 1);

  const lines: string[] = [];
  let currentPath = "";
  for (const hit of hits) {
    if (hit.path !== currentPath) {
      if (currentPath !== "") lines.push("--");
      currentPath = hit.path;
    }
    const path = display(hit.path);
    const text = indentMultiline(hit.text);
    if (hit.context) {
      lines.push(`${path}-${hit.line}-${text}`);
    } else if (hit.column > 0) {
      lines.push(`${path}:${hit.line}:${hit.column}:${text}`);
    } else {
      lines.push(`${path}:${hit.line}:${text}`);
    }
  }

  const remaining = result.matchCount - matchedShown;
  const truncatedByCount = remaining > 0;
  if (truncatedByCount) lines.push(`… ${remaining} more matches (limit ${cap})`);

  const body = lines.join("\n");
  const cut = truncateBytes(body, opts.maxBytes);
  return cut.truncated ? `${cut.text}\n… output truncated to ${opts.maxBytes} bytes` : cut.text;
}
