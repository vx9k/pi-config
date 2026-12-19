// index.ts — automatic post-edit verification with a bounded retry loop.
//
// After a write/edit, detect the affected project check, run it sandboxed and
// append only a compact failure snippet to the tool result. A per-task failure
// counter stops self-correction at maxAttempts; a pre-finish hook verifies any
// edits that were skipped by the cooldown.

import { relative, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSandboxRuntime, findExecutable, runSandboxed, type RunResult, type SandboxRuntime } from "../shared/sandbox.ts";
import { createGitRunner } from "../shared/git.ts";
import { repoIdentity, type RepoIdentity } from "../shared/keys.ts";
import { emitPipelineEvent } from "../shared/events.ts";
import { loadVerifyConfig, type VerifyConfig } from "./config.ts";
import { detectChecks, selectChecks, type VerificationCheck } from "./detect.ts";
import { compactCheckOutput } from "./compact.ts";
import { VerificationState } from "./state.ts";

interface CheckOutcome {
  check: VerificationCheck;
  ok: boolean;
  text: string;
  durationMs: number;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
}

interface RunOutcome {
  checks: CheckOutcome[];
  ok: boolean;
  durationMs: number;
}

function relativePath(workspace: string, absolute: string): string | undefined {
  const rel = relative(workspace, absolute).split("\\").join("/");
  return rel.startsWith("../") || rel.startsWith("/") ? undefined : rel;
}

function shellFor(runtime: SandboxRuntime): string {
  const shell =
    findExecutable("bash", runtime.user) ??
    findExecutable("sh", runtime.user) ??
    findExecutable("zsh", runtime.user);
  if (!shell) throw new Error("verify: no POSIX shell found for check execution.");
  return shell;
}

function checkOk(result: RunResult): boolean {
  return result.ok && !result.timedOut && !result.aborted && result.exitCode === 0 && !result.error;
}

