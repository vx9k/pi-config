// index.ts — git-backed checkpoints for multi-file edit bursts.
//
// `/checkpoint save|list|diff|rollback` plus an automatic snapshot before the
// first edit of each turn. Snapshots use a temporary index and hidden refs, so
// the real index, branch and HEAD are untouched.

import { resolve } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createGitRunner, type GitRunner } from "../shared/git.ts";
import { repoIdentity, type RepoIdentity } from "../shared/keys.ts";
import { emitPipelineEvent } from "../shared/events.ts";
import { setCurrentCheckpoint } from "../shared/checkpoints.ts";
import { loadCheckpointConfig, type CheckpointConfig } from "./config.ts";
import {
  checkpointDiff,
  createCheckpoint,
  listCheckpoints,
  rollbackCheckpoint,
  type CheckpointInfo,
  type CheckpointRunner,
} from "./git.ts";

function adapter(runner: GitRunner): CheckpointRunner {
  return {
    run: async (args, env) => {
      const result = await runner.run(args, env !== undefined ? { env } : {});
      return {
        ok: result.ok,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        aborted: result.aborted,
        ...(result.error !== undefined ? { error: result.error } : {}),
      };
    },
  };
}

function formatDate(ms: number): string {
  if (ms <= 0) return "?";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16);
}

