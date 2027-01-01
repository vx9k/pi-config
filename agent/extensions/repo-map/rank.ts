// rank.ts — lightweight import-graph ranking (PageRank + reference weight).
//
// Pure: takes cached summaries and returns a deterministic ranking. Focus
// boosts come from the prompt, changed files, and recently edited paths.

import type { FileSummary } from "./cache.ts";
import type { ParsedSymbol } from "./symbols.ts";

export interface RankOptions {
  /** Workspace-relative changed files (git status). */
  changedFiles?: readonly string[];
  /** Workspace-relative recently edited files. */
  recentFiles?: readonly string[];
  /** Focus paths mentioned by the caller/prompt. */
  focusPaths?: readonly string[];
  /** Prompt text; identifiers/paths in it boost matching symbols. */
  focusText?: string | undefined;
  maxFiles?: number | undefined;
}

export interface RankedSymbol {
  symbol: ParsedSymbol;
  score: number;
}

export interface RankedFile {
  summary: FileSummary;
  score: number;
  symbols: RankedSymbol[];
}

function splitSpecifier(specifier: string): string {
  return specifier.replace(/^[a-z]+:/, "").split("#")[0] ?? specifier;
}

function candidatePaths(fromPath: string, specifier: string): string[] {
  const spec = splitSpecifier(specifier);
  if (spec === "" || spec.startsWith("@")) return [];
  if (!spec.startsWith(".")) {
    // Bare imports: try suffix matching against repo paths later.
    return [];
  }
  const base = fromPath.split("/").slice(0, -1);
  for (const part of spec.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") base.pop();
    else base.push(part);
  }
  const joined = base.join("/");
  const extensions = [
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".mts",
    ".cts",
    ".py",
    ".rs",
    ".go",
    ".c",
    ".h",
    ".cc",
    ".cpp",
    ".hpp",
    ".zig",
    ".nix",
    ".rb",
  ];
  return [
    joined,
    ...extensions.map((ext) => `${joined}${ext}`),
    ...extensions.map((ext) => `${joined}/index${ext}`),
    ...extensions.map((ext) => `${joined}/mod${ext}`),
  ];
}

function fuzzySpecifierSuffix(spec: string): string {
  return splitSpecifier(spec).replace(/^\.+/, "").toLowerCase();
}

function tokenizeFocus(text: string | undefined): Set<string> {
  const terms = new Set<string>();
  if (!text) return terms;
  for (const match of text.matchAll(/[A-Za-z_$][A-Za-z0-9_$./-]{2,}/g)) {
    const term = match[0].toLowerCase().replace(/\/+$/, "");
    terms.add(term);
    const base = term
      .split("/")
      .at(-1)
      ?.replace(/\.[a-z0-9]+$/, "");
    if (base && base.length >= 3) terms.add(base);
  }
  return terms;
}

function pathMatches(path: string, terms: ReadonlySet<string>): boolean {
  const lower = path.toLowerCase();
  for (const term of terms) {
    if (
      term.includes("/")
        ? lower.includes(term)
        : lower.split("/").some((part) => part === term || part.startsWith(term))
    ) {
      return true;
    }
  }
  return false;
}

export function resolveImports(files: ReadonlyMap<string, FileSummary>): Map<string, string[]> {
  const edges = new Map<string, string[]>();
  const allPaths = [...files.keys()].sort();
  for (const [path, summary] of files) {
    const targets: string[] = [];
    for (const specifier of summary.imports) {
      const candidates = candidatePaths(path, specifier);
      const match = candidates.find((candidate) => files.has(candidate));
      if (match) {
        targets.push(match);
        continue;
      }
      const suffix = fuzzySpecifierSuffix(specifier);
      if (suffix.length >= 4) {
        const fuzzy = allPaths.find((candidate) => candidate.toLowerCase().endsWith(suffix));
        if (fuzzy) targets.push(fuzzy);
      }
    }
    edges.set(path, [...new Set(targets)].sort());
  }
  return edges;
}

export function rankRepoMap(files: readonly FileSummary[], options: RankOptions = {}): RankedFile[] {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const edges = resolveImports(byPath);
  const paths = [...byPath.keys()].sort();
  const incoming = new Map(paths.map((path) => [path, 0]));
  for (const targets of edges.values()) {
    for (const target of targets) incoming.set(target, (incoming.get(target) ?? 0) + 1);
  }

  // PageRank over import edges.
  const damping = 0.85;
  let ranks = new Map(paths.map((path) => [path, 1 / Math.max(1, paths.length)]));
  for (let iteration = 0; iteration < 20; iteration += 1) {
    const next = new Map(paths.map((path) => [path, (1 - damping) / Math.max(1, paths.length)]));
    for (const [path, targets] of edges) {
      const current = ranks.get(path) ?? 0;
      if (targets.length === 0) {
        for (const candidate of paths)
          next.set(candidate, (next.get(candidate) ?? 0) + (damping * current) / paths.length);
        continue;
      }
      for (const target of targets) {
        next.set(target, (next.get(target) ?? 0) + (damping * current) / targets.length);
      }
    }
    ranks = next;
  }

  const changed = new Set(options.changedFiles ?? []);
  const recent = new Set(options.recentFiles ?? []);
  const focusPaths = new Set(options.focusPaths ?? []);
  const focusTerms = tokenizeFocus(options.focusText);

  const refCounts = new Map<string, number>();
  for (const file of files) {
    for (const [name, count] of Object.entries(file.refs)) {
      refCounts.set(name, (refCounts.get(name) ?? 0) + count);
    }
  }

  const ranked: RankedFile[] = files.map((summary) => {
    let score = (ranks.get(summary.path) ?? 0) * 100 + (incoming.get(summary.path) ?? 0) * 2;
    if (changed.has(summary.path)) score += 12;
    if (recent.has(summary.path)) score += 18;
    if (focusPaths.has(summary.path)) score += 30;
    if (focusTerms.size > 0 && pathMatches(summary.path, focusTerms)) score += 8;
    const symbols = summary.symbols
      .map((symbol) => {
        const name = symbol.name.toLowerCase();
        let symbolScore = score + Math.log2(1 + (refCounts.get(symbol.name) ?? 0)) * 0.6;
        if (symbol.exported) symbolScore += 0.4;
        if (focusTerms.has(name)) symbolScore += 10;
        if (symbol.container && focusTerms.has(symbol.container.toLowerCase())) symbolScore += 3;
        return { symbol, score: symbolScore };
      })
      .sort((a, b) => b.score - a.score || a.symbol.line - b.symbol.line || a.symbol.name.localeCompare(b.symbol.name));
    return { summary, score, symbols };
  });

  ranked.sort((a, b) => b.score - a.score || a.summary.path.localeCompare(b.summary.path));
  return options.maxFiles !== undefined ? ranked.slice(0, options.maxFiles) : ranked;
}
