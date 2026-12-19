// git.ts — structured, sandbox-aware git operations.
import { isAbsolute, relative, resolve, sep } from "node:path";
import { isInside, resolveWritableDir } from "../sandbox/guard.ts";
import { findExecutable, runSandboxed, type RunResult, type SandboxRuntime } from "../shared/sandbox.ts";
import type { DevtoolsConfig } from "./config.ts";
import {
  parseGitBranches,
  parseGitStatusPorcelain,
  parseNumstat,
  type GitBranchInfo,
  type GitStatus,
  type NumstatEntry,
} from "./parsers.ts";

export interface GitContext {
  agentDir: string;
  workspace: string;
  runtime: SandboxRuntime;
  config: DevtoolsConfig;
  signal?: AbortSignal | undefined;
}

export interface GitRunOptions {
  timeoutSec?: number | undefined;
  network?: boolean;
  maxOutputBytes?: number;
  env?: Record<string, string>;
  argsPrefix?: string[];
}

export async function runGit(
  ctx: GitContext,
  args: readonly string[],
  options: GitRunOptions = {},
): Promise<RunResult> {
  const git = findExecutable("git", ctx.runtime.user);
  if (!git) throw new Error("git executable not found on PATH.");
  const cfg = ctx.config.git;
  const env = {
    CI: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    GIT_PAGER: "cat",
    PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
    ...cfg.env,
    ...(options.env ?? {}),
  };
  return await runSandboxed({
    agentDir: ctx.agentDir,
    workspace: ctx.workspace,
    runtime: ctx.runtime,
    cwd: ctx.workspace,
    network: options.network ?? cfg.network,
    extraReadOnly: cfg.extraReadOnly,
    extraWritable: cfg.extraWritable,
    env,
    argv: [git, "--no-pager", "-c", "color.ui=false", ...(options.argsPrefix ?? []), ...args],
    timeoutSec: options.timeoutSec ?? cfg.timeoutSec,
    maxOutputBytes: options.maxOutputBytes ?? 64 * 1024,
    signal: ctx.signal,
    kind: "git",
  });
}

export function gitFailure(result: RunResult, label: string): Error {
  const detail = result.error
    ? result.error
    : result.timedOut
      ? `timed out after ${Math.round(result.durationMs)}ms`
      : result.aborted
        ? "aborted"
        : `exit ${result.exitCode ?? "?"}`;
  const output = (result.stderr || result.stdout || result.combined || "").trim().slice(-2000);
  return new Error(`git ${label} failed (${detail})${output ? `:\n${output}` : ""}`);
}

export function isGitOk(result: RunResult): boolean {
  return result.ok && !result.error && !result.timedOut && !result.aborted;
}

export interface UntrackedReview {
  files: NumstatEntry[];
  diff: string;
  truncated: boolean;
}

const MAX_UNTRACKED_REVIEW_FILES = 100;

/** Build diff/numstat data for untracked files with `git diff --no-index` (no index mutation). */
export async function collectUntrackedReview(
  ctx: GitContext,
  untracked: readonly string[],
  safePaths: readonly string[],
  budget: number,
  runner: typeof runGit = runGit,
): Promise<UntrackedReview> {
  const nullDevice = ctx.runtime.platform.isWindows ? "NUL" : "/dev/null";
  const matchesFilter = (path: string) =>
    safePaths.length === 0 ||
    safePaths.some(
      (filter) => filter === "." || path === filter || path.startsWith(filter.endsWith("/") ? filter : `${filter}/`),
    );
  const files: NumstatEntry[] = [];
  const chunks: string[] = [];
  let used = 0;
  let truncated = false;
  let processed = 0;
  for (const path of untracked) {
    if (!matchesFilter(path)) continue;
    if (processed >= MAX_UNTRACKED_REVIEW_FILES) {
      truncated = true;
      break;
    }
    if (used >= budget) {
      truncated = true;
      break;
    }
    processed += 1;
    const statResult = await runner(ctx, ["diff", "--no-index", "--numstat", "--", nullDevice, path], {
      network: false,
      maxOutputBytes: 4096,
    });
    if (statResult.error || (statResult.exitCode !== null && statResult.exitCode > 1)) continue;
    const [entry] = parseNumstat(statResult.stdout);
    files.push(entry ? { ...entry, path } : { path, insertions: 0, deletions: 0, binary: false });
    const remaining = Math.max(1024, budget - used);
    const diffResult = await runner(ctx, ["diff", "--no-index", "--", nullDevice, path], {
      network: false,
      maxOutputBytes: remaining,
    });
    if (diffResult.error || (diffResult.exitCode !== null && diffResult.exitCode > 1)) continue;
    const text = diffResult.stdout.trimEnd();
    if (!text) continue;
    chunks.push(text);
    used += Buffer.byteLength(text);
    if (diffResult.truncated) truncated = true;
  }
  return { files, diff: chunks.join("\n"), truncated };
}

