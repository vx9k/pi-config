// ls.ts — pure eza argv building and output formatting.
//
// eza output is already model-readable text (one entry per line in long mode),
// so the only post-processing needed is capping entries/bytes and reporting the
// truncation, which keeps listings cheap in context.

export interface LsParams {
  /** Directory to list (default: cwd). */
  path?: string;
  /** Include hidden entries (-a). */
  all?: boolean;
  /** Long format with size and mtime (default true). */
  long?: boolean;
  /** Recursive tree view. */
  tree?: boolean;
  /** Tree depth (1-10, default 2, only with tree). */
  level?: number;
  /** Show git status per entry (repo only). */
  gitStatus?: boolean;
  /** Hidden + ignored entries. */
  ignored?: boolean;
  sort?: "name" | "size" | "time" | "extension";
  reverse?: boolean;
  /** Directories before files (default true). */
  dirsFirst?: boolean;
}

export interface LsBuildOptions {
  /** Absolute, policy-validated directory. */
  root: string;
  /** Respect .gitignore/.ignore entries (eza --git-ignore). */
  respectGitignore: boolean;
}

/** Build the eza argv (without the binary). */
export function buildLsArgs(params: LsParams, opts: LsBuildOptions): string[] {
  const args = ["--color=never", "--icons=never", "--time-style=long-iso"];

  if (params.dirsFirst !== false) args.push("--group-directories-first");
  if (params.long !== false) args.push("--long");
  if (params.all) args.push("--all");
  if (params.ignored) args.push("--all", "--no-ignore-glob");
  if (params.gitStatus) args.push("--git");
  if (opts.respectGitignore && !params.ignored) args.push("--git-ignore");
  if (params.sort) args.push(`--sort=${params.sort}`);
  if (params.reverse) args.push("--reverse");

  if (params.tree) {
    const level = Math.min(10, Math.max(1, Math.trunc(params.level ?? 2)));
    args.push("--tree", `--level=${level}`);
  }

  args.push(opts.root);
  return args;
}

export interface LsFormatOptions {
  maxEntries: number;
  maxBytes: number;
}

/** Cap a listing by entries and bytes, with an explicit truncation footer. */
export function formatLs(stdout: string, opts: LsFormatOptions): string {
  const lines = stdout.replace(/\r\n?/g, "\n").split("\n");
  // eza ends long listings with a trailing empty line.
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  const cap = Math.max(1, opts.maxEntries);
  const shown = lines.slice(0, cap);
  const hidden = lines.length - shown.length;
  if (hidden > 0) shown.push(`… ${hidden} more entries (limit ${cap})`);

  const body = shown.join("\n");
  if (Buffer.byteLength(body, "utf8") <= opts.maxBytes) return body;
  let cut = body.slice(0, opts.maxBytes);
  const lastNewline = cut.lastIndexOf("\n");
  if (lastNewline > opts.maxBytes * 0.5) cut = cut.slice(0, lastNewline);
  return `${cut}\n… output truncated to ${opts.maxBytes} bytes`;
}
