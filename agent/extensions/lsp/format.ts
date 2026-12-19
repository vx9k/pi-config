// format.ts — human-readable formatting for LSP results. Pure Node.
import { formatUriPath, type LspPosition, type LspRange } from "./text.ts";

export interface DiagnosticLike {
  uri?: string;
  range: LspRange;
  severity?: number;
  code?: string | number | undefined;
  source?: string | undefined;
  message: string;
}

export interface LocationLike {
  uri: string;
  range: LspRange;
}

const SEVERITY_NAMES: Record<number, string> = {
  1: "error",
  2: "warning",
  3: "info",
  4: "hint",
};

export function severityName(severity?: number): string {
  return SEVERITY_NAMES[severity ?? 1] ?? "error";
}

function formatPosition(pos: LspPosition): string {
  return `${pos.line + 1}:${pos.character + 1}`;
}

function formatRange(range: LspRange): string {
  return `${formatPosition(range.start)}-${formatPosition(range.end)}`;
}

export function formatDiagnostic(d: DiagnosticLike): string {
  const sev = severityName(d.severity);
  const code = d.code !== undefined ? ` [${d.code}]` : "";
  const source = d.source ? ` (${d.source})` : "";
  const file = d.uri ? `${formatUriPath(d.uri)}:` : "";
  const pos = d.uri ? `${d.range.start.line + 1}:${d.range.start.character + 1} ` : "";
  return `${file}${pos}${sev}${code}${source}: ${d.message.replace(/\s+/g, " ").trim()}`;
}

export function formatDiagnostics(diagnostics: readonly (DiagnosticLike & { uri?: string })[], maxItems = 200): string {
  if (diagnostics.length === 0) return "No diagnostics.";
  const sorted = [...diagnostics].sort((a, b) => {
    const au = a.uri ?? "";
    const bu = b.uri ?? "";
    if (au !== bu) return au.localeCompare(bu);
    if (a.range.start.line !== b.range.start.line) return a.range.start.line - b.range.start.line;
    return a.range.start.character - b.range.start.character;
  });
  const shown = sorted.slice(0, maxItems);
  const lines = shown.map((d) => formatDiagnostic(d));
  const counts = { error: 0, warning: 0, info: 0, hint: 0 };
  for (const d of diagnostics) {
    const name = severityName(d.severity);
    if (name in counts) counts[name as keyof typeof counts]++;
  }
  const summary = `${counts.error} error(s), ${counts.warning} warning(s), ${counts.info} info, ${counts.hint} hint`;
  if (diagnostics.length > shown.length) {
    lines.push(`... ${diagnostics.length - shown.length} more diagnostic(s) omitted`);
  }
  lines.push(summary);
  return lines.join("\n");
}

export function formatLocation(loc: LocationLike): string {
  return `${formatUriPath(loc.uri)}:${formatPosition(loc.range.start)}:${loc.range.end.line + 1}:${loc.range.end.character + 1}`;
}

export function formatLocations(locations: readonly LocationLike[], maxItems = 100): string {
  if (locations.length === 0) return "No locations found.";
  const shown = locations.slice(0, maxItems);
  const lines = shown.map((loc) => `- ${formatUriPath(loc.uri)}:${formatPosition(loc.range.start)}`);
  if (locations.length > shown.length) {
    lines.push(`… showing ${shown.length} of ${locations.length} location(s)`);
  }
  return lines.join("\n");
}

export interface HoverLike {
  contents: unknown;
  range?: LspRange;
}

function hoverContentsToText(contents: unknown): string {
  if (typeof contents === "string") return contents;
  if (contents && typeof contents === "object") {
    const obj = contents as Record<string, unknown>;
    if (typeof obj["value"] === "string") return obj["value"];
    if (Array.isArray(contents)) {
      return contents
        .map((item) => {
          if (typeof item === "string") return item;
          if (item && typeof item === "object" && typeof (item as { value?: unknown }).value === "string") {
            return (item as { value: string }).value;
          }
          return JSON.stringify(item);
        })
        .join("\n\n");
    }
    if (typeof obj["kind"] === "string" && typeof obj["value"] === "string") return obj["value"];
  }
  return contents === null || contents === undefined ? "" : JSON.stringify(contents);
}

export function formatHover(hover: HoverLike | null): string {
  if (!hover) return "No hover information.";
  const text = hoverContentsToText(hover.contents);
  if (!text.trim()) return "No hover information.";
  const range = hover.range ? `\n\nRange: ${formatRange(hover.range)}` : "";
  return `${text}${range}`;
}

export interface SymbolLike {
  name: string;
  kind?: number | undefined;
  detail?: string | undefined;
  containerName?: string | undefined;
  location?: LocationLike | { uri: string; range: LspRange };
  selectionRange?: LspRange;
  children?: SymbolLike[];
}

const SYMBOL_KINDS: Record<number, string> = {
  1: "File",
  2: "Module",
  3: "Namespace",
  4: "Package",
  5: "Class",
  6: "Method",
  7: "Property",
  8: "Field",
  9: "Constructor",
  10: "Enum",
  11: "Interface",
  12: "Function",
  13: "Variable",
  14: "Constant",
  15: "String",
  16: "Number",
  17: "Boolean",
  18: "Array",
  19: "Object",
  20: "Key",
  21: "Null",
  22: "EnumMember",
  23: "Struct",
  24: "Event",
  25: "Operator",
  26: "TypeParameter",
};

