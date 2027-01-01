// pagination.ts — cursor pagination with loop detection and a page cap.
//
// MCP list endpoints (`tools/list`, `resources/list`,
// `resources/templates/list`, `prompts/list`) return `nextCursor`. A buggy or
// hostile server can return the same cursor forever; this collector aborts on
// a repeated cursor and on a page-count cap instead of looping or growing
// memory without bound.

import type { McpCacheHints } from "./protocol.ts";

export interface Page<T> {
  items: T[];
  nextCursor?: string | undefined;
  hints?: McpCacheHints | undefined;
}

export type PaginationFailure = "duplicate_cursor" | "max_pages";

export class PaginationError extends Error {
  readonly reason: PaginationFailure;
  readonly pages: number;
  readonly items: number;

  constructor(reason: PaginationFailure, pages: number, items: number) {
    super(
      reason === "duplicate_cursor"
        ? `server repeated a pagination cursor after ${pages} page(s)`
        : `pagination stopped after the ${pages}-page guard`,
    );
    this.name = "PaginationError";
    this.reason = reason;
    this.pages = pages;
    this.items = items;
  }
}

export interface PageCollectorOptions {
  /** Hard cap on pages (default 50). */
  maxPages?: number | undefined;
  /** Stop after this many collected items (default: unlimited). */
  maxItems?: number | undefined;
}

export interface CollectedPages<T> {
  items: T[];
  pages: number;
  /** True when collection stopped at `maxItems`, not because the server ran out. */
  truncated: boolean;
  hints: McpCacheHints | undefined;
}

/**
 * Collect every page of a cursor-paginated endpoint. The first `hints` value
 * wins (all pages of one logical list share a TTL in practice).
 */
export async function collectPages<T>(
  fetchPage: (cursor: string | undefined) => Promise<Page<T>>,
  options: PageCollectorOptions = {},
): Promise<CollectedPages<T>> {
  const maxPages = Math.max(1, options.maxPages ?? 50);
  const maxItems = options.maxItems;
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  let hints: McpCacheHints | undefined;
  while (true) {
    const page = await fetchPage(cursor);
    pages += 1;
    items.push(...page.items);
    hints ??= page.hints;
    if (maxItems !== undefined && items.length >= maxItems) {
      return { items: items.slice(0, maxItems), pages, truncated: true, hints };
    }
    const next = page.nextCursor;
    if (next === undefined || next === "") {
      return { items, pages, truncated: false, hints };
    }
    if (seen.has(next)) throw new PaginationError("duplicate_cursor", pages, items.length);
    seen.add(next);
    if (pages >= maxPages) throw new PaginationError("max_pages", pages, items.length);
    cursor = next;
  }
}
