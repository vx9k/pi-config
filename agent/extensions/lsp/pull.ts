// pull.ts — LSP 3.17 pull diagnostics (`textDocument/diagnostic`).
//
// Servers that support pull diagnostics return a report per document
// (`full` with items, or `unchanged` with a result id) plus related documents.
// Pull is preferred when advertised; push (`publishDiagnostics`) remains
// supported for servers and for workspace-wide updates.

export interface PullRelatedReport {
  uri: string;
  kind: "full" | "unchanged";
  items: unknown[];
  resultId?: string | undefined;
}

export interface PullReport {
  kind: "full" | "unchanged";
  items: unknown[];
  resultId?: string | undefined;
  related: PullRelatedReport[];
}

/** Whether the server advertises `textDocument/diagnostic` support. */
export function supportsPullDiagnostics(capabilities: Record<string, unknown>): boolean {
  const provider = capabilities["diagnosticProvider"];
  return provider !== undefined && provider !== null && typeof provider === "object";
}

function parseItems(value: unknown): { kind: "full" | "unchanged"; items: unknown[]; resultId?: string } | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const kind = record["kind"];
  const resultId = typeof record["resultId"] === "string" ? record["resultId"] : undefined;
  if (kind === "unchanged") return { kind, items: [], ...(resultId !== undefined ? { resultId } : {}) };
  if (kind !== "full") return undefined;
  const items = Array.isArray(record["items"]) ? record["items"] : [];
  return { kind, items, ...(resultId !== undefined ? { resultId } : {}) };
}

/** Parse a `textDocument/diagnostic` result. */
export function parsePullReport(value: unknown): PullReport | undefined {
  const main = parseItems(value);
  if (!main) return undefined;
  const related: PullRelatedReport[] = [];
  if (value !== null && typeof value === "object") {
    const docs = (value as Record<string, unknown>)["relatedDocuments"];
    if (docs !== null && typeof docs === "object" && !Array.isArray(docs)) {
      for (const [uri, report] of Object.entries(docs as Record<string, unknown>)) {
        const parsed = parseItems(report);
        if (!parsed) continue;
        related.push({ uri, ...parsed });
      }
    }
  }
  return {
    kind: main.kind,
    items: main.items,
    ...(main.resultId !== undefined ? { resultId: main.resultId } : {}),
    related,
  };
}
