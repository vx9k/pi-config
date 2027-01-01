// index.ts — devtools extension: sandbox-aware git, checks, diagnostics, review/diff.
import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { relative, resolve, sep } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  DEFAULT_TIMEOUT_MS,
  cancelledResult,
  formatAskSummary,
  guard,
  parseAskInput,
  timeoutResult,
  unsupportedResult,
  type AskUserQuestionResult,
} from "./ask-user-question.ts";
import { runQuestions, type AskUiHost } from "./ask-user-question-ui.ts";
import { createSandboxRuntime, findExecutable, type SandboxRuntime } from "../shared/sandbox.ts";
import { loadDevtoolsConfig, loadDevtoolsConfigResult, devtoolsConfigPath } from "./config.ts";
import {
  discoverChecks,
  executeCheck,
  formatCheckList,
  formatCheckResults,
  checkTouchesChanges,
  type CheckRunResult,
} from "./checks.ts";
import {
  buildCheckoutArgs,
  buildCommitCommand,
  buildFetchArgs,
  buildGitHelpArgs,
  buildGitRunArgs,
  buildPullArgs,
  buildPushArgs,
  buildStashArgs,
  buildTagCommand,
  collectUntrackedReview,
  detectDefaultBase,
  formatGitBranches,
  formatGitStatus,
  getGitBranches,
  getChangedFiles,
  getGitStatus,
  getUntrackedFiles,
  gitFailure,
  isGitOk,
  probeGit,
  runGit,
  validateGitPaths,
  validateRef,
  type GitContext,
  type GitProbe,
  type GitStashAction,
} from "./git.ts";
import {
  buildGhArgs,
  ghFailure,
  isGhOk,
  parseGitRemote,
  probeGh,
  runGh,
  type GhCommandParams,
  type GhContext,
  type GhMergeMethod,
  type GhProbe,
} from "./gh.ts";
import {
  formatProjectDiagnostics,
  isLikelyTestFile,
  parseDiagnostics,
  parseNumstat,
  scanDiffRisks,
  type DiffRisk,
  type ProjectDiagnostic,
} from "./parsers.ts";

interface NestedToolResult {
  isError?: boolean;
  content?: { type?: string; text?: string }[];
  details?: Record<string, unknown>;
}

function stripAt(value: string): string {
  return value.startsWith("@") ? value.slice(1) : value;
}

function toWorkspaceRelative(path: string, workspace: string): string {
  const rel = relative(resolve(workspace), resolve(path));
  if (rel && !rel.startsWith(".." + sep) && rel !== "..") return rel.split(sep).join("/");
  return path.split(sep).join("/");
}

function redactRemoteUrl(remote: string): string {
  return remote.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, "$1***@");
}

function nestedText(result: NestedToolResult | undefined): string {
  if (!result?.content) return "";
  return result.content
    .map((b) => b.text)
    .filter((text): text is string => typeof text === "string")
    .join("\n");
}

function severityFromLspNumber(severity: unknown): "error" | "warning" | "info" | "hint" {
  if (severity === 2) return "warning";
  if (severity === 3) return "info";
  if (severity === 4) return "hint";
  return "error";
}

function formatGitProbe(probe: GitProbe): string {
  if (!probe.available) return "not installed on PATH";
  const version = probe.version ? `v${probe.version}` : "version unknown";
  const where = probe.executable ? ` (${probe.executable})` : "";
  return `${version}${where}${probe.error ? `, probe error: ${probe.error}` : ""}`;
}

function formatGhProbe(probe: GhProbe): string {
  if (!probe.available) return "not installed on PATH";
  const version = probe.version ? `v${probe.version}` : "version unknown";
  const where = probe.executable ? ` (${probe.executable})` : "";
  const auth = probe.authSource === "none" ? "no token detected" : `auth=${probe.authSource}`;
  return `${version}${where}, ${auth}${probe.error ? `, probe error: ${probe.error}` : ""}`;
}

async function gitRepoViewFallback(ctx: GitContext): Promise<{ text: string; details: Record<string, unknown> }> {
  const remoteResult = await runGit(ctx, ["remote", "get-url", "origin"], { network: false });
  if (!isGitOk(remoteResult)) {
    throw new Error(
      "gh is not installed and this repository has no usable 'origin' remote. Install GitHub CLI (https://cli.github.com) for GitHub operations, or use the git tool for local work.",
    );
  }
  const remote = remoteResult.stdout.trim();
  const displayRemote = redactRemoteUrl(remote);
  const info = parseGitRemote(remote);
  const branchResult = await runGit(ctx, ["rev-parse", "--abbrev-ref", "HEAD"], { network: false });
  const branch = isGitOk(branchResult) ? branchResult.stdout.trim() : "";
  const lines = [
    `repo: ${info?.repo ?? "(unrecognized remote)"}`,
    `remote: ${displayRemote}`,
    ...(info ? [`host: ${info.host}`] : []),
    ...(branch ? [`branch: ${branch}`] : []),
    "gh is not installed; showing git remote details instead.",
  ];
  return {
    text: lines.join("\n"),
    details: {
      fallback: "git",
      repo: info?.repo ?? null,
      host: info?.host ?? null,
      remote: displayRemote,
      branch,
    },
  };
}

function convertLspDiagnostics(raw: unknown, workspace: string): ProjectDiagnostic[] {
  if (!Array.isArray(raw)) return [];
  const out: ProjectDiagnostic[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const d = item as {
      uri?: string;
      range?: { start?: { line?: number; character?: number } };
      severity?: unknown;
      code?: unknown;
      source?: string;
      message?: unknown;
    };
    if (typeof d.uri !== "string" || typeof d.message !== "string" || !d.range?.start) continue;
    let file = d.uri;
    try {
      file = fileURLToPath(d.uri);
    } catch {
      // keep raw URI
    }
    file = toWorkspaceRelative(file, workspace);
    out.push({
      file,
      line: (d.range.start.line ?? 0) + 1,
      column: (d.range.start.character ?? 0) + 1,
      severity: severityFromLspNumber(d.severity),
      message: d.message,
      ...(typeof d.code === "string" || typeof d.code === "number" ? { code: String(d.code) } : {}),
      source: d.source ? `lsp:${d.source}` : "lsp",
    });
  }
  return out;
}

function filterDiagnosticsByPath(
  diagnostics: readonly ProjectDiagnostic[],
  filterRel: string | undefined,
  isFile: boolean,
): ProjectDiagnostic[] {
  if (!filterRel) return [...diagnostics];
  return diagnostics.filter((d) => {
    if (d.file === filterRel) return true;
    if (isFile) return d.file === filterRel;
    return d.file.startsWith(filterRel.endsWith("/") ? filterRel : `${filterRel}/`);
  });
}