function isDenied(path: string, runtime: SandboxRuntime): boolean {
  return [...runtime.policy.denyLexical, ...runtime.policy.denyCanonical].some((d) => isInside(path, d));
}

export async function validateGitPaths(
  rawPaths: readonly string[],
  ctx: Pick<GitContext, "workspace" | "runtime">,
): Promise<string[]> {
  const out: string[] = [];
  for (const rawInput of rawPaths) {
    const raw = rawInput.trim().replace(/^@/, "");
    if (!raw) continue;
    if (raw.includes("\0") || /[\r\n]/.test(raw)) throw new Error(`Invalid git path: ${JSON.stringify(raw)}`);
    if (raw.startsWith("-")) throw new Error(`Invalid git path (looks like an option): ${raw}`);
    if (raw.startsWith(":")) throw new Error(`Git pathspec magic is not allowed: ${raw}`);
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(ctx.workspace, raw);
    if (!isInside(abs, ctx.workspace)) {
      throw new Error(`Git path is outside workspace: ${raw}`);
    }
    if (isDenied(abs, ctx.runtime)) {
      throw new Error(`Git path is protected/denied: ${raw}`);
    }
    let candidate: string;
    try {
      candidate = await resolveWritableDir(abs, ctx.runtime.policy);
    } catch {
      throw new Error(`Git path escapes workspace or is protected/denied: ${raw}`);
    }
    if (!isInside(candidate, ctx.workspace)) {
      throw new Error(`Git path escapes workspace: ${raw}`);
    }
    if (isDenied(candidate, ctx.runtime)) {
      throw new Error(`Git path is protected/denied: ${raw}`);
    }
    const rel = relative(ctx.workspace, candidate) || ".";
    if (rel.startsWith(".." + sep) || rel === "..") throw new Error(`Git path escapes workspace: ${raw}`);
    // Git accepts both separators; normalize so tool output is identical on
    // Windows and POSIX and matches git's own status paths.
    out.push(rel.split(sep).join("/"));
  }
  return out;
}

export async function getGitStatus(ctx: GitContext): Promise<{ result: RunResult; status: GitStatus }> {
  const result = await runGit(ctx, ["status", "--porcelain=v1", "--branch"]);
  if (!isGitOk(result)) throw gitFailure(result, "status");
  return { result, status: parseGitStatusPorcelain(result.stdout) };
}

export async function getGitBranches(ctx: GitContext): Promise<{ result: RunResult; branches: GitBranchInfo[] }> {
  const result = await runGit(ctx, [
    "branch",
    "--list",
    "--format=%(HEAD)%09%(refname:short)%09%(upstream:short)%09%(objectname:short)%09%(subject)",
  ]);
  if (!isGitOk(result)) throw gitFailure(result, "branch --list");
  return { result, branches: parseGitBranches(result.stdout) };
}

/** Recursive untracked file list (unlike porcelain status, which collapses new directories). */
export async function getUntrackedFiles(ctx: GitContext, runner: typeof runGit = runGit): Promise<string[]> {
  const result = await runner(ctx, ["ls-files", "--others", "--exclude-standard", "-z"], { network: false });
  if (!isGitOk(result)) return [];
  return result.stdout.split("\0").filter((path) => path !== "");
}

