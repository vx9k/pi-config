// find.ts — pure fd argv building, NUL-safe path parsing, fuzzy ranking and
// model-facing formatting. No pi imports, no I/O.

export type FindKind = "file" | "dir" | "symlink";

export interface FindParams {
  /** Glob pattern, e.g. every TypeScript file under a tree. */
  pattern?: string;
  /** Search root; relative to the tool cwd or absolute. */
  path?: string;
  /** Fuzzy filter applied to the resulting paths. */
  query?: string;
  type?: FindKind;
  /** One or more file extensions without the dot. */
  extension?: string | string[];
  maxDepth?: number;
  /** fd size filter, e.g. "+1M", "-10k". */
  minSize?: string;
  /** fd mtime filter, e.g. "1d", "2h", "2024-01-01". */
  changedWithin?: string;
  exclude?: string | string[];
  hidden?: boolean;
  follow?: boolean;
  limit?: number;
}

export interface FindBuildOptions {
  /** Absolute, policy-validated search root. */
  root: string;
  respectGitignore: boolean;
  /** Emit NUL-separated paths (default true; false for fzf pipelines). */
  nul?: boolean;
}

function asArray(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value.filter((v) => v.length > 0) : value.length > 0 ? [value] : [];
}

/** Build the fd argv (without the binary). `-0` keeps odd filenames intact. */
export function buildFindArgs(params: FindParams, opts: FindBuildOptions): string[] {
  const args = ["--color=never"];
  if (opts.nul !== false) args.push("--print0");

  if (params.hidden) args.push("--hidden");
  if (params.follow) args.push("--follow");
  if (!opts.respectGitignore) args.push("--no-ignore");
  if (params.type) args.push("--type", params.type);
  if (typeof params.maxDepth === "number" && params.maxDepth > 0) {
    args.push("--max-depth", String(Math.trunc(params.maxDepth)));
  }
  for (const extension of asArray(params.extension)) args.push("--extension", extension);
  for (const exclude of asArray(params.exclude)) args.push("--exclude", exclude);
  if (params.minSize) args.push("--size", params.minSize);
  if (params.changedWithin) args.push("--changed-within", params.changedWithin);

  // fd treats a lone positional as the pattern, so a match-all `.` is always
  // present. With a glob, `-g` switches the pattern's interpretation.
  if (params.pattern && params.pattern.length > 0) args.push("--glob", params.pattern, opts.root);
  else args.push(".", opts.root);
  return args;
}

/** Split NUL-separated (fd -0) or newline-separated output into paths. */
export function parsePathList(stdout: string): string[] {
  const separator = stdout.includes("\0") ? "\0" : "\n";
  return stdout
    .split(separator)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function isBoundary(previous: string): boolean {
  return previous === "" || "/._- ".includes(previous);
}

/**
 * Fuzzy subsequence score. Higher is better, -1 means no match. Rewards
 * boundary starts, consecutive runs and exact case; mildly prefers shorter
 * paths so `foo.ts` outranks `deep/nested/foo.ts`.
 */
export function fuzzyScore(query: string, item: string): number {
  if (query.length === 0) return 0;
  const needle = query.toLowerCase();
  const haystack = item.toLowerCase();
  let queryIndex = 0;
  let score = 0;
  let previousIndex = -1;

  for (let i = 0; i < haystack.length && queryIndex < needle.length; i++) {
    if (haystack[i] !== needle[queryIndex]) continue;
    let bonus = 1;
    const previous = haystack.charAt(i - 1); // "" when i === 0
    if (isBoundary(previous)) bonus += 8;
    if (item[i] === query[queryIndex]) bonus += 1;
    if (previousIndex >= 0 && i === previousIndex + 1) bonus += 4;
    score += bonus;
    previousIndex = i;
    queryIndex++;
  }

  if (queryIndex < needle.length) return -1;
  return score - Math.floor(item.length / 8);
}

/** Rank candidates by fuzzy score, filtering out non-matches. */
export function fuzzyRank(items: string[], query: string, limit: number): string[] {
  if (query.trim().length === 0) return items.slice(0, limit);
  const scored: { item: string; score: number }[] = [];
  for (const item of items) {
    const score = fuzzyScore(query, item);
    if (score >= 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || a.item.length - b.item.length || a.item.localeCompare(b.item));
  return scored.slice(0, limit).map((entry) => entry.item);
}

/** POSIX single-quote escaping for shellCommand pipelines. */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface FindFormatOptions {
  maxResults: number;
  maxBytes: number;
  formatPath?: (path: string) => string;
}

/** One path per line, with a truncation footer when capped. */
export function formatFind(paths: string[], opts: FindFormatOptions): string {
  const display = opts.formatPath ?? ((path: string) => path);
  const cap = Math.max(1, opts.maxResults);
  const shown = paths.slice(0, cap);
  const hidden = paths.length - shown.length;
  const lines = shown.map(display);
  if (hidden > 0) lines.push(`… ${hidden} more paths (limit ${cap})`);
  const body = lines.join("\n");
  if (Buffer.byteLength(body, "utf8") <= opts.maxBytes) return body;
  let cut = body.slice(0, opts.maxBytes);
  const lastNewline = cut.lastIndexOf("\n");
  if (lastNewline > opts.maxBytes * 0.5) cut = cut.slice(0, lastNewline);
  return `${cut}\n… output truncated to ${opts.maxBytes} bytes`;
}
