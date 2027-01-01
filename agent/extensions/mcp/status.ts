// status.ts — one-line footer indicator for the configured MCP servers.
//
// `ctx.ui.setStatus` renders plain text (pi's footer only sanitizes whitespace),
// so the colour has to come from the glyph itself: ◌ starting (reserved slot,
// no flash), 🟢 connected, 🟡 connecting, 🔴 failed, ⚪ known-good but
// disconnected (idle reap). Pure: no pi imports.

export type McpServerState = "starting" | "connecting" | "ready" | "error" | "idle";

export interface McpStatusEntry {
  name: string;
  state: McpServerState;
  /** Short reason shown for failures, e.g. "auth" or "network". */
  error?: string | undefined;
  /** Registered tool count, shown next to a connected server. */
  tools?: number | undefined;
}

const GLYPHS: Record<McpServerState, string> = {
  ready: "🟢",
  connecting: "🟡",
  starting: "◌",
  error: "🔴",
  idle: "⚪",
};

/**
 * `MCP 🟢 context7·2 · 🟢 github·118`, or `undefined` when nothing is configured
 * so the caller can clear the footer slot. The tool count is the proof that a
 * green server is actually usable: connected-with-zero-tools is `github·0`.
 */
export function formatMcpStatus(entries: readonly McpStatusEntry[]): string | undefined {
  if (entries.length === 0) return undefined;
  const parts = [...entries]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const glyph = GLYPHS[entry.state];
      const count = entry.tools !== undefined && entry.state !== "error" ? `·${String(entry.tools)}` : "";
      const suffix = entry.state === "error" && entry.error !== undefined ? ` (${entry.error})` : "";
      return `${glyph} ${entry.name}${count}${suffix}`;
    });
  return `MCP ${parts.join(" · ")}`;
}

/** Collapse a connection error into a word that fits the footer. */
export function classifyMcpError(detail: string): string {
  if (/\b401\b|unauthor|forbidden|\b403\b/i.test(detail)) return "auth";
  if (/timeout|timed out|ETIMEDOUT/i.test(detail)) return "timeout";
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|fetch failed|network/i.test(detail)) return "network";
  return "error";
}

/**
 * Footer state for a server. The tracked state can lag behind the connection
 * when it completes through a fast path (already-connected tool call, `/mcp
 * refresh`, `tools/list_changed`) that never marks the server ready — which
 * left the footer on 🟡 with a live connection and a full tool list.
 */
export function effectiveMcpState(state: McpServerState, connected: boolean): McpServerState {
  return state === "connecting" && connected ? "ready" : state;
}
