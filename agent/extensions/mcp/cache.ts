// cache.ts — in-memory TTL cache for cacheable MCP list/resource results.
//
// `ttlMs` and `cacheScope` come from the server (2026-07-28 `CacheableResult`).
// A zero/missing TTL means "always stale". Entries are scoped per connection,
// so `private` results are never shared across authorization contexts.

import { emitTelemetry, startTelemetrySpan } from "../shared/telemetry.ts";
import type { McpCacheHints } from "./protocol.ts";

interface Entry<V> {
  value: V;
  expiresAt: number;
  scope: "public" | "private";
}

export interface CacheStats {
  hits: number;
  misses: number;
  entries: number;
}

export class TtlCache<V> {
  private readonly entries = new Map<string, Entry<V>>();
  private readonly now: () => number;
  private hits = 0;
  private misses = 0;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  /** Returns a cached value if it is still fresh, otherwise undefined. */
  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      this.record("miss");
      return undefined;
    }
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      this.misses += 1;
      this.record("miss");
      return undefined;
    }
    this.hits += 1;
    this.record("hit", entry.scope);
    return entry.value;
  }

  /** Store a value. A non-positive TTL is not cached at all. */
  set(key: string, value: V, hints: McpCacheHints): void {
    if (hints.ttlMs <= 0) {
      this.entries.delete(key);
      return;
    }
    this.entries.set(key, {
      value,
      expiresAt: this.now() + hints.ttlMs,
      scope: hints.cacheScope,
    });
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  /** Drop every entry whose key starts with the prefix. */
  invalidatePrefix(prefix: string): number {
    let removed = 0;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
  }

  stats(): CacheStats {
    return { hits: this.hits, misses: this.misses, entries: this.entries.size };
  }

  private record(result: "hit" | "miss", scope?: "public" | "private"): void {
    emitTelemetry({
      name: "mcp.cache",
      attributes: { result, ...(scope ? { scope } : {}) },
    });
  }
}

/**
 * Run a producer through the cache. Concurrent callers for the same key share
 * one in-flight promise, so a burst of tool calls cannot fan out to N requests.
 */
export class CachedLoader<V> {
  private readonly cache: TtlCache<V>;
  private readonly inflight = new Map<string, Promise<V>>();

  constructor(cache: TtlCache<V>) {
    this.cache = cache;
  }

  stats(): CacheStats {
    return this.cache.stats();
  }

  invalidate(): void {
    this.cache.clear();
  }

  async load(key: string, producer: () => Promise<{ value: V; hints: McpCacheHints }>): Promise<V> {
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    const pending = this.inflight.get(key);
    if (pending) return await pending;
    const span = startTelemetrySpan("mcp.cache.load", { key });
    const promise = (async () => {
      try {
        const produced = await producer();
        this.cache.set(key, produced.value, produced.hints);
        span.end("ok");
        return produced.value;
      } catch (err) {
        span.end("error");
        throw err;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, promise);
    return await promise;
  }
}