function dedupeDiagnostics(diagnostics: readonly ProjectDiagnostic[]): ProjectDiagnostic[] {
  const seen = new Set<string>();
  const out: ProjectDiagnostic[] = [];
  for (const d of diagnostics) {
    const key = `${d.file}:${d.line}:${d.column}:${d.severity}:${d.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  out.sort(
    (a, b) =>
      a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column || a.severity.localeCompare(b.severity),
  );
  return out;
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "git",
    label: "Git",
    description:
      "Sandbox-aware structured git operations: status, diff, log, show, branches, add, unstage, commit, fetch, pull, push, checkout, tag, stash, plus run/help/version for any git subcommand. Runs git inside the bubblewrap sandbox.",
    promptSnippet: "Inspect or update git state with structured output",
    promptGuidelines: [
      "Use git status/diff/log/show/branches instead of raw bash git for common inspection; use git add/commit/push when asked to commit or publish changes.",
      "Use git run for subcommands not covered by structured actions (clone, switch, restore, reset, merge, rebase, blame, reflog, worktree, …). Omit command to pass a full argv including global options. run is non-interactive, changes apply immediately, and network availability follows git.network.",
      'Use git help with a command (e.g. "stash push") or without a topic to list commands, and git version to check the installed git, before relying on unfamiliar flags. Use web_search for upstream release notes.',
      "The git tool is sandboxed: network is disabled in agent/devtools.json unless git.network is true; enable sandbox.json ssh for SSH signing/agent forwarding.",
    ],
    parameters: Type.Object({
      action: StringEnum([
        "status",
        "diff",
        "log",
        "show",
        "branches",
        "add",
        "unstage",
        "commit",
        "fetch",
        "pull",
        "push",
        "checkout",
        "tag",
        "stash",
        "version",
        "help",
        "run",
      ] as const),
      topic: Type.Optional(Type.String({ description: 'Command/subcommand for help, e.g. "stash push"' })),
      command: Type.Optional(Type.String({ description: 'Top-level git command for action=run, e.g. "rebase"' })),
      args: Type.Optional(
        Type.Array(Type.String({ description: "Arguments for action=run (full argv when command is omitted)" })),
      ),
      paths: Type.Optional(Type.Array(Type.String({ description: "Workspace-relative paths" }))),
      path: Type.Optional(Type.String({ description: "Single path filter / target" })),
      staged: Type.Optional(Type.Boolean({ description: "Diff staged changes" })),
      stat: Type.Optional(Type.Boolean({ description: "Show diffstat" })),
      limit: Type.Optional(Type.Number({ description: "Log limit (1-100)" })),
      ref: Type.Optional(Type.String({ description: "Ref for show/checkout/tag (default HEAD)" })),
      name: Type.Optional(Type.String({ description: "Tag name for tag" })),
      branch: Type.Optional(Type.String({ description: "Branch name for checkout/pull/push" })),
      remote: Type.Optional(Type.String({ description: "Remote name for fetch/pull/push" })),
      setUpstream: Type.Optional(Type.Boolean({ description: "Push -u (set upstream)" })),
      forceWithLease: Type.Optional(Type.Boolean({ description: "Push --force-with-lease" })),
      dryRun: Type.Optional(Type.Boolean({ description: "Push --dry-run" })),
      prune: Type.Optional(Type.Boolean({ description: "Fetch --prune" })),
      rebase: Type.Optional(Type.Boolean({ description: "Pull --rebase" })),
      ffOnly: Type.Optional(Type.Boolean({ description: "Pull --ff-only" })),
      create: Type.Optional(Type.Boolean({ description: "Checkout -b (create branch)" })),
      startPoint: Type.Optional(Type.String({ description: "Checkout start point when creating a branch" })),
      annotated: Type.Optional(Type.Boolean({ description: "Create an annotated tag" })),
      allowEmpty: Type.Optional(Type.Boolean({ description: "Commit --allow-empty" })),
      noEdit: Type.Optional(Type.Boolean({ description: "Commit/amend without editing the message" })),
      stashAction: Type.Optional(StringEnum(["push", "list", "pop", "apply", "drop", "show"] as const)),
      includeUntracked: Type.Optional(Type.Boolean({ description: "Stash push -u" })),
      stashRef: Type.Optional(Type.String({ description: "Stash ref like stash@{0}" })),
      message: Type.Optional(Type.String({ description: "Commit/tag/stash message" })),
      all: Type.Optional(Type.Boolean({ description: "Commit -a or fetch --all" })),
      amend: Type.Optional(Type.Boolean({ description: "Amend last commit" })),
      sign: Type.Optional(Type.Boolean({ description: "Override signing for commit/tag (false disables signing)" })),
      skipHooks: Type.Optional(Type.Boolean({ description: "Commit --no-verify (skip hooks)" })),
      tags: Type.Optional(Type.Boolean({ description: "Fetch/push --tags" })),
      timeoutSec: Type.Optional(Type.Number({ description: "Timeout override in seconds" })),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const config = loadDevtoolsConfig(getAgentDir());
      if (!config.enabled || !config.git.enabled) throw new Error("Git tool is disabled in agent/devtools.json.");
      const workspace = resolve(ctx.cwd);
      const runtime = await createSandboxRuntime(getAgentDir(), workspace);
      const gitCtx: GitContext = {
        agentDir: getAgentDir(),
        workspace,
        runtime,
        config,
        signal,
      };
      const action = params.action as string;
      if (action === "version") {
        const probe = await probeGit(gitCtx);
        return {
          content: [{ type: "text" as const, text: `git: ${formatGitProbe(probe)}` }],
          details: { action, ...probe },
        };
      }
      if (action === "help") {
        const args = buildGitHelpArgs({ topic: params.topic });
        const result = await runGit(gitCtx, args, { timeoutSec: params.timeoutSec, network: false });
        const text = result.combined.trim() || result.stdout.trim();
        if (!isGitOk(result) && !text) throw gitFailure(result, "help");
        return {
          content: [{ type: "text" as const, text: text || "(no help output)" }],
          details: { action, args, exitCode: result.exitCode, truncated: result.truncated },
        };
      }
      if (action === "run") {
        const args = buildGitRunArgs({ command: params.command, args: params.args });
        const result = await runGit(gitCtx, args, { timeoutSec: params.timeoutSec });
        if (!isGitOk(result)) throw gitFailure(result, "run");
        return {
          content: [{ type: "text" as const, text: result.combined.trim() || result.stdout.trim() || "(no output)" }],
          details: { action, args, exitCode: result.exitCode, truncated: result.truncated },
        };
      }
      const rawPaths = [...(params.paths ?? []), ...(params.path ? [params.path] : [])];
      if (action === "status") {
        const { status, result } = await getGitStatus(gitCtx);
        return {
          content: [{ type: "text" as const, text: formatGitStatus(status) }],
          details: { action, status, exitCode: result.exitCode },
        };
      }
      if (action === "branches") {
        const { branches } = await getGitBranches(gitCtx);
        return {
          content: [{ type: "text" as const, text: formatGitBranches(branches) }],
          details: { action, branches },
        };
      }
      if (action === "diff") {
        const args = ["diff"];
        if (params.staged) args.push("--cached");
        if (params.stat) args.push("--stat");
        const safePaths = rawPaths.length > 0 ? await validateGitPaths(rawPaths, { workspace, runtime }) : [];
        if (safePaths.length > 0) args.push("--", ...safePaths);
        const result = await runGit(gitCtx, args, { timeoutSec: params.timeoutSec });
        if (!isGitOk(result)) throw gitFailure(result, "diff");
        return {
          content: [{ type: "text" as const, text: result.stdout.trim() || "(no diff)" }],
          details: { action, truncated: result.truncated, exitCode: result.exitCode },
        };
      }
      if (action === "log") {
        const limit = Math.min(100, Math.max(1, Math.floor(params.limit ?? 10)));
        const safePaths = rawPaths.length > 0 ? await validateGitPaths(rawPaths, { workspace, runtime }) : [];
        const args = ["log", `--max-count=${limit}`, "--date=short", "--pretty=format:%h %ad %s"];
        if (safePaths.length > 0) args.push("--", ...safePaths);
        const result = await runGit(gitCtx, args, { timeoutSec: params.timeoutSec });
        if (!isGitOk(result)) throw gitFailure(result, "log");
        return {
          content: [{ type: "text" as const, text: result.stdout.trim() || "(no commits)" }],
          details: { action, limit, exitCode: result.exitCode },
        };
      }
      if (action === "show") {
        const ref = validateRef(params.ref ?? "HEAD");
        const result = await runGit(gitCtx, ["show", "--stat", "--patch", "--format=fuller", ref], {
          timeoutSec: params.timeoutSec,
        });
        if (!isGitOk(result)) throw gitFailure(result, "show");
        return {
          content: [{ type: "text" as const, text: result.stdout.trim() || "(empty)" }],
          details: { action, ref, truncated: result.truncated },
        };
      }
      if (action === "add" || action === "unstage") {
        if (rawPaths.length === 0) throw new Error(`git ${action} requires at least one path.`);
        const safePaths = await validateGitPaths(rawPaths, { workspace, runtime });
        if (safePaths.length === 0) throw new Error(`git ${action} requires a non-empty path.`);
        const args = action === "add" ? ["add", "--", ...safePaths] : ["reset", "-q", "--", ...safePaths];
        const result = await runGit(gitCtx, args, { timeoutSec: params.timeoutSec });
        if (!isGitOk(result)) throw gitFailure(result, action);
        return {
          content: [
            { type: "text" as const, text: `${action === "add" ? "Staged" : "Unstaged"}: ${safePaths.join(", ")}` },
          ],
          details: { action, paths: safePaths },
        };
      }
      if (action === "commit") {
        const { argsPrefix, args } = buildCommitCommand({
          message: params.message,
          all: params.all,
          amend: params.amend,
          noEdit: params.noEdit,
          allowEmpty: params.allowEmpty,
          sign: params.sign,
          skipHooks: params.skipHooks,
        });
        const result = await runGit(gitCtx, args, { timeoutSec: params.timeoutSec, argsPrefix });
        if (!isGitOk(result)) throw gitFailure(result, "commit");
        return {
          content: [{ type: "text" as const, text: result.combined.trim() || "Committed." }],
          details: { action, exitCode: result.exitCode, signed: params.sign !== false },
        };
      }
      if (action === "fetch" || action === "pull" || action === "push") {
        if (!config.git.network) {
          throw new Error(`git ${action} requires network: set git.network=true in agent/devtools.json.`);
        }
      }
      if (action === "fetch") {
        const args = buildFetchArgs({
          remote: params.remote,
          all: params.all,
          prune: params.prune,
          tags: params.tags,
        });
        const result = await runGit(gitCtx, args, { timeoutSec: params.timeoutSec });
        if (!isGitOk(result)) throw gitFailure(result, "fetch");
        return {
          content: [{ type: "text" as const, text: result.combined.trim() || "Fetched." }],
          details: { action, args, exitCode: result.exitCode },
        };
      }
      if (action === "pull") {
        const args = buildPullArgs({
          remote: params.remote,
          branch: params.branch,
          rebase: params.rebase,
          ffOnly: params.ffOnly,
        });
        const result = await runGit(gitCtx, args, { timeoutSec: params.timeoutSec });
        if (!isGitOk(result)) throw gitFailure(result, "pull");
        return {
          content: [{ type: "text" as const, text: result.combined.trim() || "Pulled." }],
          details: { action, args, exitCode: result.exitCode },
        };
      }
      if (action === "push") {
        const args = buildPushArgs({
          remote: params.remote,
          branch: params.branch,
          setUpstream: params.setUpstream,
          forceWithLease: params.forceWithLease,
          tags: params.tags,
          dryRun: params.dryRun,
        });
        const result = await runGit(gitCtx, args, { timeoutSec: params.timeoutSec });
        if (!isGitOk(result)) throw gitFailure(result, "push");
        return {
          content: [{ type: "text" as const, text: result.combined.trim() || "Pushed." }],
          details: { action, args, exitCode: result.exitCode, forceWithLease: Boolean(params.forceWithLease) },
        };
      }
      if (action === "checkout") {
        const args = buildCheckoutArgs({
          branch: params.branch,
          ref: params.ref,
          create: params.create,
          startPoint: params.startPoint,
        });
        const result = await runGit(gitCtx, args, { timeoutSec: params.timeoutSec });
        if (!isGitOk(result)) throw gitFailure(result, "checkout");
        return {
          content: [{ type: "text" as const, text: result.combined.trim() || "Checked out." }],
          details: { action, args, exitCode: result.exitCode },
        };
      }
      if (action === "tag") {
        const name = params.name ?? params.branch;
        if (!name) throw new Error("git tag requires name.");
        const { argsPrefix, args } = buildTagCommand({
          name,
          message: params.message,
          annotated: params.annotated,
          sign: params.sign,
          ref: params.ref,
        });
        const result = await runGit(gitCtx, args, { timeoutSec: params.timeoutSec, argsPrefix });
        if (!isGitOk(result)) throw gitFailure(result, "tag");
        return {
          content: [{ type: "text" as const, text: result.combined.trim() || "Tagged." }],
          details: { action, args, exitCode: result.exitCode, signed: params.sign !== false },
        };
      }
      if (action === "stash") {
        const args = buildStashArgs({
          stashAction: params.stashAction as GitStashAction | undefined,
          message: params.message,
          includeUntracked: params.includeUntracked,
          stashRef: params.stashRef,
        });
        const result = await runGit(gitCtx, args, { timeoutSec: params.timeoutSec });
        if (!isGitOk(result)) throw gitFailure(result, "stash");
        return {
          content: [{ type: "text" as const, text: result.combined.trim() || result.stdout.trim() || "Done." }],
          details: { action, args, exitCode: result.exitCode },
        };
      }
      throw new Error(`Unsupported git action: ${action}`);
    },
  });

  pi.registerTool({
    name: "gh",
    label: "GitHub CLI",
    description:
      "Sandbox-aware GitHub CLI (gh): auth/repo/PR/issue/Actions actions, arbitrary API, and run/help/version passthrough for the full CLI. Probes the installed gh version/auth and falls back to git remote details for repo_view when gh is absent. Runs gh inside bubblewrap with the host gh token forwarded only to this invocation.",
    promptSnippet: "Use gh for GitHub PRs, issues, Actions runs, API queries, and any other gh command",
    promptGuidelines: [
      "Use gh instead of raw curl/network commands for GitHub operations; it runs sandboxed with controlled network access and host gh auth.",
      "Use gh run for any gh subcommand without a structured action, and gh help <topic> to discover flags for the installed version instead of guessing. Use gh version to check the installed version/auth state, and web_search for upstream release notes.",
      "Use gh api for arbitrary GitHub REST endpoints and raw only as a compatibility alias for full argv. If gh is not installed, use the git tool for local repository work.",
    ],
    parameters: Type.Object({
      action: StringEnum([
        "auth_status",
        "repo_view",
        "pr_list",
        "pr_view",
        "pr_diff",
        "pr_checks",
        "pr_create",
        "pr_comment",
        "pr_merge",
        "issue_list",
        "issue_view",
        "issue_create",
        "issue_comment",
        "issue_close",
        "run_list",
        "run_view",
        "api",
        "raw",
        "version",
        "help",
        "run",
      ] as const),
      host: Type.Optional(Type.String({ description: "GitHub hostname for auth_status" })),
      repo: Type.Optional(Type.String({ description: "GitHub repo (owner/repo)" })),
      target: Type.Optional(Type.Union([Type.String(), Type.Number()], { description: "PR/issue/run number or URL" })),
      state: Type.Optional(Type.String({ description: "List state: open, closed, merged, all" })),
      limit: Type.Optional(Type.Number({ description: "List limit (1-100)" })),
      search: Type.Optional(Type.String({ description: "Search query for list actions" })),
      title: Type.Optional(Type.String({ description: "Title for create actions" })),
      body: Type.Optional(Type.String({ description: "Body/comment text" })),
      base: Type.Optional(Type.String({ description: "PR base branch" })),
      head: Type.Optional(Type.String({ description: "PR head branch" })),
      draft: Type.Optional(Type.Boolean({ description: "Create PR as draft" })),
      comments: Type.Optional(Type.Boolean({ description: "Include comments when viewing PR/issue" })),
      mergeMethod: Type.Optional(StringEnum(["merge", "squash", "rebase"] as const)),
      auto: Type.Optional(Type.Boolean({ description: "PR merge --auto" })),
      deleteBranch: Type.Optional(Type.Boolean({ description: "PR merge --delete-branch" })),
      labels: Type.Optional(Type.Array(Type.String({ description: "Label names" }))),
      method: Type.Optional(StringEnum(["GET", "POST", "PATCH", "PUT", "DELETE"] as const)),
      endpoint: Type.Optional(Type.String({ description: "GitHub REST endpoint path for api" })),
      fields: Type.Optional(
        Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()]), {
          description: "API fields (-f strings / -F typed values)",
        }),
      ),
      headers: Type.Optional(Type.Array(Type.String({ description: "Extra HTTP header (Name: value)" }))),
      log: Type.Optional(Type.Boolean({ description: "run_view --log" })),
      logFailed: Type.Optional(Type.Boolean({ description: "run_view --log-failed" })),
      args: Type.Optional(Type.Array(Type.String({ description: "Arguments for action=raw or action=run" }))),
      command: Type.Optional(Type.String({ description: 'gh command for action=run, e.g. "release"' })),
      topic: Type.Optional(
        Type.String({ description: 'Help topic/command path for action=help, e.g. "release create"' }),
      ),
      timeoutSec: Type.Optional(Type.Number({ description: "Timeout override in seconds" })),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const agentDir = getAgentDir();
      const config = loadDevtoolsConfig(agentDir);
      if (!config.enabled || !config.gh.enabled) throw new Error("gh tool is disabled in agent/devtools.json.");
      // StringEnum yields a pi-schema Schema inside a typebox Object, which
      // Static<> widens to unknown; the schema already restricts the values.
      const action = params.action as string;
      const workspace = resolve(ctx.cwd);
      const runtime = await createSandboxRuntime(agentDir, workspace);
      const ghCtx: GhContext = {
        agentDir,
        workspace,
        runtime,
        config,
        signal,
      };
      if (action === "version") {
        const probe = await probeGh(ghCtx);
        return {
          content: [{ type: "text" as const, text: `gh: ${formatGhProbe(probe)}` }],
          details: { action, ...probe },
        };
      }
      if (findExecutable("gh", runtime.user) === undefined) {
        if (action === "repo_view" && !params.repo) {
          const fallback = await gitRepoViewFallback({ agentDir, workspace, runtime, config, signal });
          return {
            content: [{ type: "text" as const, text: fallback.text }],
            details: { action, ...fallback.details },
          };
        }
        throw new Error(
          "gh (GitHub CLI) is not installed or not on PATH. Install GitHub CLI (https://cli.github.com) for GitHub operations; use the git tool for local repository work.",
        );
      }
      const ghParams: GhCommandParams = {
        action,
        ...(params.command !== undefined ? { command: params.command } : {}),
        ...(params.topic !== undefined ? { topic: params.topic } : {}),
        ...(params.host !== undefined ? { host: params.host } : {}),
        ...(params.repo !== undefined ? { repo: params.repo } : {}),
        ...(params.target !== undefined ? { target: params.target } : {}),
        ...(params.state !== undefined ? { state: params.state } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
        ...(params.search !== undefined ? { search: params.search } : {}),
        ...(params.title !== undefined ? { title: params.title } : {}),
        ...(params.body !== undefined ? { body: params.body } : {}),
        ...(params.base !== undefined ? { base: params.base } : {}),
        ...(params.head !== undefined ? { head: params.head } : {}),
        ...(params.draft !== undefined ? { draft: params.draft } : {}),
        ...(params.comments !== undefined ? { comments: params.comments } : {}),
        ...(params.mergeMethod !== undefined ? { mergeMethod: params.mergeMethod as GhMergeMethod } : {}),
        ...(params.auto !== undefined ? { auto: params.auto } : {}),
        ...(params.deleteBranch !== undefined ? { deleteBranch: params.deleteBranch } : {}),
        ...(params.labels !== undefined ? { labels: params.labels } : {}),
        ...(params.method !== undefined ? { method: params.method as string } : {}),
        ...(params.endpoint !== undefined ? { endpoint: params.endpoint } : {}),
        ...(params.fields !== undefined ? { fields: params.fields } : {}),
        ...(params.headers !== undefined ? { headers: params.headers } : {}),
        ...(params.log !== undefined ? { log: params.log } : {}),
        ...(params.logFailed !== undefined ? { logFailed: params.logFailed } : {}),
        ...(params.args !== undefined ? { args: params.args } : {}),
      };
      const args = buildGhArgs(ghParams);
      const result = await runGh(ghCtx, args, {
        timeoutSec: params.timeoutSec,
        ...(action === "help" ? { network: false } : {}),
      });
      if (!isGhOk(result)) {
        const failingChecks =
          action === "pr_checks" &&
          result.exitCode === 1 &&
          !result.error &&
          !result.timedOut &&
          !result.aborted &&
          result.stdout.trim() !== "";
        if (!failingChecks) throw ghFailure(result, action);
      }
      const text = result.stdout.trim() || result.combined.trim() || "(no output)";
      return {
        content: [{ type: "text" as const, text }],
        details: { action, args, exitCode: result.exitCode, truncated: result.truncated },
      };
    },
  });

  pi.registerTool({
    name: "checks",
    label: "Checks",
    description:
      "Discover and run sandboxed project checks (tests, typecheck, lint, build). Auto-detects root and monorepo package scripts plus Cargo, Go, Swift, Maven/Gradle, Ruby, Zig, Python, Nix, Make and .NET; supports custom commands, changed-package filtering, bounded parallel runs, and streamed progress.",
    promptSnippet: "List or run project checks (tests/typecheck/lint/build) in the sandbox",
    promptGuidelines: [
      "Use checks list to see available project checks and checks run to execute selected checks in the sandbox instead of ad-hoc shell commands.",
      "checks run defaults to sequential execution; pass concurrency (1-8) only for independent checks that do not share build directories, ports, or output files. Pass changed=true to run only checks whose package cwd contains changed files.",
    ],
    parameters: Type.Object({
      action: StringEnum(["list", "run"] as const),
      name: Type.Optional(Type.String({ description: "Run a single check id" })),
      names: Type.Optional(Type.Array(Type.String({ description: "Run selected check ids" }))),
      concurrency: Type.Optional(Type.Number({ description: "Max checks to run in parallel (1-8, default 1)" })),
      changed: Type.Optional(Type.Boolean({ description: "Only run checks whose cwd contains changed files" })),
      timeoutSec: Type.Optional(Type.Number({ description: "Timeout override per check" })),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const agentDir = getAgentDir();
      const config = loadDevtoolsConfig(agentDir);
      if (!config.enabled || !config.checks.enabled) {
        throw new Error("Checks tool is disabled in agent/devtools.json.");
      }
      const workspace = resolve(ctx.cwd);
      const checks = await discoverChecks(workspace, config);
      if (params.action === "list") {
        return {
          content: [{ type: "text" as const, text: formatCheckList(checks) }],
          details: { action: "list", count: checks.length, checks },
        };
      }
      const requested = [...(params.names ?? []), ...(params.name ? [params.name] : [])];
      let selected = checks.filter((c) => c.enabled);
      if (requested.length > 0) {
        const missing = requested.filter((id) => !checks.some((c) => c.id === id));
        if (missing.length > 0) {
          throw new Error(
            `Unknown check id(s): ${missing.join(", ")}. Available: ${checks.map((c) => c.id).join(", ")}`,
          );
        }
        selected = checks.filter((c) => requested.includes(c.id));
      }
      if (selected.length === 0) {
        return {
          content: [{ type: "text" as const, text: "No enabled checks found." }],
          details: { action: "run", results: [] },
        };
      }
      const runtime = await createSandboxRuntime(agentDir, workspace);
      if (params.changed) {
        const gitCtx: GitContext = { agentDir, workspace, runtime, config, signal };
        const changed = await getChangedFiles(gitCtx);
        if (changed.length === 0) {
          return {
            content: [{ type: "text" as const, text: "No changed files detected; nothing to run." }],
            details: { action: "run", changed: true, results: [] },
          };
        }
        selected = selected.filter((check) => checkTouchesChanges(check, changed));
        if (selected.length === 0) {
          return {
            content: [{ type: "text" as const, text: "No enabled checks match the changed files." }],
            details: { action: "run", changed: true, results: [] },
          };
        }
      }
      if (requested.length === 0) {
        const missing = selected.filter((check) => check.available === false);
        selected = selected.filter((check) => check.available !== false);
        if (selected.length === 0) {
          const detail = missing
            .map((check) => `${check.id} (${check.requiredExecutable ?? "missing tool"})`)
            .join(", ");
          return {
            content: [{ type: "text" as const, text: `No runnable checks; missing: ${detail}` }],
            details: { action: "run", results: [] },
          };
        }
      }
      const requestedConcurrency = Number.isFinite(params.concurrency) ? (params.concurrency ?? 1) : 1;
      const concurrency = Math.min(8, Math.max(1, Math.floor(requestedConcurrency)));
      const results: (CheckRunResult | undefined)[] = new Array<CheckRunResult | undefined>(selected.length);
      const running = new Map<string, string>();
      let lastUpdateAt = 0;
      const emitProgress = (force = false) => {
        if (!onUpdate) return;
        const now = Date.now();
        if (!force && now - lastUpdateAt < 200) return;
        lastUpdateAt = now;
        const done = results.filter((result) => result !== undefined).length;
        const tails = [...running.entries()].map(([id, tail]) => `  ${id}: ${tail}`);
        const text = `Running checks (${done}/${selected.length}, concurrency ${concurrency})...${tails.length > 0 ? `\n${tails.join("\n")}` : ""}`;
        onUpdate({
          content: [{ type: "text" as const, text }],
          details: {
            phase: "checks",
            done,
            total: selected.length,
            concurrency,
            running: [...running.keys()],
          },
        });
      };
      let cursor = 0;
      const worker = async () => {
        while (!signal?.aborted) {
          const index = cursor;
          cursor += 1;
          const check = selected[index];
          if (!check) return;
          running.set(check.id, "starting...");
          emitProgress(true);
          const result = await executeCheck({
            agentDir,
            workspace,
            runtime,
            config,
            check,
            timeoutOverrideSec: params.timeoutSec,
            signal,
            onData: (chunk, stream) => {
              const line = chunk
                .toString("utf8")
                .split(/\r?\n/)
                .map((part) => part.trim())
                .filter(Boolean)
                .at(-1);
              if (line) running.set(check.id, `${stream === "stderr" ? "!" : ""}${line.slice(0, 160)}`);
              emitProgress();
            },
          });
          running.delete(check.id);
          results[index] = result;
          emitProgress(true);
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, () => worker()));
      const completed = results.filter((result): result is CheckRunResult => result !== undefined);
      return {
        content: [{ type: "text" as const, text: formatCheckResults(completed) }],
        details: {
          action: "run",
          concurrency,
          changed: Boolean(params.changed),
          results: completed.map((r) => ({
            id: r.id,
            kind: r.kind,
            command: r.command,
            ok: r.ok,
            exitCode: r.exitCode,
            timedOut: r.timedOut,
            aborted: r.aborted,
            durationMs: r.durationMs,
            truncated: r.truncated,
            ...(r.error ? { error: r.error } : {}),
          })),
        },
      };
    },
  });

  pi.registerTool({
    name: "diagnostics",
    label: "Diagnostics",
    description:
      "Aggregate project diagnostics from active LSP servers and configured checks (typecheck/lint/check), grouped by file/line/severity. Auto-parses JSON, SARIF, ESLint/LSP/Ruff output plus common compiler text and custom regex patterns.",
    promptSnippet: "Aggregate LSP + check diagnostics across the project",
    promptGuidelines: [
      "Use diagnostics after larger edits to aggregate LSP and typecheck/lint failures before reporting completion. Structured tool output (JSON/SARIF) is parsed automatically; use diagnostics.patterns for tools with custom text formats.",
    ],
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: "Limit to a workspace file or directory" })),
      useLsp: Type.Optional(Type.Boolean({ description: "Include LSP diagnostics (default true)" })),
      runChecks: Type.Optional(Type.Boolean({ description: "Run diagnostic checks (default true)" })),
      checks: Type.Optional(Type.Array(Type.String({ description: "Restrict to specific check ids" }))),
      timeoutSec: Type.Optional(Type.Number({ description: "Timeout override per check" })),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const agentDir = getAgentDir();
      const config = loadDevtoolsConfig(agentDir);
      if (!config.enabled || !config.diagnostics.enabled) {
        throw new Error("Diagnostics tool is disabled in agent/devtools.json.");
      }
      const workspace = resolve(ctx.cwd);
      const runtime: SandboxRuntime = await createSandboxRuntime(agentDir, workspace);
      let filterRel: string | undefined;
      let filterIsFile = false;
      let lspPath: string | undefined;
      if (params.path) {
        const abs = resolve(workspace, stripAt(params.path));
        const rel = relative(workspace, abs);
        if (!rel.startsWith(".." + sep) && rel !== "..") filterRel = rel.split(sep).join("/");
        try {
          const st = await stat(abs);
          filterIsFile = st.isFile();
          if (st.isFile()) lspPath = abs;
        } catch {
          // Missing path: still filter by lexical path.
        }
      }
      const diagnostics: ProjectDiagnostic[] = [];
      const sources: string[] = [];
      const checkSummaries: {
        id: string;
        command: string;
        ok: boolean;
        exitCode: number | null;
        timedOut: boolean;
        durationMs: number;
      }[] = [];
      const lspInfo: Record<string, unknown> = {};

      if (config.diagnostics.includeLsp && params.useLsp !== false) {
        const toolsValue: unknown = Reflect.get(ctx, "tools");
        const availableTools: unknown[] = Array.isArray(toolsValue) ? toolsValue : [];
        const hasLsp = availableTools.some((tool) => {
          if (typeof tool === "string") return tool === "lsp";
          if (tool === null || typeof tool !== "object") return false;
          return Reflect.get(tool, "name") === "lsp";
        });
        if (hasLsp || availableTools.length === 0) {
          onUpdate?.({
            content: [{ type: "text" as const, text: "Collecting LSP diagnostics..." }],
            details: { phase: "lsp" },
          });
          try {
            const nested = (await ctx.executeTool(
              "lsp",
              { action: "diagnostics", ...(lspPath ? { path: lspPath } : {}) },
              signal ? { signal } : {},
            )) as NestedToolResult;
            if (!nested.isError) {
              sources.push("lsp");
              lspInfo["ok"] = true;
              lspInfo["server"] = nested.details?.["server"];
              lspInfo["path"] = nested.details?.["path"];
              const fromDetails = convertLspDiagnostics(nested.details?.["diagnostics"], workspace);
              if (fromDetails.length > 0) diagnostics.push(...fromDetails);
              else {
                const text = nestedText(nested);
                diagnostics.push(
                  ...parseDiagnostics(text, "lsp", workspace, { patterns: config.diagnostics.patterns }),
                );
              }
            } else {
              lspInfo["ok"] = false;
              lspInfo["error"] = nestedText(nested).slice(0, 500);
            }
          } catch (err) {
            lspInfo["ok"] = false;
            lspInfo["error"] = err instanceof Error ? err.message : String(err);
          }
        } else {
          lspInfo["ok"] = false;
          lspInfo["error"] = "lsp tool unavailable";
        }
      }

      if (config.diagnostics.includeChecks && params.runChecks !== false) {
        const allChecks = await discoverChecks(workspace, config);
        let selected = allChecks.filter((c) => c.enabled && c.diagnostic);
        const requested = params.checks;
        if (requested && requested.length > 0) {
          selected = allChecks.filter((c) => requested.includes(c.id));
        }
        for (const check of selected) {
          if (signal?.aborted) break;
          onUpdate?.({
            content: [{ type: "text" as const, text: `Running diagnostic check ${check.id}...` }],
            details: { phase: "check", check: check.id },
          });
          const result = await executeCheck({
            agentDir,
            workspace,
            runtime,
            config,
            check,
            timeoutOverrideSec: params.timeoutSec,
            signal,
          });
          sources.push(`check:${check.id}`);
          checkSummaries.push({
            id: check.id,
            command: check.command,
            ok: result.ok,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            durationMs: result.durationMs,
          });
          diagnostics.push(
            ...parseDiagnostics(result.combined, `check:${check.id}`, workspace, {
              patterns: config.diagnostics.patterns,
            }),
          );
        }
      }

      const filtered = dedupeDiagnostics(filterDiagnosticsByPath(diagnostics, filterRel, filterIsFile));
      const limited = filtered.slice(0, config.diagnostics.maxItems);
      const checkSummaryText =
        checkSummaries.length > 0
          ? `Checks: ${checkSummaries.map((c) => `${c.id}=${c.ok ? "ok" : `fail(${c.exitCode ?? "?"})`}`).join(", ")}`
          : "Checks: none run";
      const lspError = typeof lspInfo["error"] === "string" && !lspInfo["ok"] ? `\nLSP: ${lspInfo["error"]}` : "";
      const text = `${formatProjectDiagnostics(limited, workspace, config.diagnostics.maxItems)}\n${checkSummaryText}${lspError}`;
      return {
        content: [{ type: "text" as const, text }],
        details: {
          diagnostics: limited,
          total: filtered.length,
          checks: checkSummaries,
          lsp: lspInfo,
          sources,
          workspace,
        },
      };
    },
  });

  const TIMED_OUT = Symbol("timed-out");
  const ABORTED = Symbol("aborted");

  pi.registerTool({
    name: "ask_user_question",
    label: "Ask User",
    description:
      "Pause mid-turn to ask the user a structured question: single-select, multi-select or a custom free-text answer. Use it for genuine forks where guessing would be expensive. Fails closed with status unsupported when no interactive UI is attached.",
    promptSnippet: "Ask the user a structured question when a fork is genuinely ambiguous",
    promptGuidelines: [
      "Call ask_user_question only for real forks: architectural choices, destructive or ambiguous scope, multiple defensible trade-offs.",
      "Budget: one call per turn, and questions cost 5 per call (a multi-select question costs 2 because it loops). Prefer 1 lead question; a batch is rejected if it exceeds the budget.",
      "Do not call it for routine edits, reversible local choices, or anything the 4:1 TDD loop can verify on its own - act there.",
      "If it returns status unsupported, cancelled or timeout, present the options as plain assistant text instead of retrying.",
      "Prefer one strong question over many weak ones; batch only questions that are independent, since a cancellation discards the rest of the batch.",
    ],
    parameters: Type.Object({
      questions: Type.Array(
        Type.Object({
          id: Type.String({ description: "Stable identifier used as the answer key" }),
          header: Type.String({ description: "Short chip label (max 16 chars)" }),
          question: Type.String({ description: "The prompt shown to the user" }),
          options: Type.Array(
            Type.Object({
              label: Type.String({ description: "Text the user sees" }),
              description: Type.Optional(Type.String({ description: "Secondary explanatory line" })),
              value: Type.Optional(Type.String({ description: "Value returned instead of the label" })),
            }),
          ),
          multiSelect: Type.Optional(Type.Boolean({ description: "Allow several selections (default false)" })),
          allowOther: Type.Optional(Type.Boolean({ description: "Offer a custom answer (default true)" })),
        }),
      ),
      contextNote: Type.Optional(Type.String({ description: "Brief reason why clarification is needed" })),
      timeoutMs: Type.Optional(Type.Number({ description: "Give up after this many milliseconds" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const parsed = parseAskInput(params);
      if (!parsed.ok) {
        return {
          content: [{ type: "text" as const, text: "ask_user_question rejected: " + parsed.error }],
          details: { status: "invalid", error: parsed.error },
        };
      }
      const input = parsed.value;
      const finish = (result: AskUserQuestionResult) => ({
        content: [
          { type: "text" as const, text: formatAskSummary(result, input) + "\n\n" + JSON.stringify(result, null, 2) },
        ],
        details: result,
      });

      if (!ctx.hasUI) {
        return finish(
          unsupportedResult(
            input,
            "no interactive UI is attached (headless, RPC or print mode); present the options as plain text and continue",
          ),
        );
      }

      const host: AskUiHost = {
        select: (title, options) => ctx.ui.select(title, options),
        input: (title, placeholder) => ctx.ui.input(title, placeholder),
      };
      const outcome = await guard<AskUserQuestionResult | typeof TIMED_OUT | typeof ABORTED>(
        runQuestions(input, host),
        {
          timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          signal,
          onTimeout: () => TIMED_OUT,
          onAbort: () => ABORTED,
        },
      );
      if (outcome === TIMED_OUT) return finish(timeoutResult(input, {}));
      if (outcome === ABORTED) return finish(cancelledResult(input, {}, "aborted before the user answered"));
      return finish(outcome);
    },
  });

  pi.registerTool({
    name: "review",
    label: "Review",
    description:
      "Code review/diff helper: summarize changed files, totals, tests touched, untracked files, secret/sensitive-file risks, and diff patch. Includes untracked files in working-tree diffs and supports repositories without commits.",
    promptSnippet: "Review current or branch diff with risk and test-file summary",
    promptGuidelines: [
      "Use review before committing or when asked to review changes; it provides structured diff stats and risk warnings without leaving the sandbox.",
    ],
    parameters: Type.Object({
      action: StringEnum(["diff", "review"] as const),
      base: Type.Optional(Type.String({ description: 'Base ref for branch review (merge-base .. HEAD), or "auto"' })),
      staged: Type.Optional(Type.Boolean({ description: "Review staged changes only" })),
      path: Type.Optional(Type.String({ description: "Limit to a workspace path" })),
      maxBytes: Type.Optional(Type.Number({ description: "Max diff bytes (default from config)" })),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const agentDir = getAgentDir();
      const config = loadDevtoolsConfig(agentDir);
      if (!config.enabled || !config.review.enabled) {
        throw new Error("Review tool is disabled in agent/devtools.json.");
      }
      const workspace = resolve(ctx.cwd);
      const runtime = await createSandboxRuntime(agentDir, workspace);
      const gitCtx: GitContext = {
        agentDir,
        workspace,
        runtime,
        config,
        signal: _signal,
      };
      const maxBytes = Math.min(512 * 1024, Math.max(1024, params.maxBytes ?? config.review.maxDiffBytes));
      const safePaths = params.path ? await validateGitPaths([params.path], { workspace, runtime }) : [];
      const requestedBase = params.base === "auto" ? await detectDefaultBase(gitCtx) : params.base;
      if (params.base === "auto" && !requestedBase) {
        throw new Error("Could not detect a default base branch; pass base explicitly.");
      }
      const hasBase = requestedBase !== undefined;
      let reviewBase = "HEAD";
      let headExists = true;
      if (!hasBase) {
        const headRes = await runGit(gitCtx, ["rev-parse", "--verify", "--quiet", "HEAD"], { network: false });
        headExists = isGitOk(headRes);
        if (!headExists) {
          const nullDevice = runtime.platform.isWindows ? "NUL" : "/dev/null";
          const emptyTree = await runGit(gitCtx, ["hash-object", "-t", "tree", nullDevice], { network: false });
          if (!isGitOk(emptyTree)) throw gitFailure(emptyTree, "hash-object");
          reviewBase = emptyTree.stdout.trim();
        }
      }
      let diffFlags: string[];
      let scopeLabel: string;
      if (requestedBase) {
        const base = validateRef(requestedBase);
        const mergeBaseRes = await runGit(gitCtx, ["merge-base", base, "HEAD"]);
        if (!isGitOk(mergeBaseRes)) throw gitFailure(mergeBaseRes, "merge-base");
        const mergeBase = mergeBaseRes.stdout.trim();
        diffFlags = [mergeBase, "HEAD"];
        scopeLabel = `${base}...HEAD`;
      } else if (params.staged) {
        diffFlags = ["--cached", reviewBase];
        scopeLabel = headExists ? "staged" : "staged (no commits)";
      } else {
        diffFlags = [reviewBase];
        scopeLabel = headExists ? "working tree" : "working tree (no commits)";
      }
      const numstatArgs = ["diff", ...diffFlags, "--numstat"];
      if (safePaths.length > 0) numstatArgs.push("--", ...safePaths);
      const numstatRes = await runGit(gitCtx, numstatArgs);
      if (!isGitOk(numstatRes)) throw gitFailure(numstatRes, "diff --numstat");
      let files = parseNumstat(numstatRes.stdout);
      const diffArgs = ["diff", ...diffFlags];
      if (safePaths.length > 0) diffArgs.push("--", ...safePaths);
      const diffRes = await runGit(gitCtx, diffArgs, { maxOutputBytes: maxBytes });
      if (!isGitOk(diffRes)) throw gitFailure(diffRes, "diff");
      let diffText = diffRes.stdout;
      let diffTruncated = diffRes.truncated;
      const untracked = !hasBase && !params.staged ? await getUntrackedFiles(gitCtx).catch(() => []) : [];
      if (!hasBase && !params.staged && untracked.length > 0 && !diffTruncated) {
        const remaining = maxBytes - Buffer.byteLength(diffText);
        if (remaining > 0) {
          const added = await collectUntrackedReview(gitCtx, untracked, safePaths, remaining);
          files = [...files, ...added.files];
          if (added.diff) diffText = `${diffText.trimEnd()}\n${added.diff}`;
          diffTruncated = added.truncated;
        } else {
          diffTruncated = true;
        }
      }
      const risks: DiffRisk[] = scanDiffRisks(diffText);
      for (const file of files) {
        if (
          /(^|\/)(\.env(\.|$)|id_rsa|id_ed25519|credentials|secrets?\.(json|ya?ml)|.*\.(pem|key))$/i.test(file.path)
        ) {
          risks.push({
            kind: "sensitive-file",
            message: `Changed file may contain secrets: ${file.path}`,
            diffLine: 0,
          });
        }
        if (file.insertions + file.deletions > 800) {
          risks.push({
            kind: "large-change",
            message: `Large change in ${file.path} (+${file.insertions} -${file.deletions})`,
            diffLine: 0,
          });
        }
      }
      const testFiles = files.filter((f) => isLikelyTestFile(f.path)).map((f) => f.path);
      const lockFiles = files
        .filter((f) => /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|flake\.lock)$/.test(f.path))
        .map((f) => f.path);
      const insertions = files.reduce((sum, f) => sum + f.insertions, 0);
      const deletions = files.reduce((sum, f) => sum + f.deletions, 0);
      const binaryCount = files.filter((f) => f.binary).length;
      const lines: string[] = [];
      lines.push(`== Diff summary (${scopeLabel}) ==`);
      lines.push(
        `${files.length} file(s) changed, +${insertions} -${deletions}${binaryCount ? `, ${binaryCount} binary` : ""}`,
      );
      for (const file of files) {
        lines.push(`  ${file.binary ? "BIN" : `+${file.insertions} -${file.deletions}`} ${file.path}`);
      }
      if (untracked.length > 0 && !hasBase) {
        lines.push(
          `Untracked (${untracked.length}): ${untracked.slice(0, 30).join(", ")}${untracked.length > 30 ? " ..." : ""}`,
        );
      }
      if (testFiles.length > 0) lines.push(`Tests touched: ${testFiles.join(", ")}`);
      else lines.push("Tests touched: none");
      if (lockFiles.length > 0) lines.push(`Lockfiles touched: ${lockFiles.join(", ")}`);
      if (params.action === "review") {
        lines.push(
          risks.length > 0
            ? `Risks (${risks.length}):\n${risks.map((r) => `  - [${r.kind}] ${r.message}`).join("\n")}`
            : "Risks: none detected",
        );
      }
      if (diffText.trim()) {
        lines.push(diffTruncated ? `Diff excerpt (truncated at ${maxBytes} bytes):` : "Diff:");
        lines.push(diffText.trimEnd());
      } else {
        lines.push("(no diff)");
      }
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: {
          action: params.action,
          scope: scopeLabel,
          files,
          totals: { files: files.length, insertions, deletions, binary: binaryCount },
          testFiles,
          lockFiles,
          untracked,
          risks,
          truncated: diffTruncated,
        },
      };
    },
  });

  // Dev smoke-test alias only: the tool is the primary path, so the model
  // never needs to ask the user to run this. It reuses the exact same
  // validation, UI flow and teardown, which makes it useful for checking
  // redraws and abort handling after a /reload.
  pi.registerCommand("ask", {
    description: "Dev smoke test for ask_user_question (non-primary; the tool is the model-initiated path)",
    handler: async (_args, ctx: ExtensionContext) => {
      const input = {
        contextNote: "dev alias smoke test - pick anything",
        questions: [
          {
            id: "pick",
            header: "Smoke",
            question: "Does the selector render and return cleanly?",
            options: [{ label: "Yes" }, { label: "No", description: "not a real answer, just a checklist" }],
          },
        ],
      };
      const parsed = parseAskInput(input);
      if (!parsed.ok) {
        ctx.ui.notify("ask alias: internal payload rejected: " + parsed.error, "error");
        return;
      }
      if (!ctx.hasUI) {
        ctx.ui.notify("ask alias: no interactive UI attached", "warning");
        return;
      }
      const host: AskUiHost = {
        select: (title, options) => ctx.ui.select(title, options),
        input: (title, placeholder) => ctx.ui.input(title, placeholder),
      };
      const result = await runQuestions(parsed.value, host);
      ctx.ui.notify("ask alias: " + formatAskSummary(result, parsed.value).replace(/\n/gu, " | "), "info");
    },
  });

  pi.registerCommand("devtools", {
    description: "Show devtools config: /devtools [status]",
    handler: async (_args, ctx: ExtensionContext) => {
      const agentDir = getAgentDir();
      const loaded = loadDevtoolsConfigResult(agentDir);
      const config = loaded.config;
      let ghProbe: GhProbe | null = null;
      let gitProbe: GitProbe | null = null;
      if (config.enabled) {
        try {
          const workspace = resolve(ctx.cwd);
          const runtime = await createSandboxRuntime(agentDir, workspace);
          const base = { agentDir, workspace, runtime, config };
          const probes = await Promise.all([
            config.gh.enabled ? probeGh(base) : null,
            config.git.enabled ? probeGit(base) : null,
          ]);
          ghProbe = probes[0];
          gitProbe = probes[1];
        } catch {
          // Best-effort probes; config still prints when the sandbox cannot start.
        }
      }
      const lines = [
        `devtools: ${config.enabled ? "enabled" : "disabled"}`,
        `git: ${config.git.enabled ? `enabled, ${gitProbe ? formatGitProbe(gitProbe) : "probe unavailable"}, network=${config.git.network ? "shared" : "isolated"}` : "disabled"}`,
        `gh: ${config.gh.enabled ? `enabled, ${ghProbe ? formatGhProbe(ghProbe) : "probe unavailable"}, network=${config.gh.network ? "shared" : "isolated"}, tokenFromHost=${config.gh.tokenFromHost}, configDir=${config.gh.configDir}` : "disabled"}`,
        `checks: ${config.checks.enabled ? `enabled, auto=${config.checks.auto}, custom=${Object.keys(config.checks.commands).length}` : "disabled"}`,
        `diagnostics: ${config.diagnostics.enabled ? `lsp=${config.diagnostics.includeLsp}, checks=${config.diagnostics.includeChecks}, patterns=${config.diagnostics.patterns.length}` : "disabled"}`,
        `review: ${config.review.enabled ? `enabled, maxDiff=${config.review.maxDiffBytes}` : "disabled"}`,
        `config: ${devtoolsConfigPath(agentDir)}`,
        ...(loaded.error ? [`config error: ${loaded.error}`] : []),
      ];
      ctx.ui.notify(lines.join("\n"), "info");
      return Promise.resolve();
    },
  });
}