export default function (pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  let config: CheckpointConfig = loadCheckpointConfig(agentDir).config;
  let workspace = process.cwd();
  let git: GitRunner | undefined;
  let runner: CheckpointRunner | undefined;
  let identity: RepoIdentity | undefined;
  let lastAutoTurn = -1;
  let warned = false;

  const refreshConfig = (): void => {
    config = loadCheckpointConfig(agentDir).config;
  };

  const ensure = async (): Promise<{ runner: CheckpointRunner; identity: RepoIdentity } | undefined> => {
    if (runner && identity) return { runner, identity };
    try {
      git ??= await createGitRunner({ agentDir, workspace });
      runner = adapter(git);
      const remotes = await git.remotes();
      identity = repoIdentity({
        root: workspace,
        remoteUrl: remotes[0],
        gitSha: await git.head(),
      });
      return { runner, identity };
    } catch {
      return undefined;
    }
  };

  const save = async (label: string): Promise<CheckpointInfo> => {
    const ensured = await ensure();
    if (!ensured) throw new Error("checkpoint: not a git workspace or the folder is not trusted.");
    const info = await createCheckpoint(ensured.runner, workspace, ensured.identity.worktreeId, label);
    setCurrentCheckpoint({ id: info.id, label: info.label, at: info.createdAt, gitSha: ensured.identity.gitSha });
    emitPipelineEvent({
      type: "checkpoint",
      at: info.createdAt,
      repo: {
        namespace: ensured.identity.namespace,
        worktreeId: ensured.identity.worktreeId,
        gitSha: ensured.identity.gitSha,
      },
      checkpointId: info.id,
      action: "save",
      label: info.label,
      checkpointAt: info.createdAt,
    });
    return info;
  };

  const resolveCheckpoint = async (
    idPrefix: string,
  ): Promise<{ id: string; ref: string; commit: string; createdAt: number }> => {
    const ensured = await ensure();
    if (!ensured) throw new Error("checkpoint: not a git workspace.");
    const entries = await listCheckpoints(ensured.runner, ensured.identity.worktreeId, config.maxList);
    const match =
      entries.find((entry) => entry.id === idPrefix) ?? entries.find((entry) => entry.id.startsWith(idPrefix));
    if (!match) throw new Error(`checkpoint: no checkpoint matches "${idPrefix}".`);
    return match;
  };

  pi.on("session_start", (_event, ctx) => {
    workspace = resolve(ctx.cwd);
    refreshConfig();
    git = undefined;
    runner = undefined;
    identity = undefined;
    lastAutoTurn = -1;
    warned = false;
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!config.enabled || !config.auto) return;
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    const branch = ctx.sessionManager.getBranch();
    const turn = branch.filter(
      (entry) => entry.type === "message" && (entry as { message?: { role?: string } }).message?.role === "assistant",
    ).length;
    if (turn === lastAutoTurn) return;
    lastAutoTurn = turn;
    try {
      const info = await save(`auto before turn ${String(turn)}`);
      if (ctx.hasUI) ctx.ui.notify(`checkpoint: saved ${info.id} before editing.`, "info");
    } catch (err) {
      if (!warned && ctx.hasUI) {
        warned = true;
        ctx.ui.notify(`checkpoint: auto-save skipped (${err instanceof Error ? err.message : String(err)})`, "warning");
      }
    }
  });

  pi.registerCommand("checkpoint", {
    description: "Git checkpoints: /checkpoint [save [label]|list|diff <id>|rollback <id>]",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "list").toLowerCase();
      try {
        if (sub === "save") {
          const label = parts.slice(1).join(" ") || "manual";
          const info = await save(label);
          ctx.ui.notify(`checkpoint saved: ${info.id}\ncommit ${info.commit.slice(0, 12)} · ${info.label}`, "info");
          return;
        }
        if (sub === "list") {
          const ensured = await ensure();
          if (!ensured) throw new Error("checkpoint: not a git workspace or folder not trusted.");
          const entries = await listCheckpoints(ensured.runner, ensured.identity.worktreeId, config.maxList);
          ctx.ui.notify(
            entries.length === 0
              ? "No checkpoints for this worktree."
              : entries
                  .map((entry) => `${entry.id}  ${formatDate(entry.createdAt)}  ${entry.commit.slice(0, 10)}`)
                  .join("\n"),
            "info",
          );
          return;
        }
        if (sub === "diff") {
          if (!parts[1]) throw new Error("Usage: /checkpoint diff <id>");
          const entry = await resolveCheckpoint(parts[1]);
          const ensured = await ensure();
          if (!ensured) throw new Error("checkpoint: not a git workspace.");
          ctx.ui.notify(await checkpointDiff(ensured.runner, entry.ref), "info");
          return;
        }
        if (sub === "rollback") {
          if (!parts[1]) throw new Error("Usage: /checkpoint rollback <id>");
          const entry = await resolveCheckpoint(parts[1]);
          if (config.confirmRollback && ctx.hasUI) {
            const ok = await ctx.ui.confirm(
              "Roll back checkpoint?",
              `Restore the working tree to ${entry.id}. Tracked files are restored and post-checkpoint additions are removed. Your index and branch are not rewritten.`,
            );
            if (!ok) {
              ctx.ui.notify("checkpoint: rollback cancelled.", "info");
              return;
            }
          }
          const ensured = await ensure();
          if (!ensured) throw new Error("checkpoint: not a git workspace.");
          const result = await rollbackCheckpoint(ensured.runner, entry.ref, workspace, {
            removeUntracked: config.removeUntrackedOnRollback,
          });
          setCurrentCheckpoint({ id: entry.id, label: "rollback", at: Date.now(), gitSha: ensured.identity.gitSha });
          emitPipelineEvent({
            type: "checkpoint",
            at: Date.now(),
            repo: {
              namespace: ensured.identity.namespace,
              worktreeId: ensured.identity.worktreeId,
              gitSha: ensured.identity.gitSha,
            },
            checkpointId: entry.id,
            action: "rollback",
            label: "rollback",
            checkpointAt: entry.createdAt,
          });
          ctx.ui.notify(
            `checkpoint rolled back to ${entry.id}; removed ${String(result.removed.length)} post-checkpoint file(s).`,
            "info",
          );
          return;
        }
        ctx.ui.notify("Usage: /checkpoint [save [label]|list|diff <id>|rollback <id>]", "warning");
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
      }
    },
  });
}
