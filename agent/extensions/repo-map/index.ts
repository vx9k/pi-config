// index.ts — turn-1 repo map: parsed signatures, import-ranked, token-bounded.
//
// Two entry points share one builder:
//   - an injected `<repo_map>` system-prompt section (config.inject: turn1|always)
//   - the read-only `repo_map` tool (focus_paths, token_budget, refresh)
//
// Parsing is cached by (path, mtime, size); file listing uses git so .gitignore
// is respected. The workspace is read through the sandbox policy gate.

import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createSandboxRuntime } from "../shared/sandbox.ts";
import { createGitRunner, type GitRunner } from "../shared/git.ts";
import { isInsidePath } from "../shared/platform.ts";
import { repoIdentity, type RepoIdentity } from "../shared/keys.ts";
import { loadRepoMapConfig, type RepoMapConfig } from "./config.ts";
import { RepoMapCache, type FileSummary } from "./cache.ts";
import { adapterFor } from "./symbols.ts";
import { rankRepoMap } from "./rank.ts";
import { renderRepoMap } from "./render.ts";

interface BuildOptions {
  focusPaths: string[];
  focusText: string | undefined;
  tokenBudget: number;
  refresh: boolean;
}

interface BuildResult {
  text: string;
  files: number;
  symbols: number;
  truncated: boolean;
  tokens: number;
  identity: RepoIdentity;
  changed: string[];
}

