// index.ts — harness-enforced 4:1 TDD workflow + anti-cheat gates.
//
// Red: four isolated test-author sub-agents (contract, edge, failure, property).
// Lock: SHA-256 test lock; tool_call rejects test mutations during Green.
// Green: implementation edits run targeted tests, anti-cheat diff scanning and
// the retry cap. Finish: hash integrity + strict typecheck/lint/format/tests.

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createSandboxRuntime, findExecutable, runSandboxed } from "../shared/sandbox.ts";
import { createGitRunner } from "../shared/git.ts";
import { runSubagent, type SubagentProcessResult } from "../subagent/runner.ts";
import {
  TDD_DIMENSIONS,
  abort as abortState,
  beginGreen,
  beginRefactor,
  createTddState,
  finish as finishState,
  formatTddStatus,
  recordAttempt,
  recordViolation,
  setRedFile,
  slugifySpec,
  startRed,
  type TddState,
} from "./state.ts";
import {
  bashTouchesLocked,
  isLockedPath,
  lockTests,
  normalizeWorkspacePath,
  verifyTestLock,
  type LockChange,
  type TestLock,
} from "./lock.ts";
import { formatViolation, isConfigPath, isTestPath, scanCommand, scanDiff, type Violation } from "./scan.ts";
import {
  classifyTestOutcome,
  compactCheckOutput,
  detectCommands,
  targetedTestCommand,
  validRedFile,
  type CommandSet,
} from "./verify.ts";
import { loadTddConfig, type TddConfig } from "./config.ts";
import { setTddStatus } from "../shared/tdd-status.ts";