/** Tracked changes plus untracked files, relative to the workspace. */
export async function getChangedFiles(ctx: GitContext, runner: typeof runGit = runGit): Promise<string[]> {
  const nullDevice = ctx.runtime.platform.isWindows ? "NUL" : "/dev/null";
  const head = await runner(ctx, ["rev-parse", "--verify", "--quiet", "HEAD"], { network: false });
  let base = "HEAD";
  if (!isGitOk(head)) {
    const empty = await runner(ctx, ["hash-object", "-t", "tree", nullDevice], { network: false });
    if (!isGitOk(empty)) return [];
    base = empty.stdout.trim();
  }
  const diff = await runner(ctx, ["diff", "--name-only", "-z", base], { network: false });
  const tracked = isGitOk(diff) ? diff.stdout.split("\0").filter((path) => path !== "") : [];
  const untracked = await getUntrackedFiles(ctx, runner);
  return [...new Set([...tracked, ...untracked])];
}

/** Best-effort default review base: upstream, origin/HEAD, then origin/main|master|local main|master. */
export async function detectDefaultBase(ctx: GitContext, runner: typeof runGit = runGit): Promise<string | undefined> {
  const upstream = await runner(ctx, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], {
    network: false,
  });
  if (isGitOk(upstream) && upstream.stdout.trim() !== "") return upstream.stdout.trim();
  const originHead = await runner(ctx, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"], { network: false });
  if (isGitOk(originHead)) {
    const ref = originHead.stdout.trim();
    if (ref.startsWith("refs/remotes/")) return ref.slice("refs/remotes/".length);
  }
  for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
    const verify = await runner(ctx, ["rev-parse", "--verify", "--quiet", candidate], { network: false });
    if (isGitOk(verify)) return candidate;
  }
  return undefined;
}

export function formatGitStatus(status: GitStatus): string {
  const lines: string[] = [];
  const tracking =
    status.upstream !== undefined || status.ahead > 0 || status.behind > 0
      ? ` (${status.upstream ?? "no upstream"}${status.ahead ? `, ahead ${status.ahead}` : ""}${status.behind ? `, behind ${status.behind}` : ""})`
      : "";
  lines.push(`Branch: ${status.branch}${status.detached ? " (detached)" : ""}${tracking}`);
  if (status.conflicted.length > 0) {
    lines.push(`Conflicted (${status.conflicted.length}):`);
    for (const item of status.conflicted) lines.push(`  ${item.status} ${item.path}`);
  }
  if (status.staged.length > 0) {
    lines.push(`Staged (${status.staged.length}):`);
    for (const item of status.staged) lines.push(`  ${item.status} ${item.path}`);
  }
  if (status.unstaged.length > 0) {
    lines.push(`Unstaged (${status.unstaged.length}):`);
    for (const item of status.unstaged) lines.push(`  ${item.status} ${item.path}`);
  }
  if (status.untracked.length > 0) {
    lines.push(`Untracked (${status.untracked.length}):`);
    for (const path of status.untracked) lines.push(`  ? ${path}`);
  }
  if (
    status.conflicted.length === 0 &&
    status.staged.length === 0 &&
    status.unstaged.length === 0 &&
    status.untracked.length === 0
  ) {
    lines.push("Working tree clean.");
  }
  return lines.join("\n");
}

export function formatGitBranches(branches: readonly GitBranchInfo[]): string {
  if (branches.length === 0) return "No branches.";
  return branches
    .map((b) => {
      const marker = b.current ? "* " : "  ";
      const upstream = b.upstream ? ` -> ${b.upstream}` : "";
      const commit = b.commit ? ` ${b.commit}` : "";
      const subject = b.subject ? ` ${b.subject}` : "";
      return `${marker}${b.name}${upstream}${commit}${subject}`;
    })
    .join("\n");
}

export function parseGitVersion(output: string): string | null {
  const match = /git version\s+(\S+)/.exec(output);
  return match?.[1] ?? null;
}

const PROBE_TTL_MS = 5 * 60_000;
const PROBE_MISSING_TTL_MS = 30_000;

export interface GitProbe {
  available: boolean;
  executable: string | null;
  version: string | null;
  error: string | null;
}

interface CachedGitProbe {
  checkedAt: number;
  probe: GitProbe;
}

const probeCache = new Map<string, CachedGitProbe>();

