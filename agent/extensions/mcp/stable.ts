// stable.ts — deterministic ordering for tool declarations and JSON schemas.
//
// Provider prompt caches are keyed on the exact serialized request. A server
// that returns its tool list in a different order (or a schema whose keys move)
// would invalidate the cache on every turn, so everything the model sees is
// sorted by a stable key here. Pure and snapshot-testable.

/** Recursively sort object keys of a JSON value; array order is preserved. */
export function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => sortJsonValue(entry));
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) sorted[key] = sortJsonValue(record[key]);
  return sorted;
}

/** Serialize with sorted keys, for snapshots and cache keys. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

/** Stable cache key for a request (method + params), independent of key order. */
export function stableRequestKey(method: string, params: unknown): string {
  return `${method}:${stableStringify(params)}`;
}

export interface NamedEntry {
  name: string;
}

/**
 * Sort named entries (tools, resources, prompts) by name. Ties break on the
 * serialized entry so servers that reuse a name still produce a stable order.
 */
export function stableNamedOrder<T extends NamedEntry>(entries: readonly T[]): T[] {
  return [...entries].sort((a, b) => {
    const byName = a.name.localeCompare(b.name);
    if (byName !== 0) return byName;
    return stableStringify(a).localeCompare(stableStringify(b));
  });
}

/**
 * Pi tool name for a server tool: `mcp__<server>__<tool>`, with every run of
 * characters outside `[A-Za-z0-9_]` replaced by `_`. Callers add a short hash
 * when two different names collapse to the same identifier.
 */
export function mcpToolName(server: string, tool: string): string {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9_]+/g, "_");
  return `mcp__${clean(server)}__${clean(tool)}`;
}

/** Sort servers by name so connection order, status output and tools agree. */
export function stableServers<T>(servers: readonly T[], nameOf: (server: T) => string): T[] {
  return [...servers].sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
}
