// git.ts — worktree operations with an injectable command runner.

import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  branchName,
  parseWorktreeList,
  validateWorktreeName,
  worktreePath,
  type WorktreeEntry,
} from "./ops.ts";

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export interface WorktreeRunner {
  run(args: readonly string[]): Promise<CommandResult>;
}

export interface CreatedWorktree {
  name: string;
  path: string;
  branch: string;
  base: string;
}

function failure(result: CommandResult, args: readonly string[]): Error {
  const detail = result.stderr.trim();
  return new Error(
    `git ${args.join(" ")} failed${detail !== "" ? `: ${detail.slice(-1500)}` : ` (exit ${String(result.exitCode)})`}`,
  );
}

export async function createWorktree(options: {
  runner: WorktreeRunner;
  workspace: string;
  directory: string;
  prefix: string;
  name: string;
  base?: string | undefined;
}): Promise<CreatedWorktree> {
  const name = validateWorktreeName(options.name);
  const path = worktreePath(options.workspace, options.directory, name);
  const branch = branchName(options.prefix, name);
  const base = options.base ?? "HEAD";
  if (base.startsWith("-")) throw new Error("worktree: base must not look like an option.");
  if (existsSync(path)) throw new Error(`worktree: path already exists: ${path}`);
  const baseCheck = await options.runner.run(["rev-parse", "--verify", `${base}^{commit}`]);
  if (!baseCheck.ok) throw new Error(`worktree: base "${base}" does not resolve to a commit.`);
  const branchCheck = await options.runner.run(["rev-parse", "--verify", `refs/heads/${branch}`]);
  if (branchCheck.ok) throw new Error(`worktree: branch "${branch}" already exists.`);
  const add = await options.runner.run(["worktree", "add", "-b", branch, "--", path, base]);
  if (!add.ok) throw failure(add, ["worktree", "add"]);
  return { name, path, branch, base };
}

export async function listWorktrees(
  runner: WorktreeRunner,
  prefix: string,
): Promise<(WorktreeEntry & { ours: boolean; name: string | undefined })[]> {
  const result = await runner.run(["worktree", "list", "--porcelain"]);
  if (!result.ok) throw failure(result, ["worktree", "list"]);
  return parseWorktreeList(result.stdout).map((entry) => {
    const ours = entry.branch?.startsWith(prefix) === true;
    return {
      ...entry,
      ours,
      name: ours && entry.branch ? entry.branch.slice(prefix.length) : undefined,
    };
  });
}

export async function worktreeDirty(runner: WorktreeRunner, path: string): Promise<boolean> {
  const result = await runner.run(["-C", path, "status", "--porcelain=v1"]);
  if (!result.ok) throw failure(result, ["-C", path, "status"]);
  return result.stdout.trim() !== "";
}

export async function diffWorktree(
  runner: WorktreeRunner,
  path: string,
  maxBytes = 20000,
): Promise<{ text: string; dirty: boolean }> {
  const status = await runner.run(["-C", path, "status", "--porcelain=v1"]);
  const diff = await runner.run(["-C", path, "diff", "--stat"]);
  const patch = await runner.run(["-C", path, "diff"]);
  if (!status.ok) throw failure(status, ["-C", path, "status"]);
  if (!diff.ok) throw failure(diff, ["-C", path, "diff", "--stat"]);
  if (!patch.ok) throw failure(patch, ["-C", path, "diff"]);
  const text = [
    `# ${basename(path)}`,
    status.stdout.trim() === "" ? "(clean)" : status.stdout.trim(),
    diff.stdout.trim(),
    patch.stdout.trim(),
  ]
    .filter((part) => part !== "")
    .join("\n");
  return {
    text: text.length > maxBytes ? `${text.slice(0, maxBytes)}\n… diff truncated` : text,
    dirty: status.stdout.trim() !== "",
  };
}

export async function findWorktree(
  runner: WorktreeRunner,
  workspace: string,
  prefix: string,
  name: string,
): Promise<WorktreeEntry & { ours: boolean; path: string }> {
  const wanted = validateWorktreeName(name);
  const entries = await listWorktrees(runner, prefix);
  const match = entries.find(
    (entry) =>
      entry.ours &&
      (entry.name === wanted ||
        basename(entry.path) === wanted ||
        resolve(entry.path) === resolve(workspace, wanted)),
  );
  if (!match) throw new Error(`worktree: no worktree named "${name}".`);
  return match;
}

export async function removeWorktree(options: {
  runner: WorktreeRunner;
  workspace: string;
  prefix: string;
  name: string;
  force?: boolean | undefined;
}): Promise<{ path: string; removed: boolean; dirty: boolean }> {
  const entry = await findWorktree(options.runner, options.workspace, options.prefix, options.name);
  const dirty = await worktreeDirty(options.runner, entry.path);
  if (dirty && options.force !== true) {
    throw new Error(`worktree: "${options.name}" has uncommitted changes; pass --force to remove it.`);
  }
  const args = ["worktree", "remove", ...(options.force === true ? ["--force"] : []), "--", entry.path];
  const result = await options.runner.run(args);
  if (!result.ok) throw failure(result, args);
  return { path: entry.path, removed: true, dirty };
}
