// index.ts — pi LSP extension: sandboxed language servers with a compact,
// token-bounded semantic tool, pull+push diagnostics and post-edit feedback.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { getAgentDir, withFileMutationQueue, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createSandboxRuntime, findExecutable } from "../shared/sandbox.ts";
import { resolveReadPath, resolveWritePath } from "../sandbox/guard.ts";
import { isLspTextEdit, pathToUri, type LspTextEdit } from "./text.ts";
import { applyTextEdits, documentRange, toLspPosition, uriToPath } from "./text.ts";
import {
  formatCodeActions,
  formatCompletions,
  formatHover,
  formatInlayHints,
  formatLocations,
  formatSignatureHelp,
  formatSymbols,
  type CompletionItemLike,
  type HoverLike,
  type LocationLike,
  type SymbolLike,
} from "./format.ts";
import { formatCompactDiagnostics, formatNewProblems, newProblems, type DiagnosticEntry } from "./diagnostics.ts";
import { formatCallHierarchy, parseCallEdges, parseCallHierarchyItems } from "./calls.ts";
import {
  isWithinWorkspace,
  languageIdForPath,
  loadLspConfigResult,
  serverInstallHint,
  type LspConfig,
} from "./config.ts";
import { LspManager } from "./manager.ts";
import { emitTelemetry } from "../shared/telemetry.ts";

function stripAt(text: string): string {
  return text.startsWith("@") ? text.slice(1) : text;
}

function resolveToolPath(cwd: string, raw: string): string {
  return resolve(cwd, stripAt(raw));
}

async function allowedLspPath(
  cwd: string,
  raw: string,
  runtime: Awaited<ReturnType<typeof createSandboxRuntime>>,
): Promise<string> {
  const abs = resolveToolPath(cwd, raw);
  const real = await resolveReadPath(abs, runtime.policy);
  if (!isWithinWorkspace(real, runtime.workspace)) {
    throw new Error(`LSP: path is outside the workspace: ${raw}`);
  }
  return real;
}

interface WorkspaceEditShape {
  changes?: Record<string, LspTextEdit[]>;
  documentChanges?: unknown[];
}

function collectWorkspaceEdits(edit: unknown): Map<string, LspTextEdit[]> {
  const out = new Map<string, LspTextEdit[]>();
  if (!edit || typeof edit !== "object") return out;
  const ws = edit as WorkspaceEditShape;
  if (ws.changes && typeof ws.changes === "object") {
    for (const [uri, edits] of Object.entries(ws.changes)) {
      if (Array.isArray(edits) && edits.length > 0) {
        out.set(uri, edits);
      }
    }
  }
  if (Array.isArray(ws.documentChanges)) {
    for (const change of ws.documentChanges) {
      if (!change || typeof change !== "object") continue;
      const docEdit = change as { textDocument?: { uri?: string }; edits?: unknown[] };
      if (typeof docEdit.textDocument?.uri === "string" && Array.isArray(docEdit.edits)) {
        const edits = docEdit.edits.filter(isLspTextEdit).map((e) => ({ range: e.range, newText: e.newText }));
        if (edits.length > 0) out.set(docEdit.textDocument.uri, edits);
      }
    }
  }
  return out;
}

interface EditTarget {
  uri: string;
  path: string;
  edits: LspTextEdit[];
}

/** Validate every target before touching any file (symlink/workspace escapes). */
async function resolveEditTargets(
  edit: unknown,
  cwd: string,
  runtime: Awaited<ReturnType<typeof createSandboxRuntime>>,
): Promise<EditTarget[]> {
  const grouped = collectWorkspaceEdits(edit);
  const targets: EditTarget[] = [];
  for (const [uri, edits] of grouped) {
    let path: string;
    try {
      path = uriToPath(uri);
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : String(err), { cause: err });
    }
    const abs = resolve(cwd, path);
    const safe = await resolveWritePath(abs, runtime.policy);
    if (!isWithinWorkspace(safe, runtime.workspace)) {
      throw new Error(`LSP edit blocked: file is outside workspace: ${path}`);
    }
    targets.push({ uri, path: safe, edits });
  }
  return targets;
}

