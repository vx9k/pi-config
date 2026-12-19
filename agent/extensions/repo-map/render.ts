// render.ts — token-bounded, deterministic signature skeleton.
//
// No bodies, no comments: one header line + signatures. The budget is a hard
// cap (estimated with chars/4) so the injected section stays small.

import type { RankedFile } from "./rank.ts";

export interface RenderOptions {
  tokenBudget: number;
  maxFiles?: number | undefined;
  /** Include a short imports line per file (default true). */
  includeImports?: boolean | undefined;
}

export interface RenderResult {
  text: string;
  estimatedTokens: number;
  files: number;
  symbols: number;
  truncated: boolean;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function signatureLine(signature: string): string {
  return signature.trim().replace(/\s+/g, " ").slice(0, 170);
}

/**
 * Render ranked files until the estimated token budget is reached. A file is
 * included only when its header fits; symbol lines are added in ranked order.
 */
export function renderRepoMap(ranked: readonly RankedFile[], options: RenderOptions): RenderResult {
  const budget = Math.max(50, options.tokenBudget);
  const maxFiles = Math.max(1, options.maxFiles ?? 80);
  const includeImports = options.includeImports !== false;
  const lines: string[] = ["Workspace-relative paths; signatures only (no bodies)."];
  let estimated = estimateTokens(lines[0] ?? "");
  let includedFiles = 0;
  let includedSymbols = 0;
  let truncated = false;

  for (const file of ranked) {
    if (!file.summary.symbols.some((symbol) => symbol.name !== "")) continue;
    if (includedFiles >= maxFiles) {
      truncated = true;
      break;
    }
    const header = file.summary.path;
    const imports =
      includeImports && file.summary.imports.length > 0
        ? `  imports: ${file.summary.imports.slice(0, 8).join(", ")}${file.summary.imports.length > 8 ? ", …" : ""}`
        : undefined;
    const headerCost = estimateTokens(`${header}\n${imports ?? ""}`);
    if (estimated + headerCost > budget) {
      truncated = true;
      break;
    }
    lines.push(header);
    estimated += estimateTokens(header);
    if (imports) {
      lines.push(imports);
      estimated += estimateTokens(imports);
    }
    includedFiles += 1;
    for (const { symbol } of file.symbols) {
      const line = `  ${signatureLine(symbol.signature)}`;
      const cost = estimateTokens(line);
      if (estimated + cost > budget) {
        truncated = true;
        break;
      }
      lines.push(line);
      estimated += cost;
      includedSymbols += 1;
    }
    if (truncated) break;
  }

  if (truncated || lines.length === 1) {
    const notice = truncated
      ? `… truncated to ${String(includedFiles)} file(s), ${String(includedSymbols)} symbol(s); use repo_map with focus_paths for more.`
      : "No supported source files found.";
    if (estimated + estimateTokens(notice) <= budget) {
      lines.push(notice);
      estimated += estimateTokens(notice);
    }
  }
  return {
    text: lines.join("\n"),
    estimatedTokens: estimated,
    files: includedFiles,
    symbols: includedSymbols,
    truncated,
  };
}
