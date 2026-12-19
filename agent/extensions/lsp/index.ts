// index.ts — pi LSP extension: sandboxed language servers with a compact tool.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  withFileMutationQueue,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createSandboxRuntime, findExecutable } from "../shared/sandbox.ts";
import { resolveReadPath, resolveWritePath } from "../sandbox/guard.ts";
import { isLspTextEdit, type LspTextEdit } from "./text.ts";
import { applyTextEdits, documentRange, pathToUri, toLspPosition, uriToPath } from "./text.ts";
import {
  formatCodeActions,
  formatCompletions,
  formatDiagnostics,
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
import {
  isWithinWorkspace,
  languageIdForPath,
  loadLspConfigResult,
  serverInstallHint,
  type LspConfig,
} from "./config.ts";
import { LspManager } from "./manager.ts";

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
        const edits = docEdit.edits
          .filter(isLspTextEdit)
          .map((e) => ({ range: e.range, newText: e.newText }));
        if (edits.length > 0) out.set(docEdit.textDocument.uri, edits);
      }
    }
  }
  return out;
}

async function applyWorkspaceEdit(
  edit: unknown,
  cwd: string,
  runtime: Awaited<ReturnType<typeof createSandboxRuntime>>,
): Promise<Record<string, number>> {
  const grouped = collectWorkspaceEdits(edit);
  if (grouped.size === 0) return {};
  // Validate every target before writing any file.
  const targets: { uri: string; path: string; edits: LspTextEdit[] }[] = [];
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

function normalizeSymbols(result: unknown): SymbolLike[] {
  if (!Array.isArray(result)) return [];
  const mapped: SymbolLike[] = [];
  for (const raw of result) {
    if (!raw || typeof raw !== "object") continue;
    const sym = raw as Record<string, unknown>;
    if (typeof sym["name"] !== "string") continue;
    const location = sym["location"] && typeof sym["location"] === "object" ? (sym["location"] as LocationLike) : undefined;
    const selectionRange =
      sym["selectionRange"] && typeof sym["selectionRange"] === "object"
        ? (sym["selectionRange"] as { start: { line: number; character: number }; end: { line: number; character: number } })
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

export default function (pi: ExtensionAPI) {
  const initial = loadLspConfigResult(getAgentDir());
  let config: LspConfig = initial.config;
  let configError: string | undefined = initial.error;
  let workspace = resolve(process.cwd());
  let manager: LspManager | undefined;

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

  const statusText = (cwd: string): string => {
    const mgr = getManager(cwd);
    refreshConfig();
    const lines: string[] = [];
    lines.push(`LSP: ${config.enabled ? "enabled" : "disabled"} · workspace ${mgr.workspace}`);
    if (configError) lines.push(`config error: ${configError}`);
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
      for (const client of active) {
        const count = client.client.cachedDiagnostics().length;
        lines.push(
          `- ${client.server.id} @ ${client.root}${client.client.info?.name ? ` (${client.client.info.name})` : ""} · ${count} diagnostic(s)`,
        );
      }
    } else {
      lines.push("Active servers: none");
    }
    return lines.join("\n");
  };

  const LspParams = Type.Object({
    action: StringEnum([
      "diagnostics",
      "hover",
      "definition",
      "references",
      "document_symbols",
      "workspace_symbols",
      "rename",
      "code_actions",
      "format",
      "completion",
      "inlay_hints",
      "signature_help",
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
    server: Type.Optional(Type.String({ description: "Explicit server id (workspace_symbols/restart/status)" })),
    includeDeclaration: Type.Optional(Type.Boolean({ description: "Include declaration in references (default true)" })),
    apply: Type.Optional(Type.Boolean({ description: "Apply format edits (default true)" })),
  });

  pi.registerTool({
    name: "lsp",
    label: "LSP",
    description:
      "Query a sandboxed language server for the workspace: diagnostics, hover, definition, references, symbols, rename, code actions, formatting, completion, inlay hints, signature help, restart, status.",
    promptSnippet: "Query LSP diagnostics, definitions, references, symbols, hover, rename, format",
    promptGuidelines: [
      "Use lsp diagnostics after edits to catch type/lint errors before finishing; use lsp definition/references to navigate instead of guessing.",
      "Use lsp rename for semantic renames (it validates and applies workspace edits atomically); use lsp inlay_hints or signature_help for server-specific type/signature information; use lsp status if a server is missing.",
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
          const all = active.flatMap((c) => c.client.cachedDiagnostics());
          return {
            content: [{ type: "text" as const, text: formatDiagnostics(all, 200) }],
            details: { action, diagnostics: all, count: all.length },
          };
        }
        const file = await allowedLspPath(cwd, params.path, runtime);
        const active = await mgr.ensureClientForFile(file, signal);
        const languageId = languageIdForPath(file, active.server);
        const text = await readFile(file, "utf8");
        const diagnostics = await active.client.getDiagnosticsForFile(
          file,
          text,
          languageId,
          config.diagnosticsWaitMs,
          signal,
        );
        return {
          content: [{ type: "text" as const, text: formatDiagnostics(diagnostics, 200) }],
          details: {
            action,
            server: active.server.id,
            root: active.root,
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
          sections.push(`[${server.id}]\n${formatSymbols(symbols, 100)}`);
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
      if (action === "format") {
        const active = await mgr.ensureClientForFile(file, signal);
        const edits = await active.client.formatting(file, languageIdForPath(file, active.server), 2, true, signal);
        if (edits.length === 0) {
          return {
            content: [{ type: "text" as const, text: "No formatting changes." }],
            details: { action, path: file, edits: [], changed: false },
          };
        }
        if (params.apply === false) {
          return {
            content: [{ type: "text" as const, text: `Formatting would apply ${edits.length} edit(s) to ${file}.` }],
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

      const active = await mgr.ensureClientForFile(file, signal);
      const languageId = languageIdForPath(file, active.server);
      const text = await readFile(file, "utf8");
      const position = toLspPosition(text, params.line, params.character);

      if (action === "inlay_hints") {
        const result = await active.client.inlayHints(file, documentRange(text), languageId, signal);
        const hints = Array.isArray(result) ? result : [];
        return {
          content: [{ type: "text" as const, text: formatInlayHints(hints) }],
          details: { action, server: active.server.id, hints },
        };
      }
      if (action === "signature_help") {
        const result = await active.client.signatureHelp(file, position, languageId, signal);
        return {
          content: [{ type: "text" as const, text: formatSignatureHelp(result) }],
          details: { action, server: active.server.id, signatureHelp: result },
        };
      }

      if (action === "hover") {
        const result = await active.client.hover(file, position, languageId, signal);
        return {
          content: [{ type: "text" as const, text: formatHover(result as HoverLike | null) }],
          details: { action, server: active.server.id, hover: result },
        };
      }
      if (action === "definition" || action === "references") {
        const locations =
          action === "definition"
            ? await active.client.definition(file, position, languageId, signal)
            : await active.client.references(file, position, languageId, params.includeDeclaration ?? true, signal);
        return {
          content: [{ type: "text" as const, text: formatLocations(locations) }],
          details: { action, server: active.server.id, locations },
        };
      }
      if (action === "document_symbols") {
        const result = await active.client.documentSymbols(file, languageId, signal);
        const symbols = normalizeSymbols(result);
        return {
          content: [{ type: "text" as const, text: formatSymbols(symbols) }],
          details: { action, server: active.server.id, symbols },
        };
      }
      if (action === "rename") {
        if (!params.newName) throw new Error("lsp rename requires newName.");
        const result = await active.client.rename(file, position, params.newName, languageId, signal);
        if (!result) {
          return {
            content: [{ type: "text" as const, text: "No rename edits returned." }],
            details: { action, changes: {} },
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
          details: { action, server: active.server.id, changes },
        };
      }
      if (action === "completion") {
        const result = await active.client.completion(file, position, languageId, signal);
        const items = normalizeCompletionItems(result);
        return {
          content: [{ type: "text" as const, text: formatCompletions(items) }],
          details: { action, server: active.server.id, items },
        };
      }
      if (action === "code_actions") {
        const endText = text;
        const endPos = toLspPosition(
          endText,
          params.endLine ?? params.line ?? 1,
          params.endCharacter ?? params.character ?? 1,
        );
        const startPos = position;
        const range = {
          start: startPos,
          end:
            endPos.line < startPos.line || (endPos.line === startPos.line && endPos.character < startPos.character)
              ? startPos
              : endPos,
        };
        const uri = pathToUri(file);
        const diagnostics = active.client.cachedDiagnostics(uri);
        const result = await active.client.codeActions(file, range, languageId, diagnostics, signal);
        const actions = Array.isArray(result)
          ? (result as ({ title?: unknown; kind?: unknown; isPreferred?: unknown } | null)[])
              .filter(
                (a): a is { title: string; kind?: unknown; isPreferred?: unknown } =>
                  a !== null && typeof a.title === "string",
              )
              .map((a) => ({
                title: a.title,
                kind: typeof a.kind === "string" ? a.kind : undefined,
                isPreferred: Boolean(a.isPreferred),
              }))
          : [];
        return {
          content: [{ type: "text" as const, text: formatCodeActions(actions) }],
          details: { action, server: active.server.id, actions },
        };
      }
      throw new Error(`Unsupported lsp action: ${action}`);
    },
  });

  pi.registerCommand("lsp", {
    description: "Manage sandboxed LSP servers: /lsp [status|reload|restart [server]]",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "status").toLowerCase();
      if (sub === "reload" || sub === "restart") {
        refreshConfig();
        const mgr = getManager(ctx.cwd);
        const closed = await mgr.shutdownServer(parts[1]);
        ctx.ui.notify(`LSP: reloaded config; closed ${closed} server instance(s).`, "info");
        return;
      }
      if (sub !== "status") {
        ctx.ui.notify("Usage: /lsp [status|reload|restart [server]]", "warning");
        return;
      }
      ctx.ui.notify(statusText(ctx.cwd), "info");
    },
  });

  pi.on("session_start", (_event, ctx) => {
    workspace = resolve(ctx.cwd);
    refreshConfig();
  });

  pi.on("session_shutdown", async () => {
    const mgr = manager;
    manager = undefined;
    if (mgr) await mgr.shutdownAll();
  });
}