export default function (pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  let config: VerifyConfig = loadVerifyConfig(agentDir).config;
  let enabledOverride: boolean | undefined;
  let workspace = process.cwd();
  let state = new VerificationState();
  let lastRunAt = 0;
  let activeRun: Promise<RunOutcome> | undefined;
  let identity: RepoIdentity | undefined;
  let detected: VerificationCheck[] | undefined;
  let warnedUntrusted = false;

  const refreshConfig = (): void => {
    const loaded = loadVerifyConfig(agentDir);
    config = loaded.config;
  };

  const configEnabled = (): boolean => enabledOverride ?? config.enabled;

  const ensureIdentity = async (): Promise<RepoIdentity> => {
    if (identity) return identity;
    try {
      const git = await createGitRunner({ agentDir, workspace });
      const remotes = await git.remotes();
      identity = repoIdentity({
        root: workspace,
        remoteUrl: remotes[0],
        gitSha: await git.head(),
      });
    } catch {
      identity = repoIdentity({ root: workspace });
    }
    return identity;
  };

  const checksFor = async (files: readonly string[]): Promise<VerificationCheck[]> => {
    detected ??= await detectChecks(workspace, {
      enabled: config.autoDetect,
      configured: config.checks.map((check) => ({ ...check, description: "config check" })),
      defaultTimeoutSec: config.timeoutSec,
    });
    return selectChecks(detected, files);
  };

  const runChecks = async (
    ctx: ExtensionContext,
    files: readonly string[],
  ): Promise<RunOutcome> => {
    if (activeRun) return await activeRun;
    const run = (async (): Promise<RunOutcome> => {
      const started = Date.now();
      const checks = await checksFor(files);
      if (checks.length === 0) return { checks: [], ok: true, durationMs: 0 };
      const runtime = await createSandboxRuntime(agentDir, workspace);
      if (runtime.policy.permissions.check(runtime.workspace, "write") !== "allowed") {
        if (!warnedUntrusted && ctx.hasUI) {
          warnedUntrusted = true;
          ctx.ui.notify("verify: workspace is not trusted for writes; skipping checks.", "warning");
        }
        return { checks: [], ok: true, durationMs: 0 };
      }
      const shell = shellFor(runtime);
      const outcomes: CheckOutcome[] = [];
      const scope = await ensureIdentity();
      for (const check of checks) {
        if (ctx.signal?.aborted) break;
        const checkStarted = Date.now();
        const file = files[0];
        const command = file !== undefined ? check.command.replaceAll("{file}", file) : check.command.replaceAll("{file}", ".");
        const result = await runSandboxed({
          agentDir,
          workspace,
          runtime,
          cwd: workspace,
          network: false,
          env: {
            CI: "1",
            NO_COLOR: "1",
            FORCE_COLOR: "0",
            PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
          },
          argv: [shell, "-lc", command],
          timeoutSec: check.timeoutSec,
          maxOutputBytes: 256 * 1024,
          signal: ctx.signal,
          kind: `verify:${check.id}`,
        });
        const ok = checkOk(result);
        const compacted = compactCheckOutput(result.stdout, result.stderr, {
          filePaths: files,
          maxLines: config.maxLines,
          maxBytes: config.maxBytes,
        });
        outcomes.push({
          check,
          ok,
          text: ok ? "" : compacted.text || (result.error ?? "check failed with no output"),
          durationMs: Date.now() - checkStarted,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          aborted: result.aborted,
        });
        emitPipelineEvent({
          type: "verification",
          at: Date.now(),
          repo: { namespace: scope.namespace, worktreeId: scope.worktreeId, gitSha: scope.gitSha },
          checkId: check.id,
          command,
          ok,
          attempt: state.failedAttempts,
          files: [...files],
          summary: (compacted.text || (ok ? "passed" : "failed")).slice(0, 1000),
          durationMs: Date.now() - checkStarted,
        });
      }
      const ok = outcomes.every((outcome) => outcome.ok);
      if (ok) state.recordSuccess();
      else state.recordFailure();
      lastRunAt = Date.now();
      return { checks: outcomes, ok, durationMs: Date.now() - started };
    })();
    activeRun = run;
    try {
      return await run;
    } finally {
      activeRun = undefined;
    }
  };

  const formatOutcome = (outcome: RunOutcome): string => {
    const failed = outcome.checks.filter((check) => !check.ok);
    if (failed.length === 0) {
      return `verify: ${outcome.checks.map((check) => check.check.id).join(", ")} passed in ${String(outcome.durationMs)}ms.`;
    }
    const cap = state.failedAttempts >= config.maxAttempts;
    const lines = [
      `<verification failed attempt="${String(state.failedAttempts)}/${String(config.maxAttempts)}">`,
      ...failed.map(
        (check) =>
          `[${check.check.id}] ${check.check.command} (exit ${check.exitCode ?? "?"}${check.timedOut ? ", timed out" : ""}${check.aborted ? ", aborted" : ""})\n${check.text}`,
      ),
      cap
        ? `Retry cap reached (${String(config.maxAttempts)}). Stop self-correcting and report the failure instead of retrying.`
        : "Fix the failure and continue.",
      "</verification>",
    ];
    return lines.join("\n");
  };

  pi.on("session_start", (_event, ctx) => {
    workspace = resolve(ctx.cwd);
    refreshConfig();
    enabledOverride = undefined;
    state = new VerificationState();
    detected = undefined;
    identity = undefined;
    lastRunAt = 0;
  });

  pi.on("before_agent_start", () => {
    // A new user intent gets a fresh self-correction budget.
    state.reset();
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    if (event.isError || !configEnabled()) return;
    const input = event.input;
    const raw = typeof input["path"] === "string" ? input["path"] : undefined;
    if (!raw) return;
    const absolute = resolve(ctx.cwd, raw.startsWith("@") ? raw.slice(1) : raw);
    const rel = relativePath(resolve(ctx.cwd), absolute);
    if (!rel) return;
    state.markDirty([rel]);
    if (!state.canRun(config.maxAttempts)) {
      state.clearDirty();
      return {
        content: [
          ...event.content,
          {
            type: "text" as const,
            text: `<verification cap>${String(config.maxAttempts)} failed verification attempt(s) reached; not running more checks.</verification>`,
          },
        ],
      };
    }
    if (!optionsCooldownOk(lastRunAt, config.cooldownMs)) return;
    const outcome = await runChecks(ctx, [rel]);
    if (outcome.checks.length === 0) {
      state.clearDirty();
      return;
    }
    state.clearDirty();
    if (outcome.ok) {
      if (!config.appendSuccess) return;
      return { content: [...event.content, { type: "text" as const, text: formatOutcome(outcome) }] };
    }
    return { content: [...event.content, { type: "text" as const, text: formatOutcome(outcome) }] };
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (!configEnabled() || !state.hasDirty || !state.canRun(config.maxAttempts)) return;
    if (event.outcome === "aborted") return;
    const files = state.dirty;
    const outcome = await runChecks(ctx, files);
    if (outcome.checks.length === 0) {
      state.clearDirty();
      return;
    }
    state.clearDirty();
    if (outcome.ok) return;
    const text = formatOutcome(outcome);
    return {
      continue: state.canRun(config.maxAttempts),
      entries: [
        {
          type: "custom_message" as const,
          customType: "verify-feedback",
          content: text,
          display: true,
        },
      ],
    };
  });

  pi.registerCommand("verify", {
    description: "Verification loop: /verify [status|on|off|run]",
    handler: async (args, ctx) => {
      const sub = (args.trim().split(/\s+/)[0] ?? "status").toLowerCase();
      if (sub === "on" || sub === "off") {
        enabledOverride = sub === "on";
        ctx.ui.notify(`verify: ${sub}.`, "info");
        return;
      }
      if (sub === "run") {
        const outcome = await runChecks(ctx, []);
        ctx.ui.notify(formatOutcome(outcome), outcome.ok ? "info" : "error");
        return;
      }
      const checks = await checksFor([]).catch(() => [] as VerificationCheck[]);
      ctx.ui.notify(
        [
          `verify: ${configEnabled() ? "enabled" : "disabled"} · attempts ${String(state.failedAttempts)}/${String(config.maxAttempts)} · cooldown ${String(config.cooldownMs)}ms`,
          `auto-detect: ${config.autoDetect ? "on" : "off"} · checks: ${checks.map((check) => check.id).join(", ") || "none"}`,
          `dirty: ${state.dirty.join(", ") || "none"}`,
          `workspace: ${workspace}`,
        ].join("\n"),
        "info",
      );
    },
  });
}

function optionsCooldownOk(lastRunAt: number, cooldownMs: number): boolean {
  return cooldownMs <= 0 || Date.now() - lastRunAt >= cooldownMs;
}
