// git.ts — hidden-ref checkpoints without touching the user's index or branch.
//
// Snapshot: a temporary index (GIT_INDEX_FILE) is seeded from HEAD, all tracked
// and untracked non-ignored files are added there, and the resulting tree is
// committed as a dangling commit referenced by refs/pi/checkpoints/<worktree>/<id>.
// The real index, HEAD and branch history are never modified.
//
// Rollback: restore tracked paths from the ref with `git restore --worktree`
// (index untouched), then remove files that did not exist in the snapshot.

import { mkdir, rm, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut?: boolean;
  aborted?: boolean;
  error?: string;
}

export interface CheckpointRunner {
  run(args: readonly string[], env?: Record<string, string>): Promise<CommandResult>;
}

export interface CheckpointInfo {
  id: string;
  ref: string;
  commit: string;
  tree: string;
  label: string;
  createdAt: number;
  worktreeId: string;
}

export interface SnapshotRunner {
  workspace: string;
}

function failure(result: CommandResult, args: readonly string[]): Error {
  const detail = result.error ?? (result.timedOut ? "timed out" : `exit ${result.exitCode ?? "?"}`);
  const output = (result.stderr || result.stdout).trim().slice(-2000);
  return new Error(`git ${args.join(" ")} failed (${detail})${output ? `:\n${output}` : ""}`);
}

async function text(runner: CheckpointRunner, args: readonly string[], env?: Record<string, string>): Promise<string> {
  const result = await runner.run(args, env);
  if (!result.ok) throw failure(result, args);
  return result.stdout.trim();
}

function slug(label: string): string {
  const clean = label
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return clean === "" ? "checkpoint" : clean;
}

async function gitDir(runner: CheckpointRunner, workspace: string): Promise<string> {
  const dir = await text(runner, ["rev-parse", "--absolute-git-dir"]).catch(async () =>
    resolve(workspace, await text(runner, ["rev-parse", "--git-dir"])),
  );
  return resolve(workspace, dir);
}

