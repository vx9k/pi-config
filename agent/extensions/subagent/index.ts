// index.ts — read-only sub-agent isolation and read-only git/gh helpers.

import { resolve } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createGitRunner } from "../shared/git.ts";
import { loadSubagentConfig, type SubagentConfig } from "./config.ts";
import { CONTRACT_INSTRUCTION, formatSubagentResult, parseSubagentResult } from "./contract.ts";
import { subagentToolList } from "./policy.ts";
import { runSubagent } from "./runner.ts";

type Action = "explore" | "review" | "triage";

function actionInstruction(action: Action, task: string, paths: readonly string[]): string {
  const focus =
    paths.length > 0 ? `\nFocus paths:\n${paths.map((path) => `- ${path}`).join("\n")}` : "";
  const role =
    action === "explore"
      ? "You are a read-only exploration sub-agent. Map the code relevant to the task: entry points, types, key functions and call sites."
      : action === "review"
        ? "You are a read-only review sub-agent. Look for correctness bugs, risky assumptions, missing error handling and test gaps."
        : "You are a read-only triage sub-agent. Identify the failing behaviour, narrow it to the smallest suspect file/function and state the next diagnostic step.";
  return [
    role,
    "You may only use read-only tools. Never attempt to write, edit, run shell commands, mutate memory or create checkpoints.",
    `Task:\n${task}${focus}`,
    "Prefer repo_map/read/grep; cite concrete path:line pointers for every finding.",
    CONTRACT_INSTRUCTION,
  ].join("\n\n");
}

async function withSlot<T>(limit: number, queue: { active: number; waiters: (() => void)[] }, fn: () => Promise<T>): Promise<T> {
  if (queue.active >= limit) {
    await new Promise<void>((resolve) => queue.waiters.push(resolve));
  }
  queue.active += 1;
  try {
    return await fn();
  } finally {
    queue.active -= 1;
    queue.waiters.shift()?.();
  }
}

function contentText(result: { content?: unknown }): string {
  if (!Array.isArray(result.content)) return "";
  return result.content
    .map((block) => {
      if (block === null || typeof block !== "object") return "";
      const record = block as Record<string, unknown>;
      return record["type"] === "text" && typeof record["text"] === "string" ? record["text"] : "";
    })
    .filter((text) => text !== "")
    .join("\n");
}

