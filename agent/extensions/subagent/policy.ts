// policy.ts — read-only tool firewall for sub-agents.

const MUTATING = new Set([
  "write",
  "edit",
  "strict_edit",
  "bash",
  "powershell",
  "memory",
  "memory_write",
  "memory_link",
  "git",
  "gh",
  "checks",
  "review",
  "platform",
  "mcp",
]);

const READ_ONLY = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "repo_map",
  "lsp_read",
  "git_read",
  "gh_read",
  "memory_query",
]);

/** Mutating tools that must never be exposed to a sub-agent. */
export function isMutatingTool(name: string): boolean {
  return MUTATING.has(name) || name.startsWith("mcp__") || name.startsWith("memory_write");
}

/** Tools the sub-agent policy considers read-only. */
export function isReadOnlyTool(name: string): boolean {
  return READ_ONLY.has(name) && !isMutatingTool(name);
}

/**
 * Filter requested tools down to the read-only allowlist. Unknown names are
 * dropped; a config cannot widen the firewall accidentally.
 */
export function sanitizeTools(requested: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of requested) {
    const name = raw.trim();
    if (name === "" || !isReadOnlyTool(name)) continue;
    if (!out.includes(name)) out.push(name);
  }
  return out.sort();
}

/** The explicit `--tools` list; always includes read as a minimum. */
export function subagentToolList(requested: readonly string[]): string[] {
  const tools = sanitizeTools(requested);
  return tools.length === 0 ? ["read"] : tools;
}