/** Probe the installed git version; results are cached briefly. */
export async function probeGit(ctx: GitContext, options: { force?: boolean } = {}): Promise<GitProbe> {
  const executable = findExecutable("git", ctx.runtime.user) ?? null;
  const key = executable ?? "<missing>";
  const cached = probeCache.get(key);
  const ttl = cached?.probe.available ? PROBE_TTL_MS : PROBE_MISSING_TTL_MS;
  if (!options.force && cached && Date.now() - cached.checkedAt < ttl) return cached.probe;

  let version: string | null = null;
  let error: string | null = null;
  if (executable) {
    try {
      const result = await runGit(ctx, ["--version"], { network: false, timeoutSec: 15, maxOutputBytes: 8 * 1024 });
      version = parseGitVersion(result.combined || result.stdout || result.stderr);
      if (!version) error = result.error ?? `git --version exited ${result.exitCode ?? "?"}`;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }
  const probe: GitProbe = {
    available: executable !== null,
    executable,
    version,
    error,
  };
  probeCache.set(key, { checkedAt: Date.now(), probe });
  return probe;
}

export function validateRef(ref: string): string {
  const clean = ref.trim();
  if (
    !clean ||
    clean.startsWith("-") ||
    /[\s\0;`$|&<>]/.test(clean) ||
    /[:?*[\\]/.test(clean) ||
    clean.includes("..")
  ) {
    throw new Error(`Invalid git ref: ${JSON.stringify(ref)}`);
  }
  return clean;
}

export interface GitHelpOptions {
  topic?: string | undefined;
}

/** Build `git help -a` (topic omitted) or `git <topic> -h` (portable, no man page needed). */
export function buildGitHelpArgs(options: GitHelpOptions = {}): string[] {
  const topic = options.topic?.trim();
  if (!topic) return ["help", "-a"];
  const tokens = topic.split(/\s+/);
  if (tokens.length > 4) throw new Error("git help topic is too long (max 4 words).");
  for (const token of tokens) {
    if (!/^[a-z][a-z0-9-]*$/.test(token)) {
      throw new Error(`Invalid git help topic: ${JSON.stringify(options.topic)}`);
    }
  }
  return [...tokens, "-h"];
}

export interface GitRunArgsOptions {
  /** Top-level git command; omit to pass a full argv including global options. */
  command?: string | undefined;
  args?: readonly string[] | undefined;
}

/** Build argv for the generic `run` escape hatch (no shell). */
export function buildGitRunArgs(options: GitRunArgsOptions = {}): string[] {
  const command = options.command?.trim();
  const argv: string[] = [];
  if (command) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]*$/.test(command)) {
      throw new Error(`Invalid git command: ${JSON.stringify(options.command)}`);
    }
    argv.push(command);
  }
  for (const arg of options.args ?? []) {
    if (/[\0\r\n]/.test(arg)) throw new Error("Invalid git argument.");
    argv.push(arg);
  }
  if (argv.length === 0) throw new Error("git run requires a command or at least one argument.");
  return argv;
}

export interface GitCommitOptions {
  message?: string | undefined;
  all?: boolean | undefined;
  amend?: boolean | undefined;
  noEdit?: boolean | undefined;
  allowEmpty?: boolean | undefined;
  sign?: boolean | undefined;
  skipHooks?: boolean | undefined;
}

export function buildCommitCommand(options: GitCommitOptions): { argsPrefix: string[]; args: string[] } {
  const message = options.message?.trim();
  if (!message && !options.amend && !options.noEdit) {
    throw new Error("git commit requires a non-empty message (or amend/noEdit).");
  }
  const args = ["commit"];
  if (message) args.push("-m", message);
  if (options.all) args.push("-a");
  if (options.amend) args.push("--amend");
  if (!message && (options.amend || options.noEdit)) args.push("--no-edit");
  if (options.allowEmpty) args.push("--allow-empty");
  if (options.sign === true) args.push("-S");
  if (options.skipHooks) args.push("--no-verify");
  const argsPrefix = options.sign === false ? ["-c", "commit.gpgsign=false"] : [];
  return { argsPrefix, args };
}

export interface GitFetchOptions {
  remote?: string | undefined;
  all?: boolean | undefined;
  prune?: boolean | undefined;
  tags?: boolean | undefined;
}

export function buildFetchArgs(options: GitFetchOptions = {}): string[] {
  const args = ["fetch"];
  if (options.all) args.push("--all");
  if (options.prune) args.push("--prune");
  if (options.tags) args.push("--tags");
  if (options.remote) {
    if (options.all) throw new Error("git fetch cannot combine all and a remote.");
    args.push(validateRef(options.remote));
  }
  return args;
}

export interface GitPullOptions {
  remote?: string | undefined;
  branch?: string | undefined;
  rebase?: boolean | undefined;
  ffOnly?: boolean | undefined;
}

export function buildPullArgs(options: GitPullOptions = {}): string[] {
  const args = ["pull"];
  if (options.rebase) args.push("--rebase");
  if (options.ffOnly) args.push("--ff-only");
  if (options.branch && !options.remote) throw new Error("git pull branch requires a remote.");
  if (options.remote) args.push(validateRef(options.remote));
  if (options.branch) args.push(validateRef(options.branch));
  return args;
}

export interface GitPushOptions {
  remote?: string | undefined;
  branch?: string | undefined;
  setUpstream?: boolean | undefined;
  forceWithLease?: boolean | undefined;
  tags?: boolean | undefined;
  dryRun?: boolean | undefined;
}

export function buildPushArgs(options: GitPushOptions = {}): string[] {
  const args = ["push"];
  if (options.setUpstream) args.push("-u");
  if (options.forceWithLease) args.push("--force-with-lease");
  if (options.dryRun) args.push("--dry-run");
  if (options.tags) args.push("--tags");
  if (options.branch && !options.remote) throw new Error("git push branch requires a remote.");
  if (options.remote) args.push(validateRef(options.remote));
  if (options.branch) args.push(validateRef(options.branch));
  return args;
}

export interface GitCheckoutOptions {
  branch?: string | undefined;
  ref?: string | undefined;
  create?: boolean | undefined;
  startPoint?: string | undefined;
}

export function buildCheckoutArgs(options: GitCheckoutOptions): string[] {
  const target = options.branch ?? options.ref;
  if (!target) throw new Error("git checkout requires a branch or ref.");
  if (options.startPoint && !options.create) throw new Error("git checkout startPoint requires create=true.");
  const args = ["checkout"];
  if (options.create) args.push("-b");
  args.push(validateRef(target));
  if (options.startPoint) args.push(validateRef(options.startPoint));
  return args;
}

export interface GitTagOptions {
  name: string;
  message?: string | undefined;
  annotated?: boolean | undefined;
  sign?: boolean | undefined;
  ref?: string | undefined;
}

export function buildTagCommand(options: GitTagOptions): { argsPrefix: string[]; args: string[] } {
  const name = validateRef(options.name);
  const message = options.message?.trim();
  const needsMessage = Boolean(options.annotated || options.sign === true || message);
  if (needsMessage && !message) {
    throw new Error("Annotated/signed git tags require a non-empty message.");
  }
  const args = ["tag"];
  if (options.sign === true) args.push("-s");
  else if (needsMessage) args.push("-a");
  if (message) args.push("-m", message);
  args.push(name);
  if (options.ref) args.push(validateRef(options.ref));
  const argsPrefix = options.sign === false ? ["-c", "tag.gpgsign=false"] : [];
  return { argsPrefix, args };
}

export type GitStashAction = "push" | "list" | "pop" | "apply" | "drop" | "show";

export interface GitStashOptions {
  stashAction?: GitStashAction | undefined;
  message?: string | undefined;
  includeUntracked?: boolean | undefined;
  stashRef?: string | undefined;
}

function validateStashRef(raw: string): string {
  const clean = raw.trim();
  if (!/^(?:stash@\{\d+\}|\d+)$/.test(clean)) {
    throw new Error(`Invalid stash ref: ${JSON.stringify(raw)}`);
  }
  return clean;
}

export function buildStashArgs(options: GitStashOptions = {}): string[] {
  const action = options.stashAction ?? "push";
  if (action === "push") {
    const args = ["stash", "push"];
    if (options.includeUntracked) args.push("-u");
    if (options.message?.trim()) args.push("-m", options.message.trim());
    return args;
  }
  if (action === "list") return ["stash", "list"];
  const args = ["stash", action];
  if (options.stashRef) args.push(validateStashRef(options.stashRef));
  return args;
}