function cap(text: string, max = 20000): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… output truncated`;
}

function safeRef(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (value.startsWith("-") || value.includes("\u0000") || value.includes("..")) return undefined;
  return value;
}

export default function (pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  let config: SubagentConfig = loadSubagentConfig(agentDir).config;
  const queue = { active: 0, waiters: [] as (() => void)[] };

  pi.on("session_start", () => {
    config = loadSubagentConfig(agentDir).config;
  });

  pi.registerTool({
    name: "subagent",
    label: "Sub-agent",
    description:
      "Run a read-only sub-agent (explore/review/triage) in an isolated context window. It can only use read-only tools and must return findings with path:line pointers.",
    promptSnippet: "Delegate read-only exploration/review to an isolated sub-agent",
    promptGuidelines: [
      "Use subagent explore when locating code would flood the main context; use review/triage for focused second opinions.",
      "Sub-agents cannot write or mutate memory; they return a compact findings contract.",
    ],
    parameters: Type.Object({
      action: StringEnum(["explore", "review", "triage"] as const, { description: "Sub-agent role" }),
      task: Type.String({ description: "What to investigate; be specific about the question" }),
      paths: Type.Optional(Type.Array(Type.String(), { description: "Focus paths (workspace-relative)" })),
      model: Type.Optional(Type.String({ description: "Override the configured sub-agent model" })),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    executionMode: "parallel",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!config.enabled) throw new Error("subagent is disabled in agent/subagent.json.");
      const action = params.action as Action;
      const task = params.task.trim();
      if (task === "") throw new Error("subagent requires a task.");
      const paths = Array.isArray(params.paths)
        ? params.paths.filter((path): path is string => typeof path === "string" && path.trim() !== "")
        : [];
      const prompt = actionInstruction(action, task, paths);
      const tools = subagentToolList(config.allowedTools);
      const model = typeof params.model === "string" && params.model !== "" ? params.model : config.model;
      const result = await withSlot(config.maxParallel, queue, async () =>
        await runSubagent({
          prompt,
          tools,
          cwd: ctx.cwd,
          ...(model !== undefined ? { model } : {}),
          ...(config.thinking !== undefined ? { thinking: config.thinking } : {}),
          timeoutMs: config.timeoutSec * 1000,
          maxTurns: config.maxTurns,
          maxOutputBytes: config.maxOutputBytes,
          ...(signal ? { signal } : {}),
        }),
      );
      const parsed = parseSubagentResult(result.text);
      const notes: string[] = [];
      if (result.aborted) notes.push("aborted");
      if (result.timedOut) notes.push(`timed out after ${String(config.timeoutSec)}s`);
      if (result.overTurnLimit) notes.push(`turn/output cap (${String(config.maxTurns)} turns)`);
      if (result.exitCode !== 0 && !result.aborted && !result.timedOut) notes.push(`exit ${String(result.exitCode)}`);
      const header = notes.length > 0 ? `[${notes.join(", ")}]\n` : "";
      const text =
        result.text.trim() === "" && notes.length > 0
          ? `${header}sub-agent produced no output.${result.stderr ? `\n${result.stderr.slice(-1000)}` : ""}`
          : `${header}${formatSubagentResult(action, parsed)}`;
      return {
        content: [{ type: "text" as const, text }],
        details: {
          action,
          structured: parsed.structured,
          usage: result.usage,
          model: result.model ?? model,
          tools,
          timedOut: result.timedOut,
          aborted: result.aborted,
        },
      };
    },
  });

  // ---- read-only git/gh helpers exposed to the main agent and sub-agents ----

  pi.registerTool({
    name: "git_read",
    label: "Git read",
    description: "Read-only git queries (status, diff, log, show, branches). Never mutates the repository.",
    promptSnippet: "Read-only git status/diff/log/show/branches",
    parameters: Type.Object({
      action: StringEnum(["status", "diff", "log", "show", "branches"] as const),
      ref: Type.Optional(Type.String({ description: "Ref for diff/show (default HEAD or worktree)" })),
      path: Type.Optional(Type.String({ description: "Workspace-relative path filter" })),
      limit: Type.Optional(Type.Number({ description: "Log limit (default 20)" })),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true },
    executionMode: "parallel",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const git = await createGitRunner({ agentDir, workspace: resolve(ctx.cwd) });
      const ref = safeRef(typeof params.ref === "string" ? params.ref : undefined);
      const path = typeof params.path === "string" && !params.path.startsWith("-") ? params.path : ".";
      let args: string[];
      switch (params.action as string) {
        case "status":
          args = ["status", "--short", "--branch"];
          break;
        case "diff":
          args = ["diff", ...(ref ? [ref] : []), "--", path];
          break;
        case "log":
          args = ["log", "--oneline", "-n", String(Math.max(1, Math.min(200, params.limit ?? 20)))];
          break;
        case "show":
          args = ["show", "--stat", "--no-color", ref ?? "HEAD"];
          break;
        case "branches":
          args = ["branch", "--list", "--no-color"];
          break;
        default:
          throw new Error(`git_read: unsupported action ${String(params.action)}`);
      }
      const result = await git.run(args, signal ? { signal } : {});
      if (!result.ok) throw new Error(`git_read: ${result.stderr.trim() || `exit ${String(result.exitCode)}`}`);
      return {
        content: [{ type: "text" as const, text: cap(result.stdout.trim() || "(no output)") }],
        details: { action: params.action, args },
      };
    },
  });

  pi.registerTool({
    name: "lsp_read",
    label: "LSP read",
    description: "Read-only LSP queries (diagnostics, hover, definitions, references, symbols, call hierarchy, completion hints). Mutating actions are rejected.",
    promptSnippet: "Read-only LSP diagnostics/navigation",
    parameters: Type.Object({
      action: StringEnum(
        [
          "diagnostics",
          "hover",
          "definition",
          "references",
          "document_symbols",
          "workspace_symbols",
          "call_hierarchy",
          "inlay_hints",
          "signature_help",
          "status",
          "logs",
        ] as const,
      ),
      path: Type.Optional(Type.String()),
      line: Type.Optional(Type.Number()),
      character: Type.Optional(Type.Number()),
      query: Type.Optional(Type.String()),
      direction: Type.Optional(Type.String()),
      server: Type.Optional(Type.String()),
      includeDeclaration: Type.Optional(Type.Boolean()),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true },
    executionMode: "parallel",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const action = params.action as string;
      const allowed = new Set([
        "diagnostics",
        "hover",
        "definition",
        "references",
        "document_symbols",
        "workspace_symbols",
        "call_hierarchy",
        "inlay_hints",
        "signature_help",
        "status",
        "logs",
      ]);
      if (!allowed.has(action)) throw new Error(`lsp_read: action ${action} is not read-only.`);
      const args: Record<string, unknown> = { action };
      for (const key of [
        "path",
        "line",
        "character",
        "query",
        "direction",
        "server",
        "includeDeclaration",
      ] as const) {
        if (params[key] !== undefined) args[key] = params[key];
      }
      const outcome = await ctx.executeTool("lsp", args, { ...(signal ? { signal } : {}) });
      return {
        content:
          outcome.result.content.length > 0
            ? outcome.result.content
            : [{ type: "text" as const, text: "(no output)" }],
        details: { action },
      };
    },
  });

  pi.registerTool({
    name: "gh_read",
    label: "GitHub read",
    description:
      "Read-only GitHub queries through the devtools gh tool (auth status, repo, PR/issue lists/views, checks, runs). Mutating actions are rejected.",
    promptSnippet: "Read-only GitHub PR/issue/run queries",
    parameters: Type.Object({
      action: StringEnum(
        [
          "auth_status",
          "repo_view",
          "pr_list",
          "pr_view",
          "pr_diff",
          "pr_checks",
          "issue_list",
          "issue_view",
          "run_list",
          "run_view",
        ] as const,
      ),
      target: Type.Optional(Type.String({ description: "PR/issue/run number or URL" })),
      repo: Type.Optional(Type.String({ description: "owner/repo" })),
      state: Type.Optional(Type.String({ description: "open/closed/merged/all" })),
      limit: Type.Optional(Type.Number({ description: "List limit" })),
      log: Type.Optional(Type.Boolean({ description: "run_view: include logs" })),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    executionMode: "parallel",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const wanted = params.action as string;
      const allowed = new Set([
        "auth_status",
        "repo_view",
        "pr_list",
        "pr_view",
        "pr_diff",
        "pr_checks",
        "issue_list",
        "issue_view",
        "run_list",
        "run_view",
      ]);
      if (!allowed.has(wanted)) throw new Error(`gh_read: action ${wanted} is not read-only.`);
      const args: Record<string, unknown> = { action: wanted };
      for (const key of ["target", "repo", "state", "limit", "log"] as const) {
        if (params[key] !== undefined) args[key] = params[key];
      }
      const outcome = await ctx.executeTool("gh", args, { ...(signal ? { signal } : {}) });
      if (outcome.isError) throw new Error(`gh_read: ${contentText(outcome.result) || "gh failed"}`);
      return {
        content: [{ type: "text" as const, text: cap(contentText(outcome.result) || "(no output)") }],
        details: { action: wanted },
      };
    },
  });

  pi.registerCommand("subagent", {
    description: "Sub-agent isolation: /subagent [status]",
    handler: async (args, ctx) => {
      await Promise.resolve();
      const sub = (args.trim().split(/\s+/)[0] ?? "status").toLowerCase();
      if (sub !== "status") {
        ctx.ui.notify("Usage: /subagent [status]", "warning");
        return;
      }
      const tools = subagentToolList(config.allowedTools);
      ctx.ui.notify(
        [
          `subagent: ${config.enabled ? "enabled" : "disabled"} · model ${config.model ?? "inherit"} · thinking ${config.thinking ?? "inherit"}`,
          `limits: ${String(config.timeoutSec)}s · ${String(config.maxTurns)} turns · parallel ${String(config.maxParallel)}`,
          `read-only tools: ${tools.join(", ")}`,
          `config: ${subagentConfigPathSafe(agentDir)}`,
        ].join("\n"),
        "info",
      );
    },
  });
}

function subagentConfigPathSafe(agentDir: string): string {
  return resolve(agentDir, "subagent.json");
}