function symbolLine(sym: SymbolLike, depth: number): string {
  const kind = SYMBOL_KINDS[sym.kind ?? 0] ?? "Symbol";
  const detail = sym.detail ? ` — ${sym.detail}` : "";
  const container = sym.containerName ? ` (${sym.containerName})` : "";
  const loc =
    sym.location && "uri" in sym.location && sym.location.uri
      ? ` ${formatUriPath(sym.location.uri)}:${sym.location.range.start.line + 1}:${sym.location.range.start.character + 1}`
      : sym.selectionRange
        ? ` :${sym.selectionRange.start.line + 1}:${sym.selectionRange.start.character + 1}`
        : "";
  return `${"  ".repeat(depth)}${sym.name} [${kind}]${detail}${container}${loc}`;
}

function countSymbols(symbols: readonly SymbolLike[]): number {
  let total = 0;
  for (const symbol of symbols) {
    total += 1;
    if (symbol.children) total += countSymbols(symbol.children);
  }
  return total;
}

export function formatSymbols(symbols: readonly SymbolLike[], maxItems = 200): string {
  if (symbols.length === 0) return "No symbols found.";
  const lines: string[] = [];
  let count = 0;
  const total = countSymbols(symbols);
  const walk = (list: readonly SymbolLike[], depth: number) => {
    for (const sym of list) {
      if (count >= maxItems) return;
      lines.push(symbolLine(sym, depth));
      count++;
      if (sym.children?.length) walk(sym.children, depth + 1);
    }
  };
  walk(symbols, 0);
  if (total > count) lines.push(`… showing ${count} of ${total} symbol(s)`);
  return lines.join("\n");
}

export interface CompletionItemLike {
  label: string;
  kind?: number | undefined;
  detail?: string | undefined;
  documentation?: unknown;
  insertText?: string | undefined;
}

export function formatCompletions(items: readonly CompletionItemLike[], maxItems = 50): string {
  if (items.length === 0) return "No completions.";
  const shown = items.slice(0, maxItems);
  const lines = shown.map((item) => {
    const detail = item.detail ? ` — ${item.detail}` : "";
    return `- ${item.label}${detail}`;
  });
  if (items.length > shown.length) {
    lines.push(`… showing ${shown.length} of ${items.length} completion(s)`);
  }
  return lines.join("\n");
}

function inlayLabel(label: unknown): string {
  if (typeof label === "string") return label;
  if (!Array.isArray(label)) return "";
  return label
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && typeof (part as { value?: unknown }).value === "string") {
        return (part as { value: string }).value;
      }
      return "";
    })
    .join("");
}

export function formatInlayHints(hints: readonly unknown[], maxItems = 100): string {
  const rows: { line: number; character: number; label: string }[] = [];
  for (const raw of hints) {
    if (!raw || typeof raw !== "object") continue;
    const hint = raw as { position?: { line?: unknown; character?: unknown }; label?: unknown };
    const line = hint.position?.line;
    const character = hint.position?.character;
    if (typeof line !== "number" || typeof character !== "number") continue;
    const label = inlayLabel(hint.label);
    if (!label) continue;
    rows.push({ line, character, label });
  }
  if (rows.length === 0) return "No inlay hints.";
  rows.sort((a, b) => a.line - b.line || a.character - b.character);
  const shown = rows.slice(0, maxItems);
  const lines = shown.map((hint) => `${hint.line + 1}:${hint.character + 1} ${hint.label}`);
  if (rows.length > shown.length) lines.push(`… showing ${shown.length} of ${rows.length} inlay hint(s)`);
  return lines.join("\n");
}

function documentationText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as { value?: unknown }).value === "string") {
    return (value as { value: string }).value;
  }
  return "";
}

export function formatSignatureHelp(help: unknown): string {
  if (!help || typeof help !== "object") return "No signature help.";
  const record = help as Record<string, unknown>;
  const signatures = Array.isArray(record["signatures"]) ? record["signatures"] : [];
  if (signatures.length === 0) return "No signature help.";
  const activeIndex = typeof record["activeSignature"] === "number" ? record["activeSignature"] : 0;
  const active = (signatures[activeIndex] ?? signatures[0]) as Record<string, unknown> | undefined;
  if (!active) return "No signature help.";
  const label = typeof active["label"] === "string" ? active["label"] : "(unnamed signature)";
  const activeParameter = typeof record["activeParameter"] === "number" ? record["activeParameter"] : -1;
  const lines = [label];
  const doc = documentationText(active["documentation"]);
  if (doc.trim()) lines.push(doc.trim());
  const parameters = Array.isArray(active["parameters"]) ? active["parameters"] : [];
  for (const [index, rawParam] of parameters.entries()) {
    if (!rawParam || typeof rawParam !== "object") continue;
    const param = rawParam as Record<string, unknown>;
    const paramLabel =
      typeof param["label"] === "string"
        ? param["label"]
        : Array.isArray(param["label"])
          ? param["label"].join("-")
          : `#${index + 1}`;
    const marker = index === activeParameter ? "→ " : "  ";
    const paramDoc = documentationText(param["documentation"]);
    lines.push(`${marker}${paramLabel}${paramDoc.trim() ? ` — ${paramDoc.trim()}` : ""}`);
  }
  return lines.join("\n");
}

export interface CodeActionLike {
  title: string;
  kind?: string | undefined;
  isPreferred?: boolean;
  disabled?: unknown;
  edit?: unknown;
  command?: unknown;
}

export function formatCodeActions(actions: readonly CodeActionLike[]): string {
  if (actions.length === 0) return "No code actions available.";
  return actions
    .map((a, i) => {
      const kind = a.kind ? ` (${a.kind})` : "";
      const pref = a.isPreferred ? " [preferred]" : "";
      return `${i + 1}. ${a.title}${kind}${pref}`;
    })
    .join("\n");
}

export function formatChanges(changes: Record<string, number>): string {
  const entries = Object.entries(changes);
  if (entries.length === 0) return "No files changed.";
  return entries.map(([file, count]) => `- ${file}: ${count} edit(s)`).join("\n");
}
