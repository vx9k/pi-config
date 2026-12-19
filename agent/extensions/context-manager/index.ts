// index.ts — context-manager extension for pi.
//
// Features:
//   1. Persistent memory notes (project + global) injected as a system-prompt
//      section and editable through the `memory` tool or /memory command.
//   2. Model-aware auto-compaction: one `autoCompact` mode; epoch observation
//      masking first, structured summarization only when masking is insufficient.
//   3. /stats (alias /context): usage, computed thresholds, escalation stats,
//      token/cost/cache accounting, memory and config.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  withFileMutationQueue,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { configPath, loadConfigResult, parseConfig, type ContextManagerConfig } from "./config.ts";
import {
  addNote,
  formatMemoryForPrompt,
  formatNotesList,
  memoryFiles,
  readMemorySnapshot,
  removeNote,
  replaceNote,
  type MemoryScope,
} from "./memory.ts";
import { planPruning, PRUNED_MARKER, type ProjectedEntryLike } from "./prune.ts";
import { planObservationMasking } from "./mask.ts";
import {
  COMPACTION_INSTRUCTIONS,
  calculateCompactionPlan,
  evaluatePressure,
  formatCompactionPlan,
  planEscalation,
  type CompactionPlan,
} from "./compaction.ts";
import { setCompactionStatus } from "../shared/compaction-status.ts";
import { createCheckpoint } from "../checkpoint/git.ts";
import { MemoryStore, memoryStorePath } from "./epistemic/store.ts";
import type { MemoryKind, MemoryQueryResult } from "./epistemic/types.ts";
import { createGitRunner } from "../shared/git.ts";
import { repoIdentity, type RepoIdentity } from "../shared/keys.ts";
import { onPipelineEvent } from "../shared/events.ts";
import { getCurrentCheckpoint } from "../shared/checkpoints.ts";
import { isInsidePath } from "../shared/platform.ts";
import { hostPlatform } from "../shared/runtime.ts";
import { cacheSummary, collectUsage, formatUsageLines } from "./session-usage.ts";

function scopedMemoryFile(cwd: string, scope: MemoryScope): string {
  const files = memoryFiles(getAgentDir(), cwd);
  return scope === "global" ? files.globalFile : files.projectFile;
}

function memoryLimits(config: ContextManagerConfig) {
  return {
    maxNoteChars: config.memory.maxNoteChars,
    maxNotesPerScope: config.memory.maxNotesPerScope,
  };
}

function collectEditedTargetIds(ctx: ExtensionContext, drafts: readonly SessionBoundaryDraft[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === "context_edit") ids.add(entry.targetId);
  }
  for (const draft of drafts) {
    if (draft.type === "context_edit") ids.add(draft.targetId);
  }
  return ids;
}

function contentTextLength(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") total += text.length;
    }
  }
  return total;
}

function projectionToolStats(entries: readonly unknown[]): { count: number; chars: number; pruned: number } {
  let count = 0;
  let chars = 0;
  let pruned = 0;
  for (const raw of entries) {
    const pe = raw as { messages?: { role?: string; content?: unknown }[] };
    for (const msg of pe.messages ?? []) {
      if (msg.role !== "toolResult") continue;
      count++;
      const len = contentTextLength(msg.content);
      chars += len;
      if (typeof msg.content === "string" && msg.content.startsWith(PRUNED_MARKER)) pruned++;
      else if (Array.isArray(msg.content)) {
        const first = msg.content[0] as { text?: unknown } | undefined;
        if (typeof first?.text === "string" && first.text.startsWith(PRUNED_MARKER)) pruned++;
      }
    }
  }
  return { count, chars, pruned };
}