interface ShellOutcome {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

function renderViolations(violations: readonly Violation[]): string {
  return violations.slice(0, 12).map(formatViolation).join("\n");
}

function inputString(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" ? value : undefined;
}

export default function (pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  let config: TddConfig = loadTddConfig(agentDir);
  let workspace = process.cwd();
  let state: TddState = createTddState(config.maxAttempts);
  let allowConfigUntil = 0;
  let redRunning = false;

  const refreshConfig = (): void => {
    config = loadTddConfig(agentDir);
    state = { ...state, maxAttempts: config.maxAttempts };
  };

  const active = (): boolean => config.enabled && state.phase !== "idle" && state.phase !== "done";

  const publishTddStatus = (): void => {
    setTddStatus({
      phase: state.phase,
      locked: state.lock?.paths.length ?? 0,
      attempts: state.attempts,
      maxAttempts: state.maxAttempts,
      violations: state.violations,
      active: active(),
    });
  };

  const readRelative = async (rel: string): Promise<string> => {
    try {
      return await readFile(resolve(workspace, rel), "utf8");
    } catch {
      return "";
    }
  };

  const relPath = (raw: string): string | undefined => normalizeWorkspacePath(workspace, raw);

  const shell = async (command: string, timeoutSec: number): Promise<ShellOutcome> => {
    const runtime = await createSandboxRuntime(agentDir, workspace);
    if (runtime.policy.permissions.check(runtime.workspace, "write") !== "allowed") {
      throw new Error("tdd: workspace is not trusted for writes; cannot run verification.");
    }
    const path = findExecutable("bash", runtime.user) ?? findExecutable("sh", runtime.user);
    if (!path) throw new Error("tdd: no POSIX shell found.");
    const result = await runSandboxed({
      agentDir,
      workspace: runtime.workspace,
      cwd: runtime.workspace,
      runtime,
      shellCommand: command,
      timeoutSec,
      network: false,
      kind: "test",
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      aborted: result.aborted,
    };
  };

  const commands = async (): Promise<CommandSet> =>
    await detectCommands(workspace, {
      ...(config.testCommand !== undefined ? { test: config.testCommand } : {}),
      ...(config.typecheckCommand !== undefined ? { typecheck: config.typecheckCommand } : {}),
      ...(config.lintCommand !== undefined ? { lint: config.lintCommand } : {}),
      ...(config.formatCommand !== undefined ? { format: config.formatCommand } : {}),
    });

  const runOne = async (command: string | undefined, label: string): Promise<{ ok: boolean; text: string }> => {
    if (command === undefined) return { ok: true, text: `${label}: skipped (not detected)` };
    const outcome = await shell(command, 600);
    const text = compactCheckOutput(
      `${label}: ${command}\n${outcome.stdout}\n${outcome.stderr}`,
      config.maxOutputLines,
      config.maxOutputBytes,
    );
    return {
      ok: outcome.exitCode === 0 && !outcome.timedOut && !outcome.aborted,
      text: outcome.timedOut ? `${text}\n(timed out)` : text,
    };
  };

  const verifyLock = async (): Promise<LockChange[]> => {
    if (!state.lock) return [];
    const current = new Map<string, string>();
    for (const path of state.lock.paths) current.set(path, await readRelative(path));
    return verifyTestLock(state.lock, current);
  };

  const lockFromFiles = async (paths: readonly string[]): Promise<TestLock> => {
    const files = new Map<string, string>();
    for (const path of paths) files.set(path, await readRelative(path));
    return lockTests(files);
  };

  const formatChanges = (changes: readonly LockChange[]): string =>
    changes.map((change) => `${change.path}: ${change.kind}`).join("\n");

  const gitAntiCheatScan = async (): Promise<Violation[]> => {
    try {
      const git = await createGitRunner({ agentDir, workspace });
      const changed = await git.changedFiles();
      const violations: Violation[] = [];
      for (const path of changed.slice(0, 200)) {
        const rel = relPath(path) ?? path;
        const before = await git.run(["show", `HEAD:${rel}`]).then((result) => (result.ok ? result.stdout : ""));
        const after = await readRelative(rel);
        violations.push(...scanDiff({ path: rel, before, after, testFile: isTestPath(rel) }));
      }
      return violations;
    } catch {
      return [];
    }
  };

  // --- Red phase ---------------------------------------------------------

  const redPrompt = (dimensionTitle: string, target: string, spec: string): string =>
    [
      "You are a test author in the RED phase of a strict 4:1 TDD workflow.",
      "Write ONLY the test file named below. Do not modify implementation, config, or other tests.",
      "You may read the spec, public interfaces/types, and existing test conventions. Do NOT read implementation files or try to infer internals.",
      "Use the repository's existing test framework and assertion style.",
      "Include at least one assertion that fails against the current (unimplemented) behavior. The failure must be an assertion failure, not a syntax/import error.",
      "Do not use test.skip/.only, @ts-ignore, any, or non-null assertions.",
      "",
      `Dimension: ${dimensionTitle}`,
      `Target file: ${target}`,
      "",
      "Spec/task:",
      spec,
    ].join("\n");

  const runRedDimensions = async (spec: string, slug: string, ctx: ExtensionCommandContext): Promise<void> => {
    if (redRunning) throw new Error("tdd: red phase is already running.");
    redRunning = true;
    try {
      const base = `test/tdd/${slug}`;
      state = startRed(state, spec, Date.now());
      publishTddStatus();
      const results = await Promise.all(
        TDD_DIMENSIONS.map(async (dimension) => {
          const target = `${base}-${dimension.id}.test.ts`;
          const result: SubagentProcessResult = await runSubagent({
            prompt: redPrompt(dimension.title, target, spec),
            tools: ["read", "grep", "find", "ls", "write", "edit"],
            cwd: workspace,
            ...(config.redModel !== undefined ? { model: config.redModel } : {}),
            ...(config.redThinking !== undefined ? { thinking: config.redThinking } : {}),
            timeoutMs: config.redTimeoutSec * 1000,
            maxTurns: config.redMaxTurns,
            maxOutputBytes: 120_000,
            ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
          });
          return { dimension, target, result };
        }),
      );

      const failures: string[] = [];
      for (const entry of results) {
        if (entry.result.exitCode !== 0 || entry.result.text.trim() === "") {
          failures.push(
            `${entry.dimension.id}: test author failed (${entry.result.exitCode ?? "no exit"}): ${entry.result.text.slice(0, 500)}`,
          );
          continue;
        }
        const content = await readRelative(entry.target);
        if (content === "") {
          failures.push(`${entry.dimension.id}: no file written at ${entry.target}`);
          continue;
        }
        const valid = validRedFile(content);
        if (!valid.ok) {
          failures.push(`${entry.dimension.id}: ${entry.target}: ${valid.reason}`);
          continue;
        }
        state = setRedFile(state, entry.dimension.id, entry.target);
      }
      if (failures.length > 0) {
        state = { ...state, phase: "failed", lastFailure: failures.join("\n").slice(0, 1600) };
        publishTddStatus();
        if (ctx.hasUI) ctx.ui.notify(`tdd red failed:\n${failures.join("\n")}`, "error");
        return undefined;
      }

      const detected = await commands();
      const testCommand = detected.test;
      if (!testCommand) {
        state = { ...state, phase: "failed", lastFailure: "no test command detected" };
        publishTddStatus();
        if (ctx.hasUI)
          ctx.ui.notify("tdd: no test command detected (configure testCommand in agent/tdd.json).", "error");
        return undefined;
      }

      const paths = TDD_DIMENSIONS.map((dimension) => state.redFiles?.[dimension.id]).filter(
        (path): path is string => path !== undefined,
      );
      for (const path of paths) {
        const outcome = await shell(targetedTestCommand(testCommand, [path]) ?? testCommand, config.redTimeoutSec);
        const classified = classifyTestOutcome(outcome);
        if (!classified.failed) {
          state = {
            ...state,
            phase: "failed",
            lastFailure: `${path}: ${classified.reason}\n${classified.summary}`.slice(0, 1600),
          };
          publishTddStatus();
          if (ctx.hasUI) {
            ctx.ui.notify(`tdd red rejected ${path}: ${classified.reason}\n${classified.summary}`, "error");
          }
          return undefined;
        }
      }

      const lock = await lockFromFiles(paths);
      state = beginGreen(state, lock);
      publishTddStatus();
      if (ctx.hasUI) {
        ctx.ui.notify(
          `tdd: red verified (4 failing suites), ${String(lock.paths.length)} test file(s) locked SHA-256. Green phase active.`,
          "info",
        );
      }
    } finally {
      redRunning = false;
    }
  };

  // --- hooks -------------------------------------------------------------

  pi.on("session_start", (_event, ctx) => {
    workspace = resolve(ctx.cwd);
    refreshConfig();
    state = createTddState(config.maxAttempts);
    allowConfigUntil = 0;
    publishTddStatus();
  });

  pi.on("tool_call", async (event, _ctx) => {
    if (!config.enabled) return undefined;
    const input = event.input as Record<string, unknown>;
    const tool = event.toolName;

    if (tool === "bash" || tool === "powershell") {
      const command = inputString(input, "command") ?? "";
      if (state.lock && bashTouchesLocked(command, state.lock)) {
        state = recordViolation(state);
        publishTddStatus();
        return {
          block: true,
          reason: `tdd: locked test files are read-only during implementation.\n${command.slice(0, 300)}`,
        };
      }
      if (active() && state.phase === "failed") {
        return {
          block: true,
          reason: "tdd: retry cap reached; /tdd finish (repair) or /tdd abort before more mutations.",
        };
      }
      const violations = scanCommand(command);
      if (violations.length > 0) {
        state = recordViolation(state);
        publishTddStatus();
        return { block: true, reason: renderViolations(violations) };
      }
      return undefined;
    }

    if (tool !== "write" && tool !== "edit" && tool !== "strict_edit") return undefined;
    const rawPath = inputString(input, "path");
    if (!rawPath) return undefined;
    const rel = relPath(rawPath);
    if (!rel) return undefined;

    if (active() && state.phase === "failed") {
      return { block: true, reason: "tdd: retry cap reached; /tdd finish (repair) or /tdd abort before more edits." };
    }
    if (state.lock && isLockedPath(state.lock, rel) && state.phase !== "red") {
      state = recordViolation(state);
      publishTddStatus();
      return {
        block: true,
        reason: `tdd: ${rel} is locked (SHA-256) after the red phase; test edits are prohibited during ${state.phase}.`,
      };
    }
    if (active() && state.lock && isTestPath(rel) && state.phase !== "red" && !isLockedPath(state.lock, rel)) {
      state = recordViolation(state);
      publishTddStatus();
      return { block: true, reason: `tdd: test files are read-only during ${state.phase}: ${rel}` };
    }

    const before = await readRelative(rel);
    const content = inputString(input, "content");
    const oldText = inputString(input, "oldText");
    const newText = inputString(input, "newText");
    const hunks = Array.isArray(input["edits"]) ? input["edits"] : [];
    let after: string;
    if (content !== undefined) after = content;
    else if (hunks.length > 0) {
      after = before;
      for (const raw of hunks) {
        if (raw === null || typeof raw !== "object") continue;
        const hunk = raw as Record<string, unknown>;
        const oldValue = inputString(hunk, "oldText");
        const newValue = inputString(hunk, "newText");
        if (oldValue === undefined || newValue === undefined) continue;
        after = after.includes(oldValue) ? after.replace(oldValue, newValue) : `${after}\n${newValue}`;
      }
    } else if (oldText !== undefined && newText !== undefined) {
      after = before.includes(oldText) ? before.replace(oldText, newText) : `${before}\n${newText}`;
    } else return undefined;

    const override = isConfigPath(rel) && Date.now() <= allowConfigUntil;
    if (override) allowConfigUntil = 0;
    const violations = scanDiff({
      path: rel,
      before,
      after,
      testFile: isTestPath(rel),
      allowConfigEdit: override,
    });
    if (violations.length > 0) {
      state = recordViolation(state);
      publishTddStatus();
      return {
        block: true,
        reason: `${renderViolations(violations)}\nHuman-only override for config files: /tdd allow-config-edit`,
      };
    }
    return undefined;
  });

  pi.on("tool_result", async (event, ctx) => {
    if (!active() || (state.phase !== "green" && state.phase !== "refactor")) return undefined;
    if (event.toolName !== "write" && event.toolName !== "edit" && event.toolName !== "strict_edit") return undefined;
    if (event.isError) return undefined;
    if (!state.lock) return undefined;
    const changes = await verifyLock();
    if (changes.length > 0) {
      state = {
        ...recordViolation(state),
        lastFailure: `test lock changed: ${formatChanges(changes)}`,
        phase: "failed",
      };
      return {
        content: [
          ...event.content,
          { type: "text" as const, text: `<tdd-lock-violation>${formatChanges(changes)}</tdd-lock-violation>` },
        ],
      };
    }
    const detected = await commands();
    const command = targetedTestCommand(detected.test, state.lock.paths);
    if (!command) return undefined;
    const outcome = await shell(command, 600);
    const classified = classifyTestOutcome(outcome);
    if (classified.failed || classified.uncompilable) {
      const attempt = recordAttempt(state, false, classified.summary);
      state = attempt.state;
      publishTddStatus();
      const text =
        `<tdd-verification attempt="${String(state.attempts)}/${String(state.maxAttempts)}">` +
        `${classified.reason}\n${classified.summary}` +
        (attempt.halted ? "\nRetry cap reached; implementation edits are now blocked." : "") +
        `</tdd-verification>`;
      if (attempt.halted && ctx.hasUI) ctx.ui.notify("tdd: retry cap reached; halted.", "error");
      return { content: [...event.content, { type: "text" as const, text }] };
    }
    state = recordAttempt(state, true).state;
    publishTddStatus();
    return undefined;
  });

  pi.on("agent_before_settle", async (event, _ctx) => {
    if (!active() || !state.lock) return undefined;
    const changes = await verifyLock();
    if (changes.length > 0) {
      state = recordViolation(state);
      publishTddStatus();
      return {
        continue: false,
        entries: [
          {
            type: "custom_message" as const,
            customType: "tdd-lock-violation",
            content: `tdd: test lock integrity failed:\n${formatChanges(changes)}`,
            display: true,
          },
        ],
      };
    }
    if (event.outcome === "aborted") return undefined;
    const violations = await gitAntiCheatScan();
    if (violations.length > 0) {
      state = recordViolation(state);
      publishTddStatus();
      return {
        continue: false,
        entries: [
          {
            type: "custom_message" as const,
            customType: "tdd-anti-cheat",
            content: renderViolations(violations),
            display: true,
          },
        ],
      };
    }
    return undefined;
  });

  // --- commands ----------------------------------------------------------

  const statusText = async (): Promise<string> => {
    const lines = [formatTddStatus(state), "Commands:"];
    try {
      const detected = await commands();
      lines.push(
        `  test: ${detected.test ?? "not detected"}`,
        `  typecheck: ${detected.typecheck ?? "not detected"}`,
        `  lint: ${detected.lint ?? "not detected"}`,
        `  format: ${detected.format ?? "not detected"}`,
      );
    } catch {
      lines.push("  command detection failed");
    }
    if (state.lastFailure) lines.push(`Last failure:\n${state.lastFailure}`);
    return lines.join("\n");
  };

  pi.registerCommand("tdd", {
    description: "Strict 4:1 TDD: /tdd [start <spec>|status|abort|finish|allow-config-edit]",
    handler: async (args, ctx) => {
      refreshConfig();
      const raw = args.trim();
      const [sub = "status"] = raw.split(/\s+/);
      if (sub === "start") {
        const spec = raw.slice("start".length).trim();
        await runRedDimensions(spec, slugifySpec(spec), ctx);
        return undefined;
      }
      if (sub === "status") {
        publishTddStatus();
        ctx.ui.notify(await statusText(), "info");
        return undefined;
      }
      if (sub === "abort") {
        state = abortState(state);
        allowConfigUntil = 0;
        publishTddStatus();
        ctx.ui.notify("tdd: aborted; test locks released (files remain on disk).", "warning");
        return undefined;
      }
      if (sub === "allow-config-edit") {
        allowConfigUntil = Date.now() + config.overrideSeconds * 1000;
        ctx.ui.notify(
          `tdd: one config/CI edit is allowed within ${String(config.overrideSeconds)}s; agents cannot invoke this command.`,
          "warning",
        );
        return undefined;
      }
      if (sub === "finish" || sub === "refactor") {
        if (!state.lock) {
          ctx.ui.notify("tdd: no locked red suite; start with /tdd start <spec>.", "error");
          return undefined;
        }
        const changes = await verifyLock();
        if (changes.length > 0) {
          state = { ...state, phase: "failed", lastFailure: formatChanges(changes) };
          ctx.ui.notify(`tdd: test lock changed:\n${formatChanges(changes)}`, "error");
          return undefined;
        }
        state = beginRefactor(state);
        const locked = state.lock;
        if (!locked) return undefined;
        const detected = await commands();
        if (!detected.test) {
          state = { ...state, phase: "failed", lastFailure: "no test command detected for final gate" };
          ctx.ui.notify("tdd: no test command detected; cannot finish.", "error");
          return undefined;
        }
        const pipeline: { label: string; command: string | undefined }[] = [
          { label: "typecheck", command: detected.typecheck },
          { label: "lint", command: detected.lint },
          { label: "format", command: detected.format },
          { label: "tests", command: targetedTestCommand(detected.test, locked.paths) },
        ];
        const results: string[] = [];
        let ok = true;
        for (const step of pipeline) {
          const result = await runOne(step.command, step.label);
          results.push(result.text);
          ok &&= result.ok;
          if (!result.ok) break;
        }
        const violations = await gitAntiCheatScan();
        if (violations.length > 0) {
          ok = false;
          results.push(renderViolations(violations));
        }
        if (!ok) {
          state = { ...state, lastFailure: results.join("\n").slice(0, 1600) };
          ctx.ui.notify(`tdd finish failed:\n${results.join("\n")}`, "error");
          return undefined;
        }
        state = finishState(state);
        publishTddStatus();
        ctx.ui.notify(`tdd: finished — locked tests intact, strict pipeline green.\n${results.join("\n")}`, "info");
        return undefined;
      }
      if (sub === "allow") {
        ctx.ui.notify("Use /tdd allow-config-edit (human only).", "warning");
        return undefined;
      }
      ctx.ui.notify("Usage: /tdd [start <spec>|status|abort|finish|allow-config-edit]", "warning");
    },
  });
}
