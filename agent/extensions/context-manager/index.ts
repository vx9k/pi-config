// index.ts — context-manager extension for pi.
//
// Three small, complementary features:
//   1. Persistent memory notes (project + global) injected as a system-prompt
//      section and editable through the `memory` tool or /memory command.
//   2. Stale tool-result pruning: when context usage crosses a threshold, old
//      bulky tool results get branch-local context_edit placeholders. Original
//      results remain in the session file and in the TUI transcript.
//   3. /context command showing usage, projection stats, memory, and config.
import { StringEnum } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  withFileMutationQueue,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { configPath, loadConfig, parseConfig, type ContextManagerConfig } from "./config.ts";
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
import {
  cacheSummary,
  collectUsage,
  formatUsageLines,
} from "./session-usage.ts";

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
    const pe = raw as { messages?: Array<{ role?: string; content?: unknown }> };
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

  const refreshConfig = () => {
    config = loadConfig(getAgentDir());
  };

  pi.on("session_start", async () => {
    refreshConfig();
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
      const action = params.action;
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
      delete event.systemPromptOptions.sections.memory;
      return;
    }
    try {
      const { snapshot } = await readMemorySnapshot(getAgentDir(), ctx.cwd);
      const section = formatMemoryForPrompt(snapshot, config.memory.maxInjectedChars);
      if (section) event.systemPromptOptions.sections.memory = section;
      else delete event.systemPromptOptions.sections.memory;
    } catch {
      delete event.systemPromptOptions.sections.memory;
    }
  });

  // --- Stale tool-result pruning ----------------------------------------

  pi.on("turn_end", async (event, ctx) => {
    if (!config.prune.enabled) return;
    const usage = ctx.getContextUsage();
    if (!usage || usage.tokens === null) return;
    const percent =
      usage.percent !== null && usage.percent !== undefined
        ? usage.percent
        : usage.contextWindow > 0
          ? (usage.tokens / usage.contextWindow) * 100
          : null;
    if (percent === null || percent < config.prune.atPercent) return;

    const contextEntries = event.context.contextEntries as unknown as ProjectedEntryLike[];
    const edits = planPruning({
      contextEntries,
      editedTargetIds: collectEditedTargetIds(ctx, event.entries),
      config: config.prune,
    });
    if (edits.length === 0) return;

    const drafts: SessionBoundaryDraft[] = edits.map((edit) => ({
      type: "context_edit",
      targetId: edit.targetId,
      replacement: edit.replacement,
    }));
    const saved = edits.reduce((sum, edit) => sum + Math.max(0, edit.charsBefore - edit.charsAfter), 0);
    if (ctx.hasUI) {
      ctx.ui.notify(
        `context-manager: pruned ${edits.length} stale tool result(s), ~${saved.toLocaleString()} chars freed`,
        "info",
      );
    }
    return { entries: [...event.entries, ...drafts] };
  });

  // --- Commands ----------------------------------------------------------

  pi.registerCommand("context", {
    description: "Show context usage, tool-result stats, memory, and pruning config",
    handler: async (_args, ctx) => {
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
          const rate = found?.cost?.input;
          return typeof rate === "number" ? rate : null;
        } catch {
          return null;
        }
      });
      const usageLines = formatUsageLines(report, cache);

      const usageLine = usage?.tokens != null
        ? `${usage.tokens.toLocaleString()} / ${usage.contextWindow.toLocaleString()} tokens` +
          (usage.percent != null ? ` (${usage.percent.toFixed(1)}%)` : "")
        : `unknown (window ${usage?.contextWindow?.toLocaleString() ?? "?"})`;

      const lines = [
        `Context usage: ${usageLine}`,
        ...usageLines,
        `Messages in projection: ${projection.messages.length} (${ctx.sessionManager.getBranch().length} entries on branch)`,
        `Tool results: ${stats.count} total, ${stats.chars.toLocaleString()} chars, ${stats.pruned} pruned`,
        `Memory: ${snapshot.project.length} project, ${snapshot.global.length} global (injection ${config.memory.enabled ? "on" : "off"}, cap ${config.memory.maxInjectedChars} chars)`,
        `Pruning: ${config.prune.enabled ? `enabled at ${config.prune.atPercent}%` : "disabled"} (keep recent ${config.prune.keepRecentToolResults}, min ${config.prune.minChars} chars, max ${config.prune.maxPerTurn}/turn)`,
        `Config: ${configPath(getAgentDir())}`,
        `Memory files: ${files.projectFile} | ${files.globalFile}`,
      ];
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  pi.registerCommand("memory", {
    description: "List or edit persistent memory notes: /memory [list|add <text>|replace <id> <text>|forget <id>] (prefix --global for global)",
    handler: async (args, ctx) => {
      const raw = args.trim();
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
