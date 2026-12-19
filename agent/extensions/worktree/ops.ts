// ops.ts — pure worktree naming, path and porcelain parsing helpers.

import { join, resolve } from "node:path";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validateWorktreeName(name: string): string {
  const trimmed = name.trim();
  if (!NAME.test(trimmed) || trimmed === "." || trimmed === "..") {
    throw new Error(`worktree: invalid name "${name}" (letters, digits, ".", "_", "-"; max 64).`);
  }
  return trimmed;
}

export function worktreePath(workspace: string, directory: string, name: string): string {
  const safeName = validateWorktreeName(name);
  const root = resolve(workspace, directory);
  const full = resolve(root, safeName);
  if (!full.startsWith(`/`)) {
    throw new Error("worktree: resolved path escapes the workspace.");
  }
  return full;
}

export function branchName(prefix: string, name: string): string {
  return `${prefix}${validateWorktreeName(name)}`;
}

export interface WorktreeEntry {
  path: string;
  head: string | undefined;
  branch: string | undefined;
  bare: boolean;
  detached: boolean;
  locked: boolean;
}

/** Parse `git worktree list --porcelain` output. */
export function parseWorktreeList(output: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: Partial<WorktreeEntry> | undefined;
  const flush = (): void => {
    if (current?.path) {
      entries.push({
        path: current.path,
        head: current.head,
        branch: current.branch,
        bare: current.bare === true,
        detached: current.detached === true,
        locked: current.locked === true,
      });
    }
    current = undefined;
  };
  for (const line of output.split("\n")) {
    if (line.trim() === "") {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      current = { path: line.slice("worktree ".length) };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("HEAD ")) current.head = line.slice("HEAD ".length);
    else if (line.startsWith("branch ")) current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    else if (line === "bare") current.bare = true;
    else if (line === "detached") current.detached = true;
    else if (line === "locked" || line.startsWith("locked ")) current.locked = true;
  }
  flush();
  return entries;
}

export function formatWorktreeList(
  entries: readonly (WorktreeEntry & { dirty?: boolean | undefined; ours?: boolean | undefined })[],
  directory: string,
): string {
  if (entries.length === 0) return "No worktrees.";
  const lines = entries.map((entry) => {
    const marker = entry.ours ? "*" : " ";
    const branch = entry.branch ?? (entry.detached ? "(detached)" : "(bare)");
    const dirty = entry.dirty === true ? " dirty" : "";
    const head = entry.head ? ` ${entry.head.slice(0, 10)}` : "";
    const relative = entry.path.startsWith(`${directory}/`) ? entry.path.slice(directory.length + 1) : entry.path;
    return `${marker} ${branch}${head}${dirty}  ${relative}`;
  });
  return lines.join("\n");
}

/** Resolve a user-supplied directory to a workspace-relative one. */
export function resolveWorktreeDirectory(workspace: string, directory: string): string {
  return join(resolve(workspace), directory);
}