async function applyWorkspaceEdit(
  edit: unknown,
  cwd: string,
  runtime: Awaited<ReturnType<typeof createSandboxRuntime>>,
): Promise<Record<string, number>> {
  const targets = await resolveEditTargets(edit, cwd, runtime);
  const changes: Record<string, number> = {};
  for (const target of targets) {
    await withFileMutationQueue(target.path, async () => {
      const original = await readFile(target.path, "utf8");
      const applied = applyTextEdits(original, target.edits);
      if (applied.text !== original) await writeFile(target.path, applied.text, "utf8");
      changes[target.path] = applied.applied;
    });
  }
  return changes;
}

interface EditPreviewEntry {
  path: string;
  edits: number;
  lines: string;
}

/** Dry-run a workspace edit: validate paths, apply in memory, show a preview. */
async function previewWorkspaceEdit(
  edit: unknown,
  cwd: string,
  runtime: Awaited<ReturnType<typeof createSandboxRuntime>>,
): Promise<EditPreviewEntry[]> {
  const targets = await resolveEditTargets(edit, cwd, runtime);
  const previews: EditPreviewEntry[] = [];
  for (const target of targets) {
    const original = await readFile(target.path, "utf8");
    const applied = applyTextEdits(original, target.edits);
    const changedLines = applied.text
      .split("\n")
      .filter((line, index) => line !== (original.split("\n")[index] ?? ""))
      .slice(0, 3)
      .map((line) => `    ${line.trim().slice(0, 120)}`);
    previews.push({
      path: target.path,
      edits: applied.applied,
      lines: changedLines.join("\n"),
    });
  }
  return previews;
}

function normalizeSymbols(result: unknown): SymbolLike[] {
  if (!Array.isArray(result)) return [];
  const mapped: SymbolLike[] = [];
  for (const raw of result) {
    if (!raw || typeof raw !== "object") continue;
    const sym = raw as Record<string, unknown>;
    if (typeof sym["name"] !== "string") continue;
    const location =
      sym["location"] && typeof sym["location"] === "object" ? (sym["location"] as LocationLike) : undefined;
    const selectionRange =
      sym["selectionRange"] && typeof sym["selectionRange"] === "object"
        ? (sym["selectionRange"] as {
            start: { line: number; character: number };
            end: { line: number; character: number };
          })
        : undefined;
    let children: SymbolLike[] | undefined;
    if (Array.isArray(sym["children"])) {
      children = normalizeSymbols(sym["children"]);
    }
    mapped.push({
      name: sym["name"],
      kind: typeof sym["kind"] === "number" ? sym["kind"] : undefined,
      detail: typeof sym["detail"] === "string" ? sym["detail"] : undefined,
      containerName: typeof sym["containerName"] === "string" ? sym["containerName"] : undefined,
      ...(location ? { location } : {}),
      ...(selectionRange ? { selectionRange } : {}),
      ...(children ? { children } : {}),
    });
  }
  return mapped;
}

function normalizeCompletionItems(result: unknown): CompletionItemLike[] {
  if (!result) return [];
  const list = Array.isArray(result)
    ? result
    : typeof result === "object" && Array.isArray((result as { items?: unknown[] }).items)
      ? (result as { items: unknown[] }).items
      : [];
  return list
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && "label" in item))
    .map((item) => ({
      label: String(item["label"]),
      kind: typeof item["kind"] === "number" ? item["kind"] : undefined,
      detail: typeof item["detail"] === "string" ? item["detail"] : undefined,
      documentation: item["documentation"],
      insertText: typeof item["insertText"] === "string" ? item["insertText"] : undefined,
    }));
}

function normalizeActions(result: unknown): { title: string; kind: string | undefined; isPreferred: boolean }[] {
  if (!Array.isArray(result)) return [];
  const actions: { title: string; kind: string | undefined; isPreferred: boolean }[] = [];
  for (const entry of result) {
    if (entry === null || typeof entry !== "object") continue;
    const action = entry as Record<string, unknown>;
    if (typeof action["title"] !== "string") continue;
    actions.push({
      title: action["title"],
      kind: typeof action["kind"] === "string" ? action["kind"] : undefined,
      isPreferred: action["isPreferred"] === true,
    });
  }
  return actions;
}

