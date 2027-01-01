// format.ts — compact, model-facing and user-facing text for MCP state.
// Pure: no pi imports, no I/O (tested directly).

import type { McpServerCapabilities } from "./protocol.ts";
import { EXT_TASKS } from "./protocol.ts";

export interface ServerStatus {
  name: string;
  transport: "stdio" | "http";
  source: "global" | "project" | "extension";
  configuredProtocol: "auto" | "2026-07-28" | "2025-11-25";
  status: "idle" | "connecting" | "connected" | "failed" | "closed";
  mode: string | undefined;
  serverName: string | undefined;
  serverVersion: string | undefined;
  toolCount: number;
  cacheHits: number;
  cacheMisses: number;
  error: string | undefined;
  exposure: string;
}

export function truncate(text: string, max: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length <= max ? normalized : `${normalized.slice(0, Math.max(0, max - 1))}…`;
}

/** One line per server for `/mcp status`, including the negotiated protocol. */
export function formatStatusLine(status: ServerStatus): string {
  const mode = status.status === "connected" ? ` · ${status.mode ?? "?"}` : "";
  const identity =
    status.serverName !== undefined
      ? ` · ${status.serverName}${status.serverVersion ? ` ${status.serverVersion}` : ""}`
      : "";
  const tools = status.toolCount > 0 ? ` · ${status.toolCount} tool(s)` : "";
  const cache =
    status.cacheHits + status.cacheMisses > 0
      ? ` · cache ${status.cacheHits}/${status.cacheHits + status.cacheMisses}`
      : "";
  const error = status.error ? `\n    error: ${truncate(status.error, 300)}` : "";
  return `- ${status.name} [${status.transport}/${status.source}] ${status.status}${mode}${identity}${tools}${cache} · ${status.exposure}${error}`;
}

export function formatStatus(
  statuses: readonly ServerStatus[],
  limits: {
    maxMrtrRounds: number;
    maxPages: number;
    idleTtlMs: number;
    spillThresholdBytes: number;
    cache: boolean;
  },
): string {
  if (statuses.length === 0) return "MCP: no servers configured (agent/mcp.json).";
  const lines = statuses.map(formatStatusLine);
  lines.push(
    `policy: ${statuses.length} server(s) · mrtr≤${limits.maxMrtrRounds} · pages≤${limits.maxPages} · ` +
      `idle ${Math.round(limits.idleTtlMs / 1000)}s · spill>${limits.spillThresholdBytes}B · cache ${limits.cache ? "on" : "off"}`,
  );
  return lines.join("\n");
}

/** Capability summary for `status`/diagnostics output. */
export function formatCapabilities(capabilities: McpServerCapabilities): string {
  const parts: string[] = [];
  if (capabilities.tools) parts.push(`tools${capabilities.tools.listChanged ? "+listChanged" : ""}`);
  if (capabilities.resources) {
    parts.push(
      `resources${capabilities.resources.subscribe ? "+subscribe" : ""}${capabilities.resources.listChanged ? "+listChanged" : ""}`,
    );
  }
  if (capabilities.prompts) parts.push(`prompts${capabilities.prompts.listChanged ? "+listChanged" : ""}`);
  if (capabilities.completions) parts.push("completions");
  if (capabilities.logging) parts.push("logging");
  if (capabilities.extensions && EXT_TASKS in capabilities.extensions) parts.push("tasks");
  return parts.length > 0 ? parts.join(", ") : "none";
}

export interface ToolRow {
  name: string;
  description: string | undefined;
  readOnly: boolean;
}

export function formatToolRows(rows: readonly ToolRow[], max = 60): string {
  if (rows.length === 0) return "No tools.";
  const shown = rows.slice(0, max);
  const lines = shown.map((row) => {
    const hint = row.readOnly ? " [read-only]" : "";
    const description = row.description ? ` — ${truncate(row.description, 100)}` : "";
    return `- ${row.name}${hint}${description}`;
  });
  if (rows.length > shown.length) lines.push(`… ${rows.length - shown.length} more tool(s)`);
  return lines.join("\n");
}

export interface ResourceRow {
  uri: string;
  name: string;
  mimeType: string | undefined;
  /** MCP App (`ui://`/HTML); saved to disk by default, never rendered inline. */
  app?: boolean | undefined;
}

export function formatResourceRows(rows: readonly ResourceRow[], max = 60): string {
  if (rows.length === 0) return "No resources.";
  const shown = rows.slice(0, max);
  const lines = shown.map((row) => {
    const mime = row.mimeType ? ` (${row.mimeType})` : "";
    const app = row.app ? "[app] " : "";
    return `- ${app}${row.uri}${mime}${row.name && row.name !== row.uri ? ` — ${truncate(row.name, 80)}` : ""}`;
  });
  if (rows.length > shown.length) lines.push(`… ${rows.length - shown.length} more resource(s)`);
  return lines.join("\n");
}

export function formatTemplateRows(rows: readonly { uriTemplate: string; name: string }[], max = 40): string {
  if (rows.length === 0) return "No resource templates.";
  const shown = rows.slice(0, max);
  const lines = shown.map((row) => `- ${row.uriTemplate}${row.name ? ` — ${truncate(row.name, 80)}` : ""}`);
  if (rows.length > shown.length) lines.push(`… ${rows.length - shown.length} more template(s)`);
  return lines.join("\n");
}

export function formatPromptRows(
  rows: readonly { name: string; description?: string | undefined }[],
  max = 40,
): string {
  if (rows.length === 0) return "No prompts.";
  const shown = rows.slice(0, max);
  const lines = shown.map((row) => `- ${row.name}${row.description ? ` — ${truncate(row.description, 100)}` : ""}`);
  if (rows.length > shown.length) lines.push(`… ${rows.length - shown.length} more prompt(s)`);
  return lines.join("\n");
}

/** Status-line text while a call reports progress. */
export function formatProgress(server: string, tool: string, progress: number, total: number | undefined): string {
  const pct = total && total > 0 ? Math.min(100, Math.round((progress / total) * 100)) : undefined;
  return `MCP ${server}/${tool} ${String(progress)}${total ? `/${total}` : ""}${pct !== undefined ? ` (${pct}%)` : ""}`;
}