export default function (pi: ExtensionAPI) {
  let config: ContextManagerConfig = parseConfig(undefined);
  let configError: string | undefined;
  let compactionPlan: CompactionPlan | undefined;
  const autoState = {
    turnIndex: 0,
    lastUsageTokens: null as number | null,
    growthTokensPerTurn: 0,
    lastCompactionTurn: null as number | null,
    compacting: false,
    failures: 0,
    suppressedUntilTurn: 0,
    pendingSummarize: undefined as { plan: CompactionPlan; projectedAfterMask: number } | undefined,
    lastAction: "none" as "none" | "mask" | "summarize" | "cooldown" | "failed",
  };
  const compactionStats = {
    maskedBatches: 0,
    llmCompactions: 0,
    tokensSaved: 0,
    compactionCostUsd: 0,
  };
  let store: MemoryStore | undefined;
  let storeError: string | undefined;
  let identity: RepoIdentity | undefined;
  let scopeWorkspace = process.cwd();

  const refreshConfig = () => {
    const loaded = loadConfigResult(getAgentDir());
    config = loaded.config;
    configError = loaded.error;
  };

  const publishCompactionStatus = (usageTokens: number | null | undefined, contextWindow: number | undefined): void => {
    setCompactionStatus({
      mode: config.autoCompact,
      triggerTokens: compactionPlan?.triggerTokens,
      targetTokens: compactionPlan?.targetTokens,
      usageTokens: usageTokens ?? undefined,
      contextWindow,
      maskedBatches: compactionStats.maskedBatches,
      llmCompactions: compactionStats.llmCompactions,
      tokensSaved: compactionStats.tokensSaved,
      compactionCostUsd: compactionStats.compactionCostUsd,
      lastAction: autoState.lastAction,
    });
  };

  const ensureIdentity = async (): Promise<RepoIdentity> => {
    if (identity) return identity;
    try {
      const git = await createGitRunner({ agentDir: getAgentDir(), workspace: scopeWorkspace });
      const remotes = await git.remotes();
      identity = repoIdentity({
        root: scopeWorkspace,
        remoteUrl: remotes[0],
        gitSha: await git.head(),
      });
    } catch {
      identity = repoIdentity({ root: scopeWorkspace });
    }
    return identity;
  };

  const scopesFor = (mode: string, id: RepoIdentity): string[] => {
    if (mode === "global") return ["global"];
    if (mode === "repo") return [`repo:${id.namespace}`];
    if (mode === "worktree") return [`worktree:${id.worktreeId}`];
    return [`worktree:${id.worktreeId}`, `repo:${id.namespace}`, "global"];
  };

  const hashRelativeFile = async (file: string): Promise<string | undefined> => {
    const absolute = resolve(scopeWorkspace, file);
    if (!isInsidePath(absolute, scopeWorkspace, hostPlatform())) return undefined;
    try {
      const buffer = await readFile(absolute);
      if (buffer.length > 2 * 1024 * 1024) return undefined;
      return createHash("sha256").update(buffer).digest("hex");
    } catch {
      return undefined;
    }
  };

  const recentPaths = (ctx: ExtensionContext): string[] => {
    const out: string[] = [];
    for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
      if (out.length >= 5) break;
      const message = (entry as { message?: { role?: string; content?: unknown } }).message;
      const content = message?.content;
      if (message?.role !== "assistant" || !Array.isArray(content)) continue;
      for (const block of content) {
        if (block === null || typeof block !== "object") continue;
        const record = block as { type?: string; arguments?: unknown };
        if (record.type !== "toolCall" || record.arguments === null || typeof record.arguments !== "object") continue;
        const args = record.arguments as Record<string, unknown>;
        const path = typeof args["path"] === "string" ? args["path"] : undefined;
        if (path !== undefined && !path.startsWith("/") && !out.includes(path)) out.push(path);
      }
    }
    return out;
  };

  const queryEpistemic = async (
    ctx: ExtensionContext,
    params: {
      scope: string;
      query?: string | undefined;
      kinds?: MemoryKind[] | undefined;
      file?: string | undefined;
      symbol?: string | undefined;
      limit?: number | undefined;
      tokenBudget?: number | undefined;
    },
  ): Promise<MemoryQueryResult> => {
    if (!store) throw new Error(storeError ?? "epistemic memory is disabled.");
    const id = await ensureIdentity();
    const namespaces = scopesFor(params.scope, id);
    const files = params.file !== undefined ? [params.file] : params.query === undefined ? recentPaths(ctx) : undefined;
    const pre = store.query({
      namespaces,
      ...(params.query !== undefined && params.query !== "" ? { text: params.query } : {}),
      ...(params.kinds && params.kinds.length > 0 ? { kinds: params.kinds } : {}),
      ...(files && files.length > 0 ? { files } : {}),
      ...(params.symbol !== undefined ? { symbolId: params.symbol } : {}),
      limit: 100,
      maxChars: 1_000_000,
    });
    const fileHashes: Record<string, string> = {};
    for (const node of pre.nodes) {
      const file = node.anchor.filePath;
      if (file === undefined || fileHashes[file] !== undefined) continue;
      const hash = await hashRelativeFile(file);
      if (hash !== undefined) fileHashes[file] = hash;
    }
    return store.query({
      namespaces,
      ...(params.query !== undefined && params.query !== "" ? { text: params.query } : {}),
      ...(params.kinds && params.kinds.length > 0 ? { kinds: params.kinds } : {}),
      ...(files && files.length > 0 ? { files } : {}),
      ...(params.symbol !== undefined ? { symbolId: params.symbol } : {}),
      limit: params.limit ?? config.epistemic.queryLimit,
      maxChars: (params.tokenBudget ?? Math.ceil(config.epistemic.queryChars / 4)) * 4,
      freshness: {
        currentGitSha: id.gitSha,
        fileHashes,
        halfLifeDays: config.epistemic.halfLifeDays,
      },
    });
  };

  const formatEpistemic = (result: MemoryQueryResult): string => {
    if (result.nodes.length === 0) return "No epistemic memory matches.";
    const lines = ["Epistemic memory (deterministic weight order):"];
    for (const node of result.nodes) {
      const anchor = node.anchor.filePath ? ` (${node.anchor.filePath})` : "";
      const body = node.body.replace(/\s+/g, " ").slice(0, 400);
      lines.push(`- [${node.kind}] ${node.title}${anchor} — ${body}`);
    }
    if (result.warnings.length > 0) lines.push(`Warnings: ${result.warnings.slice(0, 10).join("; ")}`);
    if (result.truncated) lines.push("… results truncated by the token budget");
    return lines.join("\n").slice(0, 12000);
  };

  pi.on("session_start", (_event, ctx) => {
    refreshConfig();
    scopeWorkspace = resolve(ctx.cwd);
    identity = undefined;
    store?.close();
    store = undefined;
    storeError = undefined;
    autoState.turnIndex = 0;
    autoState.lastUsageTokens = null;
    autoState.growthTokensPerTurn = 0;
    autoState.lastCompactionTurn = null;
    autoState.compacting = false;
    autoState.failures = 0;
    autoState.suppressedUntilTurn = 0;
    autoState.pendingSummarize = undefined;
    autoState.lastAction = "none";
    compactionStats.maskedBatches = 0;
    compactionStats.llmCompactions = 0;
    compactionStats.tokensSaved = 0;
    compactionStats.compactionCostUsd = 0;
    compactionPlan = undefined;
    publishCompactionStatus(undefined, ctx.getContextUsage()?.contextWindow);
    if (ctx.hasUI && config.warnings.length > 0) {
      ctx.ui.notify(config.warnings.slice(0, 3).join("\n"), "warning");
    }
    if (ctx.hasUI && configError) {
      ctx.ui.notify(`context-manager: ${configError} (using defaults)`, "warning");
    }
    if (config.epistemic.enabled) {
      try {
        store = new MemoryStore({ agentDir: getAgentDir() });
      } catch (err) {
        storeError = err instanceof Error ? err.message : String(err);
      }
    }
  });

  pi.on("session_compact", (event, ctx) => {
    autoState.compacting = false;
    autoState.pendingSummarize = undefined;
    autoState.lastUsageTokens = null;
    autoState.lastCompactionTurn = autoState.turnIndex;
    autoState.lastAction = "none";
    publishCompactionStatus(ctx.getContextUsage()?.tokens, ctx.getContextUsage()?.contextWindow);
    if (ctx.hasUI) {
      const reason = event.reason === "manual" ? "manual" : event.reason;
      ctx.ui.notify(`context-manager: ${reason} compaction complete`, "info");
    }
  });

  pi.on("session_compact_failed", (event, ctx) => {
    autoState.compacting = false;
    autoState.pendingSummarize = undefined;
    autoState.failures += 1;
    const cooldown = compactionPlan?.cooldownTurns ?? 3;
    const backoff = cooldown * Math.min(4, 2 ** Math.min(3, autoState.failures - 1));
    autoState.suppressedUntilTurn = autoState.turnIndex + backoff;
    autoState.lastAction = "failed";
    publishCompactionStatus(ctx.getContextUsage()?.tokens, ctx.getContextUsage()?.contextWindow);
    if (ctx.hasUI) {
      ctx.ui.notify(
        `context-manager: compaction failed (${event.aborted ? "aborted" : (event.errorMessage ?? "unknown error")}); ` +
          `retrying after ${String(backoff)} turns`,
        "error",
      );
    }
  });

  pi.on("session_shutdown", () => {
    store?.close();
    store = undefined;
  });

  onPipelineEvent((event) => {
    if (!store || !config.epistemic.enabled) return;
    if (event.type === "verification" && config.epistemic.recordVerification) {
      try {
        const file = event.files[0];
        store.write({
          namespace: `repo:${event.repo.namespace}`,
          kind: "episode",
          title: `verification ${event.checkId} ${event.ok ? "passed" : "failed"}`,
          body: `${event.ok ? "PASS" : "FAIL"} ${event.checkId} on ${event.files.join(", ") || "workspace"} (${String(event.durationMs)}ms)\n${event.summary}`,
          status: event.ok ? "active" : "unverified",
          confidence: event.ok ? 0.8 : 0.6,
          replaceExisting: true,
          ...(file !== undefined
            ? { anchor: { filePath: file, gitSha: event.repo.gitSha } }
            : { anchor: { gitSha: event.repo.gitSha } }),
          ...(getCurrentCheckpoint()?.id !== undefined
            ? { checkpointId: getCurrentCheckpoint()?.id ?? undefined }
            : {}),
        });
      } catch {
        // Episodes are best effort; secret-looking output is dropped silently.
      }
    }
    if (event.type === "checkpoint" && event.action === "rollback") {
      try {
        store.markRolledBack(event.checkpointAt ?? event.at);
      } catch {
        // Store may be closing during shutdown.
      }
    }
  });

  // --- Persistent memory -------------------------------------------------

  const MemoryParams = Type.Object({
    action: StringEnum(["add", "replace", "remove", "list"] as const),
    text: Type.Optional(Type.String({ description: "Note text (required for add/replace)" })),
    id: Type.Optional(Type.String({ description: "Note id or unique id prefix (for replace/remove)" })),
    scope: Type.Optional(
      StringEnum(["project", "global"] as const, {
        description: "Memory scope (default: project for mutations; both for list)",
      }),
    ),
  });

  pi.registerTool({
    name: "memory",
    label: "Memory",
    description:
      "Manage persistent notes that survive across sessions. Project notes are scoped to the current working directory; global notes apply everywhere. Notes are injected into the system prompt on future turns.",
    promptSnippet: "Persist or manage cross-session memory notes",
    promptGuidelines: [
      "Use memory to save concise, durable project facts, decisions, and user preferences that should survive future sessions; do not store secrets, transient task state, or large code snippets.",
      "Use memory with action add/replace/remove/list to maintain notes; replace or remove stale notes instead of duplicating them.",
    ],
    parameters: MemoryParams,
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const action = params.action as string;
      if (action === "list") {
        const { files, snapshot } = await readMemorySnapshot(getAgentDir(), ctx.cwd);
        const filtered =
          params.scope === "project"
            ? { project: snapshot.project, global: [] }
            : params.scope === "global"
              ? { project: [], global: snapshot.global }
              : snapshot;
        const body = formatNotesList(filtered);
        return {
          content: [
            {
              type: "text" as const,
              text: `${body}\n\nProject file: ${files.projectFile}\nGlobal file: ${files.globalFile}`,
            },
          ],
          details: {
            action,
            projectCount: snapshot.project.length,
            globalCount: snapshot.global.length,
          },
        };
      }

      const scope: MemoryScope = (params.scope as MemoryScope | undefined) ?? "project";
      const file = scopedMemoryFile(ctx.cwd, scope);
      const limits = memoryLimits(config);

      if (action === "add") {
        const text = params.text ?? "";
        const note = await withFileMutationQueue(file, () => addNote(file, text, limits));
        return {
          content: [{ type: "text" as const, text: `Saved ${scope} memory [${note.id}]: ${note.text}` }],
          details: { action, scope, id: note.id },
        };
      }

      const id = params.id?.trim();
      if (!id) throw new Error(`memory ${action} requires an id.`);

      if (action === "replace") {
        const text = params.text ?? "";
        const note = await withFileMutationQueue(file, () => replaceNote(file, id, text, limits));
        if (!note) throw new Error(`No ${scope} memory note found for id "${id}".`);
        return {
          content: [{ type: "text" as const, text: `Updated ${scope} memory [${note.id}]: ${note.text}` }],
          details: { action, scope, id: note.id },
        };
      }

      const removed = await withFileMutationQueue(file, () => removeNote(file, id));
      if (!removed) throw new Error(`No ${scope} memory note found for id "${id}".`);
      return {
        content: [{ type: "text" as const, text: `Removed ${scope} memory [${id}].` }],
        details: { action, scope, id },
      };
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!config.memory.enabled) {
      delete event.systemPromptOptions.sections["memory"];
      return;
    }
    try {
      const { snapshot } = await readMemorySnapshot(getAgentDir(), ctx.cwd);
      const section = formatMemoryForPrompt(snapshot, config.memory.maxInjectedChars);
      if (section) event.systemPromptOptions.sections["memory"] = section;
      else delete event.systemPromptOptions.sections["memory"];
    } catch {
      delete event.systemPromptOptions.sections["memory"];
    }
  });

  // --- Automated epoch compaction ---------------------------------------

  const triggerSummarize = async (
    ctx: ExtensionContext,
    plan: CompactionPlan,
    projectedAfterMask: number,
  ): Promise<void> => {
    if (autoState.compacting) return;
    if (autoState.turnIndex < autoState.suppressedUntilTurn) return;
    autoState.compacting = true;
    autoState.lastCompactionTurn = autoState.turnIndex;
    autoState.lastAction = "summarize";
    publishCompactionStatus(ctx.getContextUsage()?.tokens, ctx.getContextUsage()?.contextWindow);

    // A lightweight hidden-ref checkpoint makes the pre-compaction projection
    // recoverable without touching HEAD, the index, or the branch.
    let checkpointId: string | undefined;
    try {
      const id = await ensureIdentity();
      const git = await createGitRunner({ agentDir: getAgentDir(), workspace: scopeWorkspace });
      const runner = {
        run: async (args: readonly string[], env?: Record<string, string>) => {
          const result = await git.run(args, env !== undefined ? { env } : undefined);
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
      const info = await createCheckpoint(
        runner,
        scopeWorkspace,
        id.worktreeId,
        `pre-compact-${String(autoState.turnIndex)}`,
      );
      checkpointId = info.id;
    } catch {
      // Checkpoints are best effort; compaction still proceeds.
    }

    const instructions = checkpointId
      ? `${COMPACTION_INSTRUCTIONS}\nA pre-compaction checkpoint is available at ${checkpointId}.`
      : COMPACTION_INSTRUCTIONS;
    try {
      ctx.compact({
        customInstructions: instructions,
        onComplete: (result) => {
          autoState.compacting = false;
          autoState.lastAction = "none";
          autoState.lastUsageTokens = null;
          autoState.failures = 0;
          compactionStats.llmCompactions += 1;
          const after = result.estimatedTokensAfter ?? result.tokensBefore;
          compactionStats.tokensSaved += Math.max(0, result.tokensBefore - after);
          compactionStats.compactionCostUsd += result.usage?.cost.total ?? 0;
          publishCompactionStatus(ctx.getContextUsage()?.tokens, ctx.getContextUsage()?.contextWindow);
          if (ctx.hasUI) {
            ctx.ui.notify(
              `context-manager: compacted ${String(result.tokensBefore)} → ${String(after)} tokens` +
                (checkpointId ? ` · checkpoint ${checkpointId}` : ""),
              "info",
            );
          }
        },
        onError: (error) => {
          autoState.compacting = false;
          autoState.lastAction = "failed";
          publishCompactionStatus(ctx.getContextUsage()?.tokens, ctx.getContextUsage()?.contextWindow);
          if (ctx.hasUI) ctx.ui.notify(`context-manager: compaction error: ${error.message}`, "error");
        },
      });
    } catch (err) {
      autoState.compacting = false;
      autoState.lastAction = "failed";
      if (ctx.hasUI) {
        ctx.ui.notify(
          `context-manager: could not start compaction: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
    }
    if (projectedAfterMask > plan.summarizeAtTokens && ctx.hasUI) {
      ctx.ui.notify(
        `context-manager: masking left ~${String(projectedAfterMask)} tokens; escalating to structured summarization`,
        "info",
      );
    }
  };

  pi.on("turn_end", (event, ctx) => {
    autoState.turnIndex = event.turnIndex;
    const usage = ctx.getContextUsage();
    const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
    if (typeof usage?.tokens === "number") {
      if (autoState.lastUsageTokens !== null && usage.tokens > autoState.lastUsageTokens) {
        autoState.growthTokensPerTurn = usage.tokens - autoState.lastUsageTokens;
      } else if (autoState.lastUsageTokens !== null) {
        autoState.growthTokensPerTurn = 0;
      }
      autoState.lastUsageTokens = usage.tokens;
    }
    compactionPlan = calculateCompactionPlan({
      mode: config.autoCompact,
      contextWindow,
      maxOutputTokens: ctx.model?.maxTokens,
      usageTokens: usage?.tokens,
      growthTokensPerTurn: autoState.growthTokensPerTurn,
    });
    publishCompactionStatus(usage?.tokens ?? undefined, contextWindow || undefined);

    if (!compactionPlan || compactionPlan.mode === "off" || typeof usage?.tokens !== "number") {
      autoState.lastAction = "none";
      return;
    }
    if (autoState.turnIndex < autoState.suppressedUntilTurn) {
      autoState.lastAction = "cooldown";
      publishCompactionStatus(usage.tokens, contextWindow);
      return;
    }
    const decision = evaluatePressure({
      plan: compactionPlan,
      usageTokens: usage.tokens,
      growthTokensPerTurn: autoState.growthTokensPerTurn,
      turnIndex: autoState.turnIndex,
      lastCompactionTurn: autoState.lastCompactionTurn,
    });
    if (!decision.triggered) {
      autoState.lastAction = "none";
      publishCompactionStatus(usage.tokens, contextWindow);
      return;
    }

    const contextEntries = event.context.contextEntries as ProjectedEntryLike[];
    const alreadyEdited = collectEditedTargetIds(ctx, event.entries);
    const targetChars = Math.max(0, Math.ceil((decision.projected - compactionPlan.targetTokens) * 4));
    const maskEdits = planObservationMasking({
      contextEntries,
      editedTargetIds: alreadyEdited,
      config: {
        ...config.mask,
        maxPerTurn: Math.max(config.mask.maxPerTurn, 256),
        targetChars,
      },
    });
    const maskTargets = new Set([...alreadyEdited, ...maskEdits.map((edit) => edit.targetId)]);

    // Legacy prune keys remain readable: a second zero-LLM pass for bulky
    // results that are not superseded. It only runs in the same epoch batch.
    let pruneEdits: ReturnType<typeof planPruning> = [];
    if (config.prune.enabled) {
      const savedByMask = maskEdits.reduce((sum, edit) => sum + Math.max(0, edit.charsBefore - edit.charsAfter), 0);
      if (savedByMask < targetChars) {
        pruneEdits = planPruning({
          contextEntries,
          editedTargetIds: maskTargets,
          config: {
            ...config.prune,
            maxPerTurn: Math.max(config.prune.maxPerTurn, 256),
            targetChars: Math.max(0, targetChars - savedByMask),
          },
        });
      }
    }
    const edits = [...maskEdits, ...pruneEdits];
    const savedChars = edits.reduce((sum, edit) => sum + Math.max(0, edit.charsBefore - edit.charsAfter), 0);
    const savedTokens = Math.ceil(savedChars / 4);
    const escalation = planEscalation({
      plan: compactionPlan,
      projected: decision.projected,
      maskableTokens: savedTokens,
    });

    autoState.lastAction = escalation.action === "summarize" ? "summarize" : edits.length > 0 ? "mask" : "none";
    if (edits.length > 0) {
      autoState.lastCompactionTurn = autoState.turnIndex;
      compactionStats.maskedBatches += 1;
      compactionStats.tokensSaved += savedTokens;
    }
    if (escalation.action === "summarize") {
      autoState.pendingSummarize = { plan: compactionPlan, projectedAfterMask: escalation.afterMaskTokens };
    } else {
      autoState.pendingSummarize = undefined;
    }
    publishCompactionStatus(usage.tokens, contextWindow);

    if (edits.length === 0) return;
    const drafts: SessionBoundaryDraft[] = edits.map((edit) => ({
      type: "context_edit",
      targetId: edit.targetId,
      replacement: edit.replacement,
    }));
    if (ctx.hasUI) {
      ctx.ui.notify(
        `context-manager: epoch batch masked ${String(edits.length)} stale result(s), ~${String(savedTokens)} tokens freed` +
          (escalation.action === "summarize" ? "; summarization pending" : ""),
        "info",
      );
    }
    return { entries: [...event.entries, ...drafts] };
  });

  pi.on("agent_before_settle", async (_event, ctx) => {
    const pending = autoState.pendingSummarize;
    if (!pending || autoState.compacting) return;
    autoState.pendingSummarize = undefined;
    await triggerSummarize(ctx, pending.plan, pending.projectedAfterMask);
  });

  // --- Commands ----------------------------------------------------------

  const statsHandler = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    const raw = args.trim().toLowerCase();
    if (raw.startsWith("auto ")) {
      const mode = raw.slice("auto ".length).trim();
      if (!["off", "auto", "aggressive", "conservative"].includes(mode)) {
        ctx.ui.notify("Usage: /stats auto off|auto|aggressive|conservative", "warning");
        return;
      }
      const file = configPath(getAgentDir());
      try {
        const current = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
        current["autoCompact"] = mode;
        await withFileMutationQueue(file, () =>
          writeFile(file, `${JSON.stringify(current, null, 2)}\n`, { encoding: "utf8", mode: 0o600 }),
        );
        refreshConfig();
        ctx.ui.notify(`autoCompact=${mode}; next turn recomputes thresholds from the model metadata.`, "info");
      } catch (err) {
        ctx.ui.notify(`Could not update ${file}: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
      return;
    }
    const usage = ctx.getContextUsage();
    const projection = ctx.sessionManager.buildSessionProjection();
    const stats = projectionToolStats(projection.entries);
    const { files, snapshot } = await readMemorySnapshot(getAgentDir(), ctx.cwd);

    // Token/cost/cache accounting from the branch's usage records. Model
    // prices come from the registry so cache savings use the real input rate.
    const report = collectUsage(ctx.sessionManager.getBranch());
    const cache = cacheSummary(report, (provider, model) => {
      try {
        const found = ctx.modelRegistry.find(provider, model);
        const rate = found?.cost.input;
        return typeof rate === "number" ? rate : null;
      } catch {
        return null;
      }
    });
    const usageLines = formatUsageLines(report, cache);
    const plan = calculateCompactionPlan({
      mode: config.autoCompact,
      contextWindow: usage?.contextWindow ?? ctx.model?.contextWindow ?? 0,
      maxOutputTokens: ctx.model?.maxTokens,
      usageTokens: usage?.tokens,
      growthTokensPerTurn: autoState.growthTokensPerTurn,
    });

    const usageLine =
      usage?.tokens != null
        ? `${usage.tokens.toLocaleString()} / ${usage.contextWindow.toLocaleString()} tokens` +
          (usage.percent != null ? ` (${usage.percent.toFixed(1)}%)` : "")
        : `unknown (window ${usage?.contextWindow.toLocaleString() ?? "?"})`;

    const lines = [
      `Context usage: ${usageLine}`,
      ...usageLines,
      formatCompactionPlan(plan),
      `Compaction stats: ${String(compactionStats.maskedBatches)} mask batch(es), ` +
        `${String(compactionStats.llmCompactions)} LLM compaction(s), ~${String(compactionStats.tokensSaved)} tokens saved, ` +
        `$${compactionStats.compactionCostUsd.toFixed(4)} compaction cost` +
        (autoState.lastAction !== "none" ? ` · last: ${autoState.lastAction}` : ""),
      `Messages in projection: ${projection.messages.length} (${ctx.sessionManager.getBranch().length} entries on branch)`,
      `Tool results: ${stats.count} total, ${stats.chars.toLocaleString()} chars, ${stats.pruned} pruned`,
      `Memory: ${snapshot.project.length} project, ${snapshot.global.length} global (injection ${config.memory.enabled ? "on" : "off"}, cap ${config.memory.maxInjectedChars} chars)`,
      `Masking: ${config.mask.enabled ? `enabled (keep recent ${config.mask.keepRecentToolResults}, min ${config.mask.minChars} chars)` : "disabled"}`,
      `Config: ${configPath(getAgentDir())}` +
        (configError ? ` (error: ${configError})` : "") +
        (config.warnings.length > 0 ? `\nMigration: ${config.warnings.join(" ")}` : ""),
      `Memory files: ${files.projectFile} | ${files.globalFile}`,
    ];
    ctx.ui.notify(lines.join("\n"), "info");
  };

  pi.registerCommand("stats", {
    description: "Context/cost stats and auto-compaction: /stats [auto off|auto|aggressive|conservative]",
    handler: statsHandler,
  });
  pi.registerCommand("context", {
    description: "Alias for /stats: context usage, compaction plan, memory, and config",
    handler: statsHandler,
  });

  const EpistemicScope = StringEnum(["auto", "global", "repo", "worktree"] as const, {
    description: "Memory namespace scope (auto = worktree + repo + global)",
  });
  const MemoryKindEnum = StringEnum(["fact", "decision", "episode", "pref"] as const);

  pi.registerTool({
    name: "memory_query",
    label: "Epistemic memory query",
    description:
      "Query curated epistemic memory (facts, decisions, episodes, prefs) in deterministic weight order. Scoped by repo/worktree/global; facts are marked stale when their anchored file hash or git HEAD changes.",
    promptSnippet: "Query git-keyed epistemic memory with path anchors",
    promptGuidelines: [
      "Use memory_query before rediscovering repo invariants or past debugging episodes; pass file/symbol to anchor retrieval.",
      "Treat stale or contradicted entries as hints, not ground truth; verify in the working tree.",
    ],
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "Text filter over title/body" })),
      scope: Type.Optional(EpistemicScope),
      kinds: Type.Optional(Type.Array(MemoryKindEnum)),
      file: Type.Optional(Type.String({ description: "Workspace-relative file anchor" })),
      symbol: Type.Optional(Type.String({ description: "Symbol id anchor" })),
      limit: Type.Optional(Type.Number({ description: "Max entries (default from config)" })),
      token_budget: Type.Optional(Type.Number({ description: "Output token budget" })),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true },
    executionMode: "parallel",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!store) throw new Error(storeError ?? "epistemic memory is disabled in agent/context-manager.json.");
      const kinds = Array.isArray(params.kinds) ? (params.kinds as MemoryKind[]) : undefined;
      const result = await queryEpistemic(ctx, {
        scope: (params.scope as string | undefined) ?? "auto",
        ...(typeof params.query === "string" ? { query: params.query } : {}),
        ...(kinds !== undefined ? { kinds } : {}),
        ...(typeof params.file === "string" ? { file: params.file } : {}),
        ...(typeof params.symbol === "string" ? { symbol: params.symbol } : {}),
        ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
        ...(typeof params.token_budget === "number" ? { tokenBudget: params.token_budget } : {}),
      });
      return {
        content: [{ type: "text" as const, text: formatEpistemic(result) }],
        details: { nodes: result.nodes, warnings: result.warnings, truncated: result.truncated },
      };
    },
  });

  pi.registerTool({
    name: "memory_write",
    label: "Epistemic memory write",
    description:
      "Persist one curated epistemic entry (fact/decision/episode/pref). Rejects secrets, anchors facts to file hash + git SHA, and reports contradictions instead of overwriting them.",
    promptSnippet: "Write curated git-keyed memory (fact/decision/episode/pref)",
    promptGuidelines: [
      "Write facts only when verified against the working tree; include file/symbol anchors when possible.",
      "Record decisions with trade-offs and rejected alternatives; episodes with root cause and verification outcome.",
    ],
    parameters: Type.Object({
      kind: MemoryKindEnum,
      title: Type.String({ description: "Short stable title" }),
      body: Type.String({ description: "The claim/decision/episode, including evidence" }),
      scope: Type.Optional(
        StringEnum(["repo", "worktree", "global"] as const, { description: "Namespace (default repo)" }),
      ),
      file: Type.Optional(Type.String({ description: "Workspace-relative file anchor" })),
      symbol: Type.Optional(Type.String({ description: "Symbol id anchor" })),
      confidence: Type.Optional(Type.Number({ description: "0..1 confidence (default 0.7)" })),
    }),
    annotations: { readOnlyHint: false, idempotentHint: false },
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      if (!store) throw new Error(storeError ?? "epistemic memory is disabled in agent/context-manager.json.");
      const id = await ensureIdentity();
      const scope = (params.scope as string | undefined) ?? "repo";
      const namespace = scopesFor(scope, id)[0];
      if (!namespace) throw new Error("memory_write: invalid scope.");
      let filePath: string | undefined;
      let fileHash: string | undefined;
      if (typeof params.file === "string" && params.file.trim() !== "") {
        const absolute = resolve(scopeWorkspace, params.file);
        if (!isInsidePath(absolute, scopeWorkspace, hostPlatform())) {
          throw new Error(`memory_write: file anchor is outside the workspace: ${params.file}`);
        }
        filePath = relative(scopeWorkspace, absolute).split("\\").join("/");
        fileHash = await hashRelativeFile(filePath);
      }
      const checkpoint = getCurrentCheckpoint();
      const written = store.write({
        namespace,
        kind: params.kind as MemoryKind,
        title: params.title,
        body: params.body,
        confidence: typeof params.confidence === "number" ? Math.min(1, Math.max(0, params.confidence)) : undefined,
        anchor: {
          ...(filePath !== undefined ? { filePath } : {}),
          ...(fileHash !== undefined ? { fileHash } : {}),
          ...(typeof params.symbol === "string" ? { symbolId: params.symbol } : {}),
          gitSha: id.gitSha,
        },
        ...(checkpoint !== undefined ? { checkpointId: checkpoint.id } : {}),
      });
      const warning = written.warnings.length > 0 ? `\n⚠ ${written.warnings.join("\n⚠ ")}` : "";
      return {
        content: [
          {
            type: "text" as const,
            text: `Saved epistemic memory [${written.node.id}] ${written.node.namespace}/${written.node.kind}: ${written.node.title}${warning}`,
          },
        ],
        details: { node: written.node, contradiction: written.contradiction, warnings: written.warnings },
      };
    },
  });

  pi.registerTool({
    name: "memory_link",
    label: "Epistemic memory link",
    description:
      "Link two memory nodes (supports, contradicts, supersedes, depends_on). Both ids must exist in the same namespace.",
    promptSnippet: "Link epistemic memory nodes",
    parameters: Type.Object({
      from: Type.String({ description: "Source node id" }),
      to: Type.String({ description: "Target node id" }),
      kind: StringEnum(["supports", "contradicts", "supersedes", "depends_on"] as const),
    }),
    annotations: { readOnlyHint: false, idempotentHint: true },
    executionMode: "sequential",
    execute(_toolCallId, params) {
      if (!store) throw new Error(storeError ?? "epistemic memory is disabled in agent/context-manager.json.");
      const linked = store.link(
        params.from,
        params.to,
        params.kind as "supports" | "contradicts" | "supersedes" | "depends_on",
      );
      return Promise.resolve({
        content: [
          {
            type: "text" as const,
            text: `Linked ${linked.from.id} --${String(params.kind)}--> ${linked.to.id}`,
          },
        ],
        details: { from: linked.from.id, to: linked.to.id, kind: params.kind },
      });
    },
  });

  const handleEpistemicCommand = async (sub: string, rest: string, ctx: ExtensionContext): Promise<void> => {
    if (!store) {
      ctx.ui.notify(storeError ?? "Epistemic memory is disabled in agent/context-manager.json.", "warning");
      return;
    }
    if (sub === "status") {
      const id = await ensureIdentity();
      const scopes = scopesFor("auto", id);
      const stats = store.stats(scopes);
      ctx.ui.notify(
        [
          `epistemic memory: ${config.epistemic.enabled ? "enabled" : "disabled"} · ${memoryStorePath(getAgentDir())}`,
          `namespaces: ${scopes.join(", ")}`,
          `nodes: ${String(stats.nodes)} · edges: ${String(stats.edges)}`,
          `kinds: ${
            Object.entries(stats.byKind)
              .map(([kind, count]) => `${kind}=${String(count)}`)
              .join(", ") || "none"
          }`,
          `statuses: ${
            Object.entries(stats.byStatus)
              .map(([status, count]) => `${status}=${String(count)}`)
              .join(", ") || "none"
          }`,
          `checkpoint: ${getCurrentCheckpoint()?.id ?? "none"}`,
        ].join("\n"),
        "info",
      );
      return;
    }
    if (sub === "search") {
      const result = await queryEpistemic(ctx, { scope: "auto", ...(rest !== "" ? { query: rest } : {}) });
      ctx.ui.notify(formatEpistemic(result), "info");
      return;
    }
    if (sub === "stale") {
      const result = await queryEpistemic(ctx, { scope: "auto", limit: 100, tokenBudget: 2000 });
      const stale = result.nodes.filter((node) => node.status === "stale" || node.status === "rolled_back");
      ctx.ui.notify(
        stale.length === 0 ? "No stale or rolled-back memory entries." : formatEpistemic({ ...result, nodes: stale }),
        "info",
      );
      return;
    }
    if (sub === "prune") {
      const days = Number(rest);
      const removed = store.prune({ olderThanDays: Number.isFinite(days) && days > 0 ? days : 30 });
      ctx.ui.notify(`Removed ${String(removed)} stale/rolled-back memory entr${removed === 1 ? "y" : "ies"}.`, "info");
      return;
    }
    if (sub === "export") {
      const id = await ensureIdentity();
      const data = store.exportAll(scopesFor("auto", id));
      const path = resolve(getAgentDir(), "memory", `export-${String(Date.now())}.json`);
      await withFileMutationQueue(path, async () => {
        await writeFile(path, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
      });
      ctx.ui.notify(
        `Exported ${String(data.nodes.length)} node(s), ${String(data.edges.length)} edge(s) to ${path}`,
        "info",
      );
      return;
    }
    ctx.ui.notify("Usage: /memory [status|search <text>|stale|prune [days]|export]", "warning");
  };

  pi.registerCommand("memory", {
    description:
      "Notes + epistemic memory: /memory [list|add <text>|replace <id> <text>|forget <id>|status|search <text>|stale|prune [days]|export] (prefix --global for note scope)",
    handler: async (args, ctx) => {
      const raw = args.trim();
      const first = raw.split(/\s+/)[0]?.toLowerCase() ?? "";
      if (["status", "search", "stale", "prune", "export"].includes(first)) {
        await handleEpistemicCommand(first, raw.slice(first.length).trim(), ctx);
        return;
      }
      const { files, snapshot } = await readMemorySnapshot(getAgentDir(), ctx.cwd);
      if (raw === "" || raw === "list") {
        ctx.ui.notify(
          `${formatNotesList(snapshot)}\n\nProject: ${files.projectFile}\nGlobal: ${files.globalFile}`,
          "info",
        );
        return;
      }

      const limits = memoryLimits(config);
      let rest = raw;
      let globalOnly = false;
      if (rest.startsWith("--global ")) {
        globalOnly = true;
        rest = rest.slice("--global ".length).trim();
      } else if (rest === "--global") {
        globalOnly = true;
        rest = "";
      }

      if (rest.startsWith("add ")) {
        const text = rest.slice(4).trim();
        const scope: MemoryScope = globalOnly ? "global" : "project";
        const file = scopedMemoryFile(ctx.cwd, scope);
        const note = await withFileMutationQueue(file, () => addNote(file, text, limits));
        ctx.ui.notify(`Saved ${scope} memory [${note.id}]: ${note.text}`, "info");
        return;
      }

      if (rest.startsWith("replace ")) {
        const body = rest.slice("replace ".length).trim();
        const space = body.indexOf(" ");
        if (space <= 0) {
          ctx.ui.notify("Usage: /memory replace <id> <text> [--global]", "error");
          return;
        }
        const id = body.slice(0, space);
        const text = body.slice(space + 1).trim();
        const scope: MemoryScope = globalOnly ? "global" : "project";
        const file = scopedMemoryFile(ctx.cwd, scope);
        const note = await withFileMutationQueue(file, () => replaceNote(file, id, text, limits));
        if (!note) {
          ctx.ui.notify(`No ${scope} memory note found for id "${id}".`, "error");
          return;
        }
        ctx.ui.notify(`Updated ${scope} memory [${note.id}]: ${note.text}`, "info");
        return;
      }

      if (rest.startsWith("forget ") || rest.startsWith("remove ")) {
        const id = rest.slice(rest.indexOf(" ") + 1).trim();
        const scopes: MemoryScope[] = globalOnly ? ["global"] : ["project", "global"];
        for (const scope of scopes) {
          const file = scopedMemoryFile(ctx.cwd, scope);
          const removed = await withFileMutationQueue(file, () => removeNote(file, id));
          if (removed) {
            ctx.ui.notify(`Removed ${scope} memory [${id}].`, "info");
            return;
          }
        }
        ctx.ui.notify(`No memory note found for id "${id}".`, "error");
        return;
      }

      ctx.ui.notify(
        "Usage: /memory [list] | add <text> | replace <id> <text> | forget <id>  (prefix with --global for global notes)",
        "warning",
      );
    },
  });
}