export default function (pi: ExtensionAPI) {
  const initial = loadLspConfigResult(getAgentDir());
  let config: LspConfig = initial.config;
  let configError: string | undefined = initial.error;
  let workspace = resolve(process.cwd());
  let manager: LspManager | undefined;
  /** Files the agent edited recently (for ranking diagnostics). */
  const recentEdits = new Map<string, number>();
  /** Diagnostics snapshot taken before an edit, keyed by tool call id. */
  const pendingDiagnostics = new Map<string, { path: string; baseline: DiagnosticEntry[] }>();

  const refreshConfig = () => {
    const loaded = loadLspConfigResult(getAgentDir());
    config = loaded.config;
    configError = loaded.error;
    manager?.updateConfig(config);
  };

  const getManager = (cwd: string): LspManager => {
    const ws = resolve(cwd);
    if (manager?.workspace !== ws) {
      if (manager) void manager.shutdownAll();
      workspace = ws;
      const loaded = loadLspConfigResult(getAgentDir());
      config = loaded.config;
      configError = loaded.error;
      manager = new LspManager(getAgentDir(), ws, config);
    } else {
      refreshConfig();
    }
    return manager;
  };

  const runtimeFor = async (cwd: string) => await createSandboxRuntime(getAgentDir(), cwd);

  const editedPaths = (): string[] => {
    const cutoff = Date.now() - 10 * 60 * 1000;
    return [...recentEdits.entries()].filter(([, stamp]) => stamp >= cutoff).map(([path]) => path);
  };

  const statusText = (cwd: string): string => {
    const mgr = getManager(cwd);
    refreshConfig();
    const lines: string[] = [];
    lines.push(`LSP: ${config.enabled ? "enabled" : "disabled"} · workspace ${mgr.workspace}`);
    if (configError) lines.push(`config error: ${configError}`);
    lines.push(
      `diagnostics: ${config.pullDiagnostics ? "pull+push" : "push"} · debounce ${config.diagnosticsDebounceMs}ms · ` +
        `on-edit ${config.diagnosticsOnEdit} · caps ${config.maxDiagnostics}/${config.maxReferences}/${config.maxSymbols}`,
    );
    lines.push(
      `servers: idle shutdown ${config.idleShutdownMs > 0 ? `${Math.round(config.idleShutdownMs / 1000)}s` : "off"} · ` +
        `restart ${config.autoRestart ? `≤${config.maxRestartsPerMinute}/min` : "off"}`,
    );
    for (const server of config.servers) {
      const executable = [server.command, ...server.fallbackCommands]
        .map((name) => findExecutable(name))
        .find((p): p is string => Boolean(p));
      const hint = serverInstallHint(server);
      const state = !server.enabled
        ? "disabled"
        : executable
          ? `ok (${executable})`
          : `missing${hint ? ` — install: ${hint}` : ""}`;
      lines.push(
        `- ${server.id} [${server.language}]: ${state}${server.sandbox ? " · sandboxed" : " · host"}${server.network ? " · network" : ""}`,
      );
    }
    const active = mgr.activeClients();
    if (active.length > 0) {
      lines.push("Active servers:");
      for (const entry of active) {
        const capabilities = entry.client.capabilities;
        const features = ["hover", "definition", "references", "documentSymbol", "rename", "diagnostic"].filter(
          (name) =>
            capabilities[`${name}Provider`] !== undefined ||
            (name === "diagnostic" && capabilities["diagnosticProvider"] !== undefined),
        );
        const idle = Math.round((Date.now() - entry.lastUsedAt) / 1000);
        lines.push(
          `- ${entry.server.id} @ ${entry.root}${entry.client.info?.name ? ` (${entry.client.info.name})` : ""} · ` +
            `${entry.client.cachedDiagnostics().length} diagnostic(s) · ${entry.client.documentVersions().length} doc(s) · ` +
            `idle ${idle}s${features.length > 0 ? ` · ${features.join(",")}` : ""}`,
        );
        const stderr = entry.client.stderrLines().slice(-1)[0];
        if (stderr) lines.push(`    stderr: ${stderr.slice(0, 200)}`);
      }
    } else {
      lines.push("Active servers: none");
    }
    if (config.servers.every((server) => !server.enabled)) {
      lines.push("No enabled servers: check agent/lsp.json.");
    }
    return lines.join("\n");
  };

  const diagnosticsText = (mgr: LspManager, diagnostics: readonly DiagnosticEntry[]): string =>
    formatCompactDiagnostics(diagnostics, {
      maxItems: config.maxDiagnostics,
      baseDir: mgr.workspace,
      editedPaths: editedPaths(),
    });

  const LspParams = Type.Object({
    action: StringEnum([
      "diagnostics",
      "hover",
      "definition",
      "references",
      "document_symbols",
      "workspace_symbols",
      "call_hierarchy",
      "rename",
      "code_actions",
      "format",
      "completion",
      "inlay_hints",
      "signature_help",
      "logs",
      "restart",
      "status",
    ] as const),
    path: Type.Optional(Type.String({ description: "File path (workspace-relative or absolute, @ prefix allowed)" })),
    line: Type.Optional(Type.Number({ description: "1-based line number" })),
    character: Type.Optional(Type.Number({ description: "1-based column number" })),
    endLine: Type.Optional(Type.Number({ description: "1-based end line for code_actions" })),
    endCharacter: Type.Optional(Type.Number({ description: "1-based end column for code_actions" })),
    newName: Type.Optional(Type.String({ description: "New symbol name for rename" })),
    query: Type.Optional(Type.String({ description: "Workspace symbol query" })),
    server: Type.Optional(Type.String({ description: "Explicit server id (workspace_symbols/restart/logs/status)" })),
    includeDeclaration: Type.Optional(
      Type.Boolean({ description: "Include declaration in references (default true)" }),
    ),
    apply: Type.Optional(Type.Boolean({ description: "Apply format/rename edits (default true; false = dry run)" })),
    direction: Type.Optional(
      StringEnum(["incoming", "outgoing"] as const, { description: "Call hierarchy direction" }),
    ),
  });

  pi.registerTool({
    name: "lsp",
    label: "LSP",
    description:
      "Query a sandboxed language server: compact diagnostics, hover, definition, references, document/workspace symbols, call hierarchy, rename (dry-run or apply), code actions, formatting, completion, inlay hints, signature help, logs, restart, status.",
    promptSnippet: "Query LSP diagnostics, definitions, references, symbols, call hierarchy, rename, format",
    promptGuidelines: [
      "Use lsp diagnostics after edits to catch type/lint errors before finishing; use lsp definition/references to navigate instead of guessing.",
      "Use lsp rename with apply=false to preview a semantic rename before applying it; use call_hierarchy to see callers/callees; use lsp status or logs when a server misbehaves.",
    ],
    parameters: LspParams,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cwd = ctx.cwd || workspace;
      const mgr = getManager(cwd);
      if (!config.enabled) throw new Error("LSP extension is disabled in agent/lsp.json.");
      const runtime = await runtimeFor(cwd);
      const action = params.action as string;

      if (action === "status") {
        return {
          content: [{ type: "text" as const, text: statusText(cwd) }],
          details: { action, workspace: mgr.workspace },
        };
      }
      if (action === "restart") {
        const closed = await mgr.shutdownServer(params.server);
        return {
          content: [{ type: "text" as const, text: `Closed ${closed} LSP server instance(s).` }],
          details: { action, closed },
        };
      }
      if (action === "logs") {
        const lines: string[] = [];
        for (const active of mgr.activeClients()) {
          if (params.server && active.server.id !== params.server) continue;
          const tail = active.client.stderrLines().slice(-config.logLines);
          lines.push(
            `[${active.server.id}] ${tail.length > 0 ? `stderr (${tail.length} line(s)):\n${tail.join("\n")}` : "no stderr"}`,
          );
        }
        lines.push(`manager log:\n${mgr.logTailFor(params.server, config.logLines) || "empty"}`);
        return {
          content: [{ type: "text" as const, text: lines.join("\n\n") }],
          details: { action },
        };
      }

      if (action === "diagnostics") {
        if (!params.path) {
          const active = mgr.activeClients();
          if (active.length === 0) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "No active LSP servers. Pass path to open a file and collect its diagnostics.",
                },
              ],
              details: { action, diagnostics: [], count: 0 },
            };
          }
          const all = active.flatMap((entry) => entry.client.cachedDiagnostics() as DiagnosticEntry[]);
          const text = diagnosticsText(mgr, all);
          return {
            content: [{ type: "text" as const, text }],
            details: { action, diagnostics: all, count: all.length },
          };
        }
        const file = await allowedLspPath(cwd, params.path, runtime);
        const text = await readFile(file, "utf8");
        const diagnostics = await mgr.withClientForFile(file, signal, async (active) => {
          const languageId = languageIdForPath(file, active.server);
          return await active.client.getDiagnosticsForFile(file, text, languageId, config.diagnosticsWaitMs, signal);
        });
        return {
          content: [{ type: "text" as const, text: diagnosticsText(mgr, diagnostics) }],
          details: {
            action,
            path: file,
            diagnostics,
            count: diagnostics.length,
          },
        };
      }

      if (action === "workspace_symbols") {
        const results = await mgr.workspaceSymbols(params.query ?? "", {
          server: params.server,
          path: params.path ? await allowedLspPath(cwd, params.path, runtime) : undefined,
          signal,
        });
        const sections: string[] = [];
        const all: SymbolLike[] = [];
        for (const { server, result } of results) {
          const symbols = normalizeSymbols(result);
          all.push(...symbols);
          sections.push(`[${server.id}]\n${formatSymbols(symbols, config.maxSymbols)}`);
        }
        return {
          content: [{ type: "text" as const, text: sections.join("\n\n") || "No symbols found." }],
          details: { action, symbols: all },
        };
      }

      if (!params.path) {
        throw new Error(`lsp ${action} requires a path.`);
      }
      const file = await allowedLspPath(cwd, params.path, runtime);
      const text = await readFile(file, "utf8");
      const position = toLspPosition(text, params.line, params.character);

      if (action === "format") {
        const edits = await mgr.withClientForFile(
          file,
          signal,
          async (active) =>
            await active.client.formatting(file, languageIdForPath(file, active.server), 2, true, signal),
        );
        if (edits.length === 0) {
          return {
            content: [{ type: "text" as const, text: "No formatting changes." }],
            details: { action, path: file, edits: [], changed: false },
          };
        }
        if (params.apply === false) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Formatting would apply ${edits.length} edit(s) to ${file} (dry run).`,
              },
            ],
            details: { action, path: file, edits, changed: false },
          };
        }
        await withFileMutationQueue(file, async () => {
          const original = await readFile(file, "utf8");
          const applied = applyTextEdits(original, edits);
          if (applied.text !== original) await writeFile(file, applied.text, "utf8");
        });
        return {
          content: [{ type: "text" as const, text: `Formatted ${file} (${edits.length} edit(s)).` }],
          details: { action, path: file, edits, changed: true },
        };
      }

      if (action === "rename") {
        if (!params.newName) throw new Error("lsp rename requires newName.");
        const result = await mgr.withClientForFile(
          file,
          signal,
          async (active) =>
            await active.client.rename(
              file,
              position,
              params.newName ?? "",
              languageIdForPath(file, active.server),
              signal,
            ),
        );
        if (!result) {
          return {
            content: [{ type: "text" as const, text: "No rename edits returned." }],
            details: { action, changes: {} },
          };
        }
        if (params.apply === false) {
          const preview = await previewWorkspaceEdit(result, cwd, runtime);
          const summary = preview.map((entry) => `- ${entry.path}: ${entry.edits} edit(s)\n${entry.lines}`).join("\n");
          return {
            content: [
              {
                type: "text" as const,
                text: `Rename to "${params.newName}" dry run (${preview.length} file(s)):\n${summary || "no changes"}`,
              },
            ],
            details: { action, preview, changed: false },
          };
        }
        const changes = await applyWorkspaceEdit(result, cwd, runtime);
        const files = Object.entries(changes);
        const summary =
          files.length === 0
            ? "No rename edits returned."
            : files.map(([path, count]) => `${path}: ${count} edit(s)`).join("\n");
        return {
          content: [{ type: "text" as const, text: `Renamed to "${params.newName}".\n${summary}` }],
          details: { action, changes },
        };
      }

      if (action === "call_hierarchy") {
        const direction = params.direction === "outgoing" ? "outgoing" : "incoming";
        const result = await mgr.withClientForFile(file, signal, async (active) => {
          const languageId = languageIdForPath(file, active.server);
          const prepared = parseCallHierarchyItems(
            await active.client.prepareCallHierarchy(file, position, languageId, signal),
          );
          const origin = prepared[0];
          if (!origin) return { origin: undefined, calls: [] };
          const calls = parseCallEdges(
            await active.client.callHierarchyCalls(direction, prepared[0], signal),
            direction,
          );
          return { origin, calls };
        });
        if (!result.origin) {
          return {
            content: [{ type: "text" as const, text: "No call hierarchy item at this position." }],
            details: { action, direction },
          };
        }
        return {
          content: [
            {
              type: "text" as const,
              text: formatCallHierarchy(direction, result.origin, result.calls, {
                maxItems: config.maxCallItems,
                baseDir: mgr.workspace,
              }),
            },
          ],
          details: { action, direction, origin: result.origin, calls: result.calls },
        };
      }

      if (action === "inlay_hints") {
        const hints = await mgr.withClientForFile(file, signal, async (active) => {
          const result = await active.client.inlayHints(
            file,
            documentRange(text),
            languageIdForPath(file, active.server),
            signal,
          );
          return Array.isArray(result) ? result.map((entry: unknown) => entry) : [];
        });
        return {
          content: [{ type: "text" as const, text: formatInlayHints(hints) }],
          details: { action, hints },
        };
      }
      if (action === "signature_help") {
        const result = await mgr.withClientForFile(
          file,
          signal,
          async (active) =>
            await active.client.signatureHelp(file, position, languageIdForPath(file, active.server), signal),
        );
        return {
          content: [{ type: "text" as const, text: formatSignatureHelp(result) }],
          details: { action, signatureHelp: result },
        };
      }
      if (action === "hover") {
        const result = await mgr.withClientForFile(
          file,
          signal,
          async (active) => await active.client.hover(file, position, languageIdForPath(file, active.server), signal),
        );
        return {
          content: [{ type: "text" as const, text: formatHover(result as HoverLike | null) }],
          details: { action, hover: result },
        };
      }
      if (action === "definition" || action === "references") {
        const locations = await mgr.withClientForFile(file, signal, async (active) => {
          const languageId = languageIdForPath(file, active.server);
          return action === "definition"
            ? await active.client.definition(file, position, languageId, signal)
            : await active.client.references(file, position, languageId, params.includeDeclaration ?? true, signal);
        });
        return {
          content: [{ type: "text" as const, text: formatLocations(locations, config.maxReferences) }],
          details: { action, locations, total: locations.length },
        };
      }
      if (action === "document_symbols") {
        const symbols = await mgr.withClientForFile(file, signal, async (active) =>
          normalizeSymbols(await active.client.documentSymbols(file, languageIdForPath(file, active.server), signal)),
        );
        return {
          content: [{ type: "text" as const, text: formatSymbols(symbols, config.maxSymbols) }],
          details: { action, symbols },
        };
      }
      if (action === "completion") {
        const items = await mgr.withClientForFile(file, signal, async (active) =>
          normalizeCompletionItems(
            await active.client.completion(file, position, languageIdForPath(file, active.server), signal),
          ),
        );
        return {
          content: [{ type: "text" as const, text: formatCompletions(items) }],
          details: { action, items },
        };
      }
      if (action === "code_actions") {
        const actions = await mgr.withClientForFile(file, signal, async (active) => {
          const endPos = toLspPosition(
            text,
            params.endLine ?? params.line ?? 1,
            params.endCharacter ?? params.character ?? 1,
          );
          const range = {
            start: position,
            end:
              endPos.line < position.line || (endPos.line === position.line && endPos.character < position.character)
                ? position
                : endPos,
          };
          const uri = pathToUri(file);
          const diagnostics = active.client.cachedDiagnostics(uri);
          return normalizeActions(
            await active.client.codeActions(file, range, languageIdForPath(file, active.server), diagnostics, signal),
          );
        });
        return {
          content: [{ type: "text" as const, text: formatCodeActions(actions) }],
          details: { action, actions },
        };
      }
      throw new Error(`Unsupported lsp action: ${action}`);
    },
  });

  // ---------------------------------------------------------------- commands --

  pi.registerCommand("lsp", {
    description: "LSP servers: /lsp [status|reload|restart [server]|diagnostics [path]|logs [server]]",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "status").toLowerCase();
      const target = parts[1];
      const mgr = getManager(ctx.cwd);
      try {
        if (sub === "reload" || sub === "restart") {
          refreshConfig();
          const closed = await mgr.shutdownServer(target);
          ctx.ui.notify(`LSP: reloaded config; closed ${closed} server instance(s).`, "info");
          return;
        }
        if (sub === "logs") {
          const lines: string[] = [];
          for (const active of mgr.activeClients()) {
            if (target && active.server.id !== target) continue;
            lines.push(`[${active.server.id}] ${active.client.stderrLines().slice(-40).join("\n")}`);
          }
          lines.push(mgr.logTailFor(target, config.logLines) || "no manager logs");
          ctx.ui.notify(lines.join("\n\n"), "info");
          return;
        }
        if (sub === "diagnostics") {
          const runtime = await runtimeFor(ctx.cwd);
          if (target) {
            const file = await allowedLspPath(ctx.cwd, target, runtime);
            const text = await readFile(file, "utf8");
            const diagnostics = await mgr.withClientForFile(
              file,
              ctx.signal,
              async (active) =>
                await active.client.getDiagnosticsForFile(
                  file,
                  text,
                  languageIdForPath(file, active.server),
                  config.diagnosticsWaitMs,
                  ctx.signal,
                ),
            );
            ctx.ui.notify(diagnosticsText(mgr, diagnostics), "info");
            return;
          }
          if (mgr.activeClients().length === 0) {
            ctx.ui.notify("No active LSP servers. Pass a path to open one.", "info");
            return;
          }
          const diagnostics = mgr.activeClients().flatMap((entry) => entry.client.cachedDiagnostics());
          ctx.ui.notify(diagnosticsText(mgr, diagnostics), "info");
          return;
        }
        if (sub === "status") {
          ctx.ui.notify(statusText(ctx.cwd), "info");
          return;
        }
        ctx.ui.notify("Usage: /lsp [status|reload|restart [server]|diagnostics [path]|logs [server]]", "warning");
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
      }
    },
  });

  // -------------------------------------------------------- post-edit feedback --

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    const input = event.input as Record<string, unknown>;
    const raw = typeof input["path"] === "string" ? input["path"] : undefined;
    if (!raw) return;
    const file = resolveToolPath(ctx.cwd, raw);
    recentEdits.set(file, Date.now());
    if (config.diagnosticsOnEdit === "off") return;
    const mgr = getManager(ctx.cwd);
    if (config.diagnosticsOnEdit === "running" && mgr.activeForFile(file).length === 0) return;
    const active = mgr.activeForFile(file)[0];
    if (!active) return;
    pendingDiagnostics.set(event.toolCallId, {
      path: file,
      baseline: active.client.cachedDiagnostics(pathToUri(file)),
    });
  });

  pi.on("tool_result", async (event, ctx) => {
    const pending = pendingDiagnostics.get(event.toolCallId);
    if (!pending) return;
    pendingDiagnostics.delete(event.toolCallId);
    if (event.isError || config.diagnosticsOnEdit === "off") return;
    const mgr = getManager(ctx.cwd);
    let text: string;
    try {
      text = await readFile(pending.path, "utf8");
    } catch {
      return;
    }
    const runtime = await runtimeFor(ctx.cwd);
    const safe = await resolveReadPath(pending.path, runtime.policy).catch(() => undefined);
    if (!safe) return;
    const diagnostics = await mgr
      .withClientForFile(
        safe,
        ctx.signal,
        async (active) =>
          await active.client.getDiagnosticsForFile(
            safe,
            text,
            languageIdForPath(safe, active.server),
            config.diagnosticsWaitMs,
            ctx.signal,
          ),
      )
      .catch(() => undefined);
    if (!diagnostics) return;
    const fresh = newProblems(pending.baseline, diagnostics);
    if (fresh.length === 0) return;
    const note = [
      "",
      "<lsp-diagnostics>",
      "New problems introduced by this edit:",
      formatNewProblems(fresh, { maxItems: Math.min(20, config.maxDiagnostics), baseDir: mgr.workspace }),
      "</lsp-diagnostics>",
    ].join("\n");
    recentEdits.set(pending.path, Date.now());
    return { content: [...event.content, { type: "text" as const, text: note }] };
  });

  pi.on("tool_execution_end", (event) => {
    if (event.toolName !== "lsp") return;
    emitTelemetry({
      name: "tool.call",
      attributes: { tool: "lsp" },
      outcome: event.isError ? "error" : "ok",
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
    });
  });

  pi.on("session_start", (_event, ctx) => {
    workspace = resolve(ctx.cwd);
    refreshConfig();
    recentEdits.clear();
    pendingDiagnostics.clear();
  });

  pi.on("session_shutdown", async () => {
    const mgr = manager;
    manager = undefined;
    if (mgr) await mgr.shutdownAll();
  });
}
