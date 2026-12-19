// git.ts — sandboxed git runner shared by repo-map, checkpoints and worktrees.
//
// `runSandboxed` enforces the sandbox permission policy (an untrusted folder
// fails closed) and the platform process sandbox. Callers that need a
// read-only operation pass `readOnly: true`; the workspace is still the only
// writable mount, so read-only is advisory by argv choice.

import { createSandboxRuntime, findExecutable, runSandboxed, type RunResult, type SandboxRuntime } from "./sandbox.ts";

export interface GitRunner {
  readonly workspace: string;
  run(args: readonly string[], options?: GitRunOptions): Promise<RunResult>;
  /** Trimmed stdout; throws with stderr on failure. */
  text(args: readonly string[], options?: GitRunOptions): Promise<string>;
  head(): Promise<string | null>;
  remotes(): Promise<string[]>;
  toplevel(): Promise<string | null>;
  changedFiles(): Promise<string[]>;
}

export interface GitRunOptions {
  timeoutSec?: number | undefined;
  network?: boolean | undefined;
  maxOutputBytes?: number | undefined;
  env?: Record<string, string> | undefined;
  signal?: AbortSignal | undefined;
  /** Reject option-like refs/paths (default true for callers' safety). */
  argsPrefix?: readonly string[] | undefined;
}

export interface GitRunnerOptions {
  agentDir: string;
  workspace: string;
  runtime?: SandboxRuntime | undefined;
  signal?: AbortSignal | undefined;
  timeoutSec?: number | undefined;
}

const SAFE_ENV = {
  CI: "1",
  NO_COLOR: "1",
  FORCE_COLOR: "0",
  GIT_PAGER: "cat",
  PAGER: "cat",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "1",
};

function failure(result: RunResult, args: readonly string[]): Error {
  const detail = result.error
    ? result.error
    : result.timedOut
      ? "timed out"
      : result.aborted
        ? "aborted"
        : `exit ${result.exitCode ?? "?"}`;
  const output = (result.stderr || result.stdout || result.combined || "").trim().slice(-2000);
  return new Error(`git ${args.join(" ")} failed (${detail})${output ? `:\n${output}` : ""}`);
}

export async function createGitRunner(options: GitRunnerOptions): Promise<GitRunner> {
  const runtime = options.runtime ?? (await createSandboxRuntime(options.agentDir, options.workspace));
  const git = findExecutable("git", runtime.user);
  if (!git) throw new Error("git executable not found on PATH.");
  const timeoutSec = options.timeoutSec ?? 60;
  const run = async (args: readonly string[], runOptions: GitRunOptions = {}): Promise<RunResult> =>
    await runSandboxed({
      agentDir: options.agentDir,
      workspace: options.workspace,
      runtime,
      cwd: options.workspace,
      network: runOptions.network ?? false,
      env: { ...SAFE_ENV, ...(runOptions.env ?? {}) },
      argv: [git, "--no-pager", "-c", "color.ui=false", ...(runOptions.argsPrefix ?? []), ...args],
      timeoutSec: runOptions.timeoutSec ?? timeoutSec,
      maxOutputBytes: runOptions.maxOutputBytes ?? 256 * 1024,
      signal: runOptions.signal ?? options.signal,
      kind: "git",
    });
  return {
    workspace: options.workspace,
    run,
    async text(args, runOptions) {
      const result = await run(args, runOptions);
      if (!result.ok || result.error) throw failure(result, args);
      return result.stdout.trim();
    },
    async head() {
      const result = await run(["rev-parse", "--verify", "HEAD"]);
      return result.ok ? result.stdout.trim() || null : null;
    },
    async remotes() {
      const result = await run(["remote", "-v"]);
      if (!result.ok) return [];
      const urls: string[] = [];
      for (const line of result.stdout.split("\n")) {
        const match = /^\S+\s+(\S+)\s+\(fetch\)$/.exec(line.trim());
        if (match?.[1] && !urls.includes(match[1])) urls.push(match[1]);
      }
      return urls;
    },
    async toplevel() {
      const result = await run(["rev-parse", "--show-toplevel"]);
      return result.ok ? result.stdout.trim() || null : null;
    },
    async changedFiles() {
      const result = await run(["status", "--porcelain=v1", "-z"]);
      if (!result.ok) return [];
      const files: string[] = [];
      for (const entry of result.stdout.split("\u0000")) {
        if (entry.length < 4) continue;
        const raw = entry.slice(3);
        const path = raw.includes(" -> ") ? (raw.split(" -> ").at(-1) ?? raw) : raw;
        if (path !== "") files.push(path);
      }
      return [...new Set(files)].sort();
    },
  };
}