function normalizeExclude(entry: string): string {
  return entry.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`);
}

function excluded(path: string, patterns: readonly string[]): boolean {
  const normalized = path.replace(/\\/g, "/");
  for (const raw of patterns) {
    const pattern = normalizeExclude(raw);
    if (pattern === "") continue;
    if (pattern.includes("*")) {
      if (globToRegex(pattern).test(normalized)) return true;
      continue;
    }
    if (normalized === pattern || normalized.startsWith(`${pattern}/`)) return true;
  }
  return false;
}

function relativeTo(root: string, absolute: string): string {
  return relative(root, absolute).split("\\").join("/");
}

async function listFiles(git: GitRunner | undefined, workspace: string, config: RepoMapConfig): Promise<string[]> {
  if (git) {
    try {
      const output = await git.text(["ls-files", "-z", "-c", "-o", "--exclude-standard"]);
      const files = output
        .split("\u0000")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "" && !excluded(entry, config.exclude));
      if (files.length > 0) return [...new Set(files)].sort().slice(0, config.maxFiles);
    } catch {
      // Fall back to a directory walk (non-git workspace or untrusted tree).
    }
  }
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    if (files.length >= config.maxFiles) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= config.maxFiles) return;
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const absolute = join(dir, entry.name);
      const rel = relativeTo(workspace, absolute);
      if (excluded(rel, config.exclude)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(absolute);
        continue;
      }
      if (entry.isFile()) files.push(rel);
    }
  };
  await walk(workspace);
  return files;
}

export default function (pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  let config: RepoMapConfig = loadRepoMapConfig(agentDir).config;
  let git: GitRunner | undefined;
  let workspace = process.cwd();
  let lastBuild: BuildResult | undefined;
  let injectWarningShown = false;
  const recentEdits = new Map<string, number>();

  const refreshConfig = (): void => {
    config = loadRepoMapConfig(agentDir).config;
  };

  const ensureIdentity = async (ctx: ExtensionContext): Promise<{ git: GitRunner | undefined; id: RepoIdentity }> => {
    workspace = resolve(ctx.cwd);
    if (git === undefined) {
      try {
        git = await createGitRunner({ agentDir, workspace });
      } catch {
        git = undefined;
      }
    }
    const remote = git ? await git.remotes().catch(() => [] as string[]) : [];
    const head = git ? await git.head().catch(() => null) : null;
    const toplevel = git ? await git.toplevel().catch(() => null) : null;
    const resolvedIdentity = repoIdentity({
      root: toplevel ?? workspace,
      remoteUrl: remote[0],
      gitSha: head,
    });
    return { git, id: resolvedIdentity };
  };

  const build = async (ctx: ExtensionContext, options: BuildOptions): Promise<BuildResult> => {
    const ensured = await ensureIdentity(ctx);
    const runner = ensured.git;
    const runtime = await createSandboxRuntime(agentDir, workspace);
    if (runtime.policy.permissions.check(runtime.workspace, "read") !== "allowed") {
      throw new Error(`repo-map: folder is not trusted (${runtime.workspace}); trust it or grant read access first.`);
    }
    const files = await listFiles(runner, workspace, config);
    const cache = config.cache
      ? await RepoMapCache.load(agentDir, ensured.id.namespace, ensured.id.worktreeId)
      : undefined;
    const summaries: FileSummary[] = [];
    const seen = new Set<string>();
    for (const path of files) {
      const adapter = adapterFor(path, config.parser);
      if (!adapter) continue;
      const absolute = join(workspace, path);
      let info;
      try {
        info = await stat(absolute);
      } catch {
        continue;
      }
      if (!info.isFile() || info.size > config.maxFileBytes) continue;
      const real = await realpath(absolute).catch(() => undefined);
      if (!real || !isInsidePath(real, runtime.workspace, runtime.platform)) continue;
      seen.add(path);
      if (!options.refresh) {
        const cached = cache?.get(path, info.mtimeMs, info.size);
        if (cached) {
          summaries.push(cached);
          continue;
        }
      }
      let text: string;
      try {
        text = await readFile(real, "utf8");
      } catch {
        continue;
      }
      const parsed = adapter.parse(path, text);
      const summary: FileSummary = {
        path,
        mtimeMs: info.mtimeMs,
        size: info.size,
        symbols: parsed.symbols,
        imports: parsed.imports,
        refs: parsed.refs,
      };
      summaries.push(summary);
      cache?.set(summary);
    }
    if (cache) {
      cache.prune(seen);
      await cache.save(ensured.id.namespace, ensured.id.worktreeId).catch(() => undefined);
    }
    const changed = runner ? await runner.changedFiles().catch(() => [] as string[]) : [];
    const cutoff = Date.now() - 30 * 60 * 1000;
    const recent = [...recentEdits.entries()].filter(([, stamp]) => stamp >= cutoff).map(([path]) => path);
    const focusPaths = options.focusPaths
      .map((path) => {
        const absolute = resolve(workspace, path);
        return isInsidePath(absolute, workspace, runtime.platform) ? relativeTo(workspace, absolute) : undefined;
      })
      .filter((path): path is string => path !== undefined);
    const ranked = rankRepoMap(summaries, {
      changedFiles: changed,
      recentFiles: recent,
      focusPaths,
      ...(options.focusText !== undefined ? { focusText: options.focusText } : {}),
    });
    const rendered = renderRepoMap(ranked, { tokenBudget: options.tokenBudget });
    const result: BuildResult = {
      text: rendered.text,
      files: rendered.files,
      symbols: rendered.symbols,
      truncated: rendered.truncated,
      tokens: rendered.estimatedTokens,
      identity: ensured.id,
      changed,
    };
    lastBuild = result;
    return result;
  };

  const promptText = (event: {
    messageType: "user" | "custom";
    prompt?: string;
    message?: { content: unknown };
  }): string => {
    if (event.messageType === "user") return event.prompt ?? "";
    const content = event.message?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((block) =>
          block && typeof block === "object" && "text" in block ? String((block as { text: unknown }).text) : "",
        )
        .join("\n");
    }
    return "";
  };

  const userTurns = (ctx: ExtensionContext): number => {
    const branch = ctx.sessionManager.getBranch();
    let count = 0;
    for (const entry of branch) {
      const message = (entry as { message?: { role?: string } }).message;
      if (entry.type === "message" && message?.role === "user") count += 1;
    }
    return count;
  };

  pi.on("session_start", () => {
    refreshConfig();
    git = undefined;
    lastBuild = undefined;
    recentEdits.clear();
  });

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    const input = event.input as Record<string, unknown>;
    const raw = typeof input["path"] === "string" ? input["path"] : undefined;
    if (!raw) return;
    const absolute = resolve(ctx.cwd, raw.startsWith("@") ? raw.slice(1) : raw);
    recentEdits.set(relativeTo(resolve(ctx.cwd), absolute), Date.now());
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!config.enabled || config.inject === "off") {
      delete event.systemPromptOptions.sections["repo_map"];
      return;
    }
    if (config.inject === "turn1" && userTurns(ctx) > 1) {
      delete event.systemPromptOptions.sections["repo_map"];
      return;
    }
    try {
      const result = await build(ctx, {
        focusPaths: [],
        focusText: promptText(event),
        tokenBudget: config.tokenBudget,
        refresh: false,
      });
      if (result.files > 0) event.systemPromptOptions.sections["repo_map"] = result.text;
      else delete event.systemPromptOptions.sections["repo_map"];
    } catch (err) {
      delete event.systemPromptOptions.sections["repo_map"];
      if (!injectWarningShown && ctx.hasUI) {
        injectWarningShown = true;
        ctx.ui.notify(`repo-map: injection skipped (${err instanceof Error ? err.message : String(err)})`, "warning");
      }
    }
  });

  pi.registerTool({
    name: "repo_map",
    label: "Repo map",
    description:
      "Return a token-bounded skeleton of the workspace: file paths and top-level signatures (functions, types, classes, methods, imports), ranked by import graph, references, changed files and focus. Never returns bodies.",
    promptSnippet: "Structural repo map: paths + signatures, ranked and token-bounded",
    promptGuidelines: [
      "Use repo_map when you need the project's shape before reading files; pass focus_paths to bias ranking.",
      "Signatures are enough to choose targets; use read/grep for bodies.",
    ],
    parameters: Type.Object({
      focus_paths: Type.Optional(Type.Array(Type.String(), { description: "Workspace-relative paths to prioritize" })),
      token_budget: Type.Optional(Type.Number({ description: "Token budget (default from config)" })),
      refresh: Type.Optional(Type.Boolean({ description: "Ignore the parse cache and re-scan files" })),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true },
    executionMode: "parallel",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!config.enabled) throw new Error("repo-map is disabled in agent/repo-map.json.");
      const budget =
        typeof params.token_budget === "number" && Number.isFinite(params.token_budget)
          ? Math.min(20000, Math.max(100, Math.trunc(params.token_budget)))
          : config.tokenBudget;
      const focus = Array.isArray(params.focus_paths)
        ? params.focus_paths.filter((entry): entry is string => typeof entry === "string")
        : [];
      const result = await build(ctx, {
        focusPaths: focus,
        focusText: focus.join(" "),
        tokenBudget: budget,
        refresh: params.refresh === true,
      });
      return {
        content: [{ type: "text" as const, text: result.text }],
        details: {
          files: result.files,
          symbols: result.symbols,
          truncated: result.truncated,
          tokens: result.tokens,
          identity: result.identity,
          changedFiles: result.changed.length,
        },
      };
    },
  });

  pi.registerCommand("repo-map", {
    description: "Repo map: /repo-map [status|refresh|budget <tokens>]",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "status").toLowerCase();
      refreshConfig();
      try {
        if (sub === "budget") {
          const value = Number(parts[1]);
          if (!Number.isFinite(value)) {
            ctx.ui.notify("Usage: /repo-map budget <tokens>", "warning");
            return;
          }
          const result = await build(ctx, {
            focusPaths: [],
            focusText: "",
            tokenBudget: Math.min(20000, Math.max(100, Math.trunc(value))),
            refresh: false,
          });
          ctx.ui.notify(
            `repo-map: ~${String(result.tokens)} tokens, ${String(result.files)} file(s) (budget override only).`,
            "info",
          );
          return;
        }
        if (sub === "refresh") {
          const result = await build(ctx, {
            focusPaths: [],
            focusText: "",
            tokenBudget: config.tokenBudget,
            refresh: true,
          });
          ctx.ui.notify(
            `repo-map refreshed: ${String(result.files)} file(s), ${String(result.symbols)} symbol(s), ~${String(result.tokens)} tokens.`,
            "info",
          );
          return;
        }
        if (lastBuild) {
          ctx.ui.notify(
            [
              `repo-map: ${String(lastBuild.files)} file(s), ${String(lastBuild.symbols)} symbol(s), ~${String(lastBuild.tokens)} tokens${lastBuild.truncated ? " (truncated)" : ""}`,
              `inject: ${config.inject} · budget: ${String(config.tokenBudget)} · parser: ${config.parser} · cache: ${config.cache ? "on" : "off"}`,
              `repo: ${lastBuild.identity.namespace}/${lastBuild.identity.worktreeId}${lastBuild.identity.gitSha ? ` @ ${lastBuild.identity.gitSha.slice(0, 12)}` : ""}`,
              `changed files: ${String(lastBuild.changed.length)}`,
            ].join("\n"),
            "info",
          );
          return;
        }
        const result = await build(ctx, {
          focusPaths: [],
          focusText: "",
          tokenBudget: config.tokenBudget,
          refresh: false,
        });
        ctx.ui.notify(
          `repo-map: ${String(result.files)} file(s), ${String(result.symbols)} symbol(s), ~${String(result.tokens)} tokens (${config.inject}).`,
          "info",
        );
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
      }
    },
  });
}
