// index.ts — devtools extension: sandbox-aware git, checks, diagnostics, review/diff.
import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { relative, resolve, sep } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createSandboxRuntime, type SandboxRuntime } from "../shared/sandbox.ts";
import { loadDevtoolsConfig, devtoolsConfigPath } from "./config.ts";
import {
  discoverChecks,
  executeCheck,
  formatCheckList,
  formatCheckResults,
  type CheckRunResult,
} from "./checks.ts";
import {
  formatGitBranches,
  formatGitStatus,
  getGitBranches,
  getGitStatus,
  gitFailure,
  isGitOk,
  runGit,
  validateGitPaths,
  validateRef,
  type GitContext,
} from "./git.ts";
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
  content?: Array<{ type?: string; text?: string }>;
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

function nestedText(result: NestedToolResult | undefined): string {
  if (!result?.content) return "";
  return result.content
    .filter((b) => b && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("\n");
}

function severityFromLspNumber(severity: unknown): "error" | "warning" | "info" | "hint" {
  if (severity === 2) return "warning";
  if (severity === 3) return "info";
  if (severity === 4) return "hint";
  return "error";
}

function convertLspDiagnostics(
  raw: unknown,
  workspace: string,
): ProjectDiagnostic[] {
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
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.column - b.column ||
      a.severity.localeCompare(b.severity),
  );
  return out;
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "git",
    label: "Git",
    description:
      "Sandbox-aware structured git operations: status, diff, log, show, branches, add, unstage, commit. Runs git inside the bubblewrap sandbox.",
    promptSnippet: "Inspect or update git state with structured output",
    promptGuidelines: [
      "Use git status/diff/log/show/branches instead of raw bash git for common inspection; use git add/commit only when asked to commit.",
      "The git tool is sandboxed: network and SSH signing are disabled by default; configure git.network/extra mounts in agent/devtools.json if needed.",
    ],
    parameters: Type.Object({
      action: StringEnum(["status", "diff", "log", "show", "branches", "add", "unstage", "commit"] as const),
      paths: Type.Optional(Type.Array(Type.String({ description: "Workspace-relative paths" }))),
      path: Type.Optional(Type.String({ description: "Single path filter / target" })),
      staged: Type.Optional(Type.Boolean({ description: "Diff staged changes" })),
      stat: Type.Optional(Type.Boolean({ description: "Show diffstat" })),
      limit: Type.Optional(Type.Number({ description: "Log limit (1-100)" })),
      ref: Type.Optional(Type.String({ description: "Ref for show (default HEAD)" })),
      message: Type.Optional(Type.String({ description: "Commit message" })),
      all: Type.Optional(Type.Boolean({ description: "Commit -a (all tracked modified files)" })),
      amend: Type.Optional(Type.Boolean({ description: "Amend last commit" })),
      sign: Type.Optional(Type.Boolean({ description: "Override signing for commit (false disables signing)" })),
      skipHooks: Type.Optional(Type.Boolean({ description: "Commit --no-verify (skip hooks)" })),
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
      const action = params.action;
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
          content: [{ type: "text" as const, text: `${action === "add" ? "Staged" : "Unstaged"}: ${safePaths.join(", ")}` }],
          details: { action, paths: safePaths },
        };
      }
      if (action === "commit") {
        const message = params.message?.trim();
        if (!message) throw new Error("git commit requires a non-empty message.");
        const prefix = params.sign === false ? ["-c", "commit.gpgsign=false"] : [];
        const args = ["commit", "-m", message];
        if (params.all) args.push("-a");
        if (params.amend) args.push("--amend");
        if (params.skipHooks) args.push("--no-verify");
        const result = await runGit(gitCtx, args, { timeoutSec: params.timeoutSec, argsPrefix: prefix });
        if (!isGitOk(result)) throw gitFailure(result, "commit");
        return {
          content: [{ type: "text" as const, text: result.combined.trim() || "Committed." }],
          details: { action, exitCode: result.exitCode, signed: params.sign !== false },
        };
      }
      throw new Error(`Unsupported git action: ${action}`);
    },
  });

  pi.registerTool({
    name: "checks",
    label: "Checks",
    description:
      "Discover and run sandboxed project checks (tests, typecheck, lint, build). Supports auto-detection plus custom commands from agent/devtools.json.",
    promptSnippet: "List or run project checks (tests/typecheck/lint/build) in the sandbox",
    promptGuidelines: [
      "Use checks list to see available project checks and checks run to execute selected checks in the sandbox instead of ad-hoc shell commands.",
    ],
    parameters: Type.Object({
      action: StringEnum(["list", "run"] as const),
      name: Type.Optional(Type.String({ description: "Run a single check id" })),
      names: Type.Optional(Type.Array(Type.String({ description: "Run selected check ids" }))),
      timeoutSec: Type.Optional(Type.Number({ description: "Timeout override per check" })),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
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
          throw new Error(`Unknown check id(s): ${missing.join(", ")}. Available: ${checks.map((c) => c.id).join(", ")}`);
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
      const results: CheckRunResult[] = [];
      for (const check of selected) {
        if (signal?.aborted) break;
        results.push(
          await executeCheck({
            agentDir,
            workspace,
            runtime,
            config,
            check,
            timeoutOverrideSec: params.timeoutSec,
            signal,
          }),
        );
      }
      return {
        content: [{ type: "text" as const, text: formatCheckResults(results) }],
        details: {
          action: "run",
          results: results.map((r) => ({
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
      "Aggregate project diagnostics from active LSP servers and configured checks (typecheck/lint/check), grouped by file/line/severity.",
    promptSnippet: "Aggregate LSP + check diagnostics across the project",
    promptGuidelines: [
      "Use diagnostics after larger edits to aggregate LSP and typecheck/lint failures before reporting completion.",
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
      const checkSummaries: Array<Record<string, unknown>> = [];
      const lspInfo: Record<string, unknown> = {};

      if (config.diagnostics.includeLsp && params.useLsp !== false) {
        const availableTools = (ctx as unknown as { tools?: Array<string | { name?: string }> }).tools ?? [];
        const hasLsp = availableTools.some((t) =>
          typeof t === "string" ? t === "lsp" : t?.name === "lsp",
        );
        if (hasLsp || availableTools.length === 0) {
          onUpdate?.({
            content: [{ type: "text" as const, text: "Collecting LSP diagnostics..." }],
            details: { phase: "lsp" },
          });
          try {
            const nested = (await ctx.executeTool(
              "lsp",
              { action: "diagnostics", ...(lspPath ? { path: lspPath } : {}) },
              { signal },
            )) as NestedToolResult;
            if (!nested.isError) {
              sources.push("lsp");
              lspInfo.ok = true;
              lspInfo.server = nested.details?.server;
              lspInfo.path = nested.details?.path;
              const fromDetails = convertLspDiagnostics(nested.details?.diagnostics, workspace);
              if (fromDetails.length > 0) diagnostics.push(...fromDetails);
              else {
                const text = nestedText(nested);
                diagnostics.push(...parseDiagnostics(text, "lsp", workspace));
              }
            } else {
              lspInfo.ok = false;
              lspInfo.error = nestedText(nested).slice(0, 500);
            }
          } catch (err) {
            lspInfo.ok = false;
            lspInfo.error = err instanceof Error ? err.message : String(err);
          }
        } else {
          lspInfo.ok = false;
          lspInfo.error = "lsp tool unavailable";
        }
      }

      if (config.diagnostics.includeChecks && params.runChecks !== false) {
        const allChecks = await discoverChecks(workspace, config);
        let selected = allChecks.filter((c) => c.enabled && c.diagnostic);
        if (params.checks && params.checks.length > 0) {
          selected = allChecks.filter((c) => params.checks!.includes(c.id));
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
          diagnostics.push(...parseDiagnostics(result.combined, `check:${check.id}`, workspace));
        }
      }

      const filtered = dedupeDiagnostics(filterDiagnosticsByPath(diagnostics, filterRel, filterIsFile));
      const limited = filtered.slice(0, config.diagnostics.maxItems);
      const checkSummaryText =
        checkSummaries.length > 0
          ? `Checks: ${checkSummaries
              .map((c) => `${c.id}=${c.ok ? "ok" : `fail(${c.exitCode ?? "?"})`}`)
              .join(", ")}`
          : "Checks: none run";
      const lspError = typeof lspInfo.error === "string" && !lspInfo.ok ? `\nLSP: ${lspInfo.error}` : "";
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

  pi.registerTool({
    name: "review",
    label: "Review",
    description:
      "Code review/diff helper: summarize changed files, totals, tests touched, untracked files, secret/sensitive-file risks, and diff patch.",
    promptSnippet: "Review current or branch diff with risk and test-file summary",
    promptGuidelines: [
      "Use review before committing or when asked to review changes; it provides structured diff stats and risk warnings without leaving the sandbox.",
    ],
    parameters: Type.Object({
      action: StringEnum(["diff", "review"] as const),
      base: Type.Optional(Type.String({ description: "Base ref for branch review (merge-base .. HEAD)" })),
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
      const maxBytes = Math.min(
        512 * 1024,
        Math.max(1024, params.maxBytes ?? config.review.maxDiffBytes),
      );
      const safePaths = params.path
        ? await validateGitPaths([params.path], { workspace, runtime })
        : [];
      let diffFlags: string[];
      let scopeLabel: string;
      if (params.base) {
        const base = validateRef(params.base);
        const mergeBaseRes = await runGit(gitCtx, ["merge-base", base, "HEAD"]);
        if (!isGitOk(mergeBaseRes)) throw gitFailure(mergeBaseRes, "merge-base");
        const mergeBase = mergeBaseRes.stdout.trim();
        diffFlags = [mergeBase, "HEAD"];
        scopeLabel = `${base}...HEAD`;
      } else if (params.staged) {
        diffFlags = ["--cached", "HEAD"];
        scopeLabel = "staged";
      } else {
        diffFlags = ["HEAD"];
        scopeLabel = "working tree";
      }
      const numstatArgs = ["diff", ...diffFlags, "--numstat"];
      if (safePaths.length > 0) numstatArgs.push("--", ...safePaths);
      const numstatRes = await runGit(gitCtx, numstatArgs);
      if (!isGitOk(numstatRes)) throw gitFailure(numstatRes, "diff --numstat");
      const files = parseNumstat(numstatRes.stdout);
      const diffArgs = ["diff", ...diffFlags];
      if (safePaths.length > 0) diffArgs.push("--", ...safePaths);
      const diffRes = await runGit(gitCtx, diffArgs, { maxOutputBytes: maxBytes });
      if (!isGitOk(diffRes)) throw gitFailure(diffRes, "diff");
      const diffText = diffRes.stdout;
      const statusRes = await getGitStatus(gitCtx).catch(() => undefined);
      const untracked = statusRes?.status.untracked ?? [];
      const risks: DiffRisk[] = scanDiffRisks(diffText);
      for (const file of files) {
        if (/(^|\/)(\.env(\.|$)|id_rsa|id_ed25519|credentials|secrets?\.(json|ya?ml)|.*\.(pem|key))$/i.test(file.path)) {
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
        lines.push(
          `  ${file.binary ? "BIN" : `+${file.insertions} -${file.deletions}`} ${file.path}`,
        );
      }
      if (untracked.length > 0 && !params.base) {
        lines.push(`Untracked (${untracked.length}): ${untracked.slice(0, 30).join(", ")}${untracked.length > 30 ? " ..." : ""}`);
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
        lines.push(diffRes.truncated ? `Diff excerpt (truncated at ${maxBytes} bytes):` : "Diff:");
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
          truncated: diffRes.truncated,
        },
      };
    },
  });

  pi.registerCommand("devtools", {
    description: "Show devtools config: /devtools [status]",
    handler: async (_args, ctx: ExtensionContext) => {
      const config = loadDevtoolsConfig(getAgentDir());
      const lines = [
        `devtools: ${config.enabled ? "enabled" : "disabled"}`,
        `git: ${config.git.enabled ? `enabled, network=${config.git.network ? "shared" : "isolated"}` : "disabled"}`,
        `checks: ${config.checks.enabled ? `enabled, auto=${config.checks.auto}, custom=${Object.keys(config.checks.commands).length}` : "disabled"}`,
        `diagnostics: ${config.diagnostics.enabled ? `lsp=${config.diagnostics.includeLsp}, checks=${config.diagnostics.includeChecks}` : "disabled"}`,
        `review: ${config.review.enabled ? `enabled, maxDiff=${config.review.maxDiffBytes}` : "disabled"}`,
        `config: ${devtoolsConfigPath(getAgentDir())}`,
      ];
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
