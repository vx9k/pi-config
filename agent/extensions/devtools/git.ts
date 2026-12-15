// git.ts — structured, sandbox-aware git operations.
import { isAbsolute, relative, resolve, sep } from "node:path";
import { isInside, resolveWritableDir } from "../sandbox/guard.ts";
import { findExecutable, runSandboxed, type RunResult, type SandboxRuntime } from "../shared/sandbox.ts";
import type { DevtoolsConfig } from "./config.ts";
import {
  parseGitBranches,
  parseGitStatusPorcelain,
  type GitBranchInfo,
  type GitStatus,
} from "./parsers.ts";

export interface GitContext {
  agentDir: string;
  workspace: string;
  runtime: SandboxRuntime;
  config: DevtoolsConfig;
  signal?: AbortSignal;
}

export interface GitRunOptions {
  timeoutSec?: number;
  network?: boolean;
  maxOutputBytes?: number;
  env?: Record<string, string>;
  argsPrefix?: string[];
}

export async function runGit(ctx: GitContext, args: readonly string[], options: GitRunOptions = {}): Promise<RunResult> {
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
    out.push(rel);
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

export function validateRef(ref: string): string {
  const clean = ref.trim();
  if (!clean || clean.startsWith("-") || /[\s\0;`$|&<>]/.test(clean) || /[:?*[\\]/.test(clean) || clean.includes("..")) {
    throw new Error(`Invalid git ref: ${JSON.stringify(ref)}`);
  }
  return clean;
}
