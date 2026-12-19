// index.ts — git-worktree isolation for parallel agent runs.
//
// Worktrees live under a configurable workspace-relative directory with their
// own `pi/<name>` branch. The primary checkout, HEAD and branch are untouched.
// `/worktree list` prints paths and a state file is written for external
// sandbox wrappers (`agent/tmp/worktrees.json`, git-ignored).

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { getAgentDir, withFileMutationQueue, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createGitRunner, type GitRunner } from "../shared/git.ts";
import { loadWorktreeConfig, type WorktreeConfig } from "./config.ts";
import {
  createWorktree,
  diffWorktree,
  findWorktree,
  listWorktrees,
  removeWorktree,
  type WorktreeRunner,
} from "./git.ts";
import { formatWorktreeList } from "./ops.ts";

function adapter(runner: GitRunner): WorktreeRunner {
  return {
    run: async (args) => {
      const result = await runner.run(args);
      return {
        ok: result.ok,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
      };
    },
  };
}

interface StateEntry {
  name: string;
  path: string;
  branch: string;
}

export default function (pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  let config: WorktreeConfig = loadWorktreeConfig(agentDir).config;
  let workspace = process.cwd();
  let git: GitRunner | undefined;
  let runner: WorktreeRunner | undefined;

  const refreshConfig = (): void => {
    config = loadWorktreeConfig(agentDir).config;
  };

  const ensure = async (): Promise<WorktreeRunner> => {
    git ??= await createGitRunner({ agentDir, workspace });
    runner = adapter(git);
    return runner;
  };

  const statePath = (): string => resolve(agentDir, "tmp", "worktrees.json");

  const writeState = async (): Promise<void> => {
    const r = await ensure();
    const entries = await listWorktrees(r, config.branchPrefix);
    const ours: StateEntry[] = entries
      .filter((entry) => entry.ours)
      .map((entry) => ({
        name: entry.name ?? "",
        path: entry.path,
        branch: entry.branch ?? "",
      }));
    const path = statePath();
    await mkdir(resolve(agentDir, "tmp"), { recursive: true, mode: 0o700 });
    await withFileMutationQueue(path, async () => {
      await writeFile(path, JSON.stringify({ directory: config.directory, worktrees: ours }, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
    });
  };

  const readState = async (): Promise<StateEntry[]> => {
    try {
      const parsed = JSON.parse(await readFile(statePath(), "utf8")) as { worktrees?: StateEntry[] };
      return Array.isArray(parsed.worktrees) ? parsed.worktrees : [];
    } catch {
      return [];
    }
  };

  const excludeWorktreeDir = async (): Promise<void> => {
    const gitPath = await git?.run(["rev-parse", "--git-path", "info/exclude"]);
    const relative = gitPath?.stdout.trim();
    if (!relative) return;
    const excludePath = resolve(workspace, relative);
    const line = `${config.directory.replace(/\/+$/, "")}/`;
    try {
      const current = await readFile(excludePath, "utf8");
      if (current.split("\n").includes(line)) return;
      await writeFile(excludePath, `${current.endsWith("\n") ? current : `${current}\n`}${line}\n`, "utf8");
    } catch {
      // A missing exclude file is not fatal.
    }
  };

  pi.on("session_start", (_event, ctx) => {
    workspace = resolve(ctx.cwd);
    refreshConfig();
    git = undefined;
    runner = undefined;
  });

  pi.registerCommand("worktree", {
    description:
      "Git worktrees: /worktree [create <name> [base]|list|diff <name>|remove <name> [--force]|path <name>]",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "list").toLowerCase();
      try {
        if (sub === "create") {
          const name = parts[1];
          if (!name) throw new Error("Usage: /worktree create <name> [base]");
          const r = await ensure();
          const created = await createWorktree({
            runner: r,
            workspace,
            directory: config.directory,
            prefix: config.branchPrefix,
            name,
            ...(parts[2] !== undefined ? { base: parts[2] } : {}),
          });
          await excludeWorktreeDir();
          await writeState();
          ctx.ui.notify(
            [
              `worktree created: ${created.name}`,
              `branch ${created.branch}`,
              `path ${created.path}`,
              `base ${created.base}`,
            ].join("\n"),
            "info",
          );
          return;
        }
        if (sub === "list" || sub === "ls") {
          const r = await ensure();
          const entries = await listWorktrees(r, config.branchPrefix);
          const state = await readState();
          await writeState();
          ctx.ui.notify(
            [
              formatWorktreeList(
                entries.slice(0, config.maxList).map((entry) => ({ ...entry, ours: entry.ours })),
                resolve(workspace, config.directory),
              ),
              "",
              `state: ${statePath()}`,
              state.length > 0
                ? `managed: ${state.map((entry) => `${entry.name} (${entry.path})`).join(", ")}`
                : "managed: none",
            ].join("\n"),
            "info",
          );
          return;
        }
        if (sub === "diff") {
          const name = parts[1];
          if (!name) throw new Error("Usage: /worktree diff <name>");
          const r = await ensure();
          const entry = await findWorktree(r, workspace, config.branchPrefix, name);
          const diff = await diffWorktree(r, entry.path);
          ctx.ui.notify(diff.text, diff.dirty ? "warning" : "info");
          return;
        }
        if (sub === "remove" || sub === "rm") {
          const name = parts[1];
          if (!name) throw new Error("Usage: /worktree remove <name> [--force]");
          const r = await ensure();
          const result = await removeWorktree({
            runner: r,
            workspace,
            prefix: config.branchPrefix,
            name,
            force: parts.includes("--force"),
          });
          await writeState();
          ctx.ui.notify(
            `worktree removed: ${name}${result.dirty ? " (was dirty, forced)" : ""}\nbranch ${config.branchPrefix}${name} kept for review`,
            "info",
          );
          return;
        }
        if (sub === "path") {
          const name = parts[1];
          if (!name) throw new Error("Usage: /worktree path <name>");
          const r = await ensure();
          const entry = await findWorktree(r, workspace, config.branchPrefix, name);
          ctx.ui.notify(entry.path, "info");
          return;
        }
        ctx.ui.notify(
          "Usage: /worktree [create <name> [base]|list|diff <name>|remove <name> [--force]|path <name>]",
          "warning",
        );
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
      }
    },
  });
}