/** Create a checkpoint commit and hidden ref. Returns its metadata. */
export async function createCheckpoint(
  runner: CheckpointRunner,
  workspace: string,
  worktreeId: string,
  label: string,
): Promise<CheckpointInfo> {
  const dir = await gitDir(runner, workspace);
  const tempDir = join(dir, "pi-checkpoints");
  await mkdir(tempDir, { recursive: true, mode: 0o700 });
  const indexFile = join(tempDir, `index-${String(process.pid)}-${Math.random().toString(16).slice(2)}`);
  const env = { GIT_INDEX_FILE: indexFile };
  const identityEnv = {
    ...env,
    GIT_AUTHOR_NAME: "pi",
    GIT_AUTHOR_EMAIL: "pi@localhost",
    GIT_COMMITTER_NAME: "pi",
    GIT_COMMITTER_EMAIL: "pi@localhost",
  };
  try {
    const head = await text(runner, ["rev-parse", "--verify", "HEAD"]).catch(() => null);
    if (head) await text(runner, ["read-tree", head], env);
    else await text(runner, ["read-tree", "--empty"], env);
    // Exclude harness worktrees from snapshots even when .gitignore does not.
    await text(runner, ["add", "-A", "--", ".", ":(exclude).pi/**"], env);
    const tree = await text(runner, ["write-tree"], env);
    const message = `pi checkpoint: ${label}`;
    const commit = await text(runner, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", message], identityEnv);
    const createdAt = Date.now();
    const id = `${createdAt.toString(36)}-${slug(label)}-${createHash("sha1")
      .update(`${tree}:${String(createdAt)}`)
      .digest("hex")
      .slice(0, 6)}`;
    const ref = `refs/pi/checkpoints/${worktreeId}/${id}`;
    await text(runner, ["update-ref", ref, commit]);
    return { id, ref, commit, tree, label, createdAt, worktreeId };
  } finally {
    await rm(indexFile, { force: true }).catch(() => undefined);
  }
}

function parseRef(line: string): { id: string; ref: string; commit: string; createdAt: number } | undefined {
  const [ref, commit, stamp] = line.split("\t");
  if (!ref || !commit) return undefined;
  const id = ref.split("/").at(-1);
  if (!id) return undefined;
  const parsed = Number(stamp);
  return {
    id,
    ref,
    commit,
    createdAt: Number.isFinite(parsed) ? parsed * 1000 : 0,
  };
}

/** List checkpoints for one worktree, newest first. */
export async function listCheckpoints(
  runner: CheckpointRunner,
  worktreeId: string,
  max = 30,
): Promise<{ id: string; ref: string; commit: string; createdAt: number }[]> {
  const result = await runner.run([
    "for-each-ref",
    `refs/pi/checkpoints/${worktreeId}/`,
    "--format=%(refname)%09%(objectname)%09%(creatordate:unix)",
  ]);
  if (!result.ok) return [];
  const entries: { id: string; ref: string; commit: string; createdAt: number }[] = [];
  for (const line of result.stdout.split("\n")) {
    const parsed = parseRef(line.trim());
    if (parsed) entries.push(parsed);
  }
  return entries.sort((a, b) => b.createdAt - a.createdAt).slice(0, max);
}

export async function checkpointDiff(runner: CheckpointRunner, ref: string, maxBytes = 20000): Promise<string> {
  const result = await runner.run(["diff", ref, "--", "."]);
  if (!result.ok) throw failure(result, ["diff", ref]);
  const combined = `${result.stdout}${result.stderr ? `\n${result.stderr}` : ""}`.trim();
  return combined.length > maxBytes
    ? `${combined.slice(0, maxBytes)}\n… diff truncated`
    : combined || "(no changes since checkpoint)";
}

function safeRelative(path: string): boolean {
  return (
    path !== "" &&
    !path.startsWith("/") &&
    !path.startsWith("../") &&
    !path.includes("\u0000") &&
    !/^[A-Za-z]:\//.test(path)
  );
}

async function removeFile(workspace: string, relPath: string): Promise<boolean> {
  if (!safeRelative(relPath)) return false;
  const absolute = resolve(workspace, relPath);
  if (!absolute.startsWith(`${resolve(workspace)}/`)) return false;
  try {
    await unlink(absolute);
    return true;
  } catch {
    return false;
  }
}

export interface RollbackResult {
  restored: boolean;
  removed: string[];
}

/** Restore tracked files from a checkpoint and remove post-checkpoint additions. */
export async function rollbackCheckpoint(
  runner: CheckpointRunner,
  ref: string,
  workspace: string,
  options: { removeUntracked: boolean; maxRemoved?: number } = { removeUntracked: true },
): Promise<RollbackResult> {
  const snapshotRaw = await text(runner, ["ls-tree", "-r", "--name-only", "-z", ref]);
  const snapshot = new Set(snapshotRaw.split("\u0000").filter((entry) => entry !== ""));
  await text(runner, ["restore", `--source=${ref}`, "--worktree", "--", "."]);
  const removed: string[] = [];
  const maxRemoved = options.maxRemoved ?? 200;
  // Tracked files added after the checkpoint are not in the snapshot.
  const diffRaw = await text(runner, ["diff", "--name-only", "-z", ref]);
  for (const path of diffRaw.split("\u0000")) {
    if (path === "" || snapshot.has(path)) continue;
    if (removed.length >= maxRemoved) break;
    if (await removeFile(workspace, path)) removed.push(path);
  }
  if (options.removeUntracked) {
    const untrackedRaw = await text(runner, ["ls-files", "-o", "--exclude-standard", "-z"]);
    for (const path of untrackedRaw.split("\u0000")) {
      if (path === "" || snapshot.has(path)) continue;
      if (removed.length >= maxRemoved) break;
      if (await removeFile(workspace, path)) removed.push(path);
    }
  }
  return { restored: true, removed };
}
