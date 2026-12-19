// format.ts — pure label formatting helpers for the pretty extension.

export interface UsageLike {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) {
    const m = Math.round((n / 1_000_000) * 10) / 10;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(Math.round(n));
}

export function formatCwd(cwd: string, home = process.env["HOME"]): string {
  if (home && (cwd === home || cwd.startsWith(`${home}/`))) {
    return `~${cwd.slice(home.length)}`;
  }
  return cwd;
}

export function formatContextLabel(usage: UsageLike | undefined | null): string {
  if (!usage) return "ctx ?";
  const window = formatCompactTokens(usage.contextWindow);
  const pct = usage.percent !== null ? `${Math.round(usage.percent)}%` : "?";
  return `ctx ${pct}/${window}`;
}

export interface CompactionLabelLike {
  mode: "off" | "auto" | "aggressive" | "conservative";
  triggerTokens?: number | undefined;
  targetTokens?: number | undefined;
}

/** Compact status-line label: mode and computed trigger → target. */
export function formatCompactionLabel(status: CompactionLabelLike | undefined): string | undefined {
  if (!status) return undefined;
  if (status.mode === "off") return "compact:off";
  if (status.triggerTokens === undefined) return `compact:${status.mode}`;
  const target = status.targetTokens !== undefined ? `→${formatCompactTokens(status.targetTokens)}` : "";
  return `compact:${status.mode} ${formatCompactTokens(status.triggerTokens)}${target}`;
}

export function formatThinking(level: string): string {
  return level === "off" ? "off" : level;
}

export interface CompactToolResult {
  summary: string;
  totalLines: number;
}

/** One-line summary for long devtools results; undefined for other tools. */
export function compactToolResult(toolName: string, text: string): CompactToolResult | undefined {
  if (toolName !== "checks" && toolName !== "diagnostics" && toolName !== "review") return undefined;
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  const raw =
    toolName === "review"
      ? lines.slice(0, 2).join(" · ")
      : (lines.at(-1) ?? "");
  const summary = raw.length > 160 ? `${raw.slice(0, 157)}...` : raw;
  return { summary, totalLines: lines.length };
}

export function formatCost(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.000";
  if (amount < 0.001) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(3)}`;
}

export function formatModelLabel(model: { provider: string; id: string } | undefined): string {
  return model ? `${model.provider}/${model.id}` : "no model";
}

import { lockedInPhrase, type LockInDegree } from "./metrics.ts";

export const LOCKED_IN_LABEL = lockedInPhrase(2);

export function lockedInStreak(frame: number, degree: LockInDegree = 0): string {
  const base = 1 + (((Math.trunc(frame) % 4) + 4) % 4);
  const len = Math.min(6, base + degree);
  return "≫".repeat(len);
}

export interface LockedInStatusDetails {
  degree?: LockInDegree;
  label?: string;
  activity?: string;
  spark?: string | undefined;
}

export function formatLockedInStatus(
  elapsed: string,
  frame: number,
  details: LockedInStatusDetails = {},
): string {
  const degree = details.degree ?? 0;
  const label = details.label ?? lockedInPhrase(degree);
  const parts = [`${label} ${lockedInStreak(frame, degree)}`];
  if (details.spark) parts.push(details.spark);
  if (details.activity) parts.push(details.activity);
  parts.push(elapsed);
  return parts.join(" · ");
}

// --- OpenRouter route display ------------------------------------------------

export type RouteTone = "accent" | "muted" | "dim" | "success" | "warning" | "error";

export interface RouteSegment {
  text: string;
  tone: RouteTone;
}

export interface RouteDisplayInput {
  provider: string | null;
  strategy?: string;
  attempt?: number;
  byok?: boolean;
  region?: string | null;
  cache?: "HIT" | "MISS" | null;
  pipeline?: string[];
}

/**
 * Shorten an `openrouter_metadata` pipeline stage to its specific name:
 * `plugin:web-search` → `web-search`,
 * `context_compression:context-compression` → `context-compression`.
 * The stage type is a category (`plugin`, `guardrail`, `server_tools`), so the
 * name distinguishes stages; a label without a name is kept as-is.
 */
export function formatPipelineStage(label: string): string {
  const colon = label.indexOf(":");
  if (colon <= 0 || colon === label.length - 1) return label;
  return label.slice(colon + 1).replace(/_/g, "-");
}

/** Route as coloured segments; empty when nothing is known yet. */
export function routeSegments(route: RouteDisplayInput): RouteSegment[] {
  const segments: RouteSegment[] = [];
  const head = route.provider ?? (route.strategy && route.strategy !== "direct" ? route.strategy : null);
  if (head) segments.push({ text: `⇄ ${head}`, tone: route.provider ? "accent" : "muted" });
  const strategy = route.strategy ?? "";
  if (route.provider && strategy && strategy !== "direct") {
    segments.push({ text: strategy, tone: "dim" });
  }
  const attempt = route.attempt ?? 0;
  if (attempt > 1) segments.push({ text: `attempt ${attempt}`, tone: "warning" });
  if (route.byok) segments.push({ text: "byok", tone: "muted" });
  if (route.region) segments.push({ text: route.region, tone: "dim" });
  if (route.cache === "HIT") segments.push({ text: "cache HIT", tone: "success" });
  if (route.cache === "MISS") segments.push({ text: "cache MISS", tone: "dim" });
  for (const stage of route.pipeline ?? []) {
    segments.push({ text: formatPipelineStage(stage), tone: "dim" });
  }
  return segments;
}

/** Plain-text route line for the sidebar footer. */
export function formatRouteLine(route: RouteDisplayInput): string {
  return routeSegments(route)
    .map((segment) => segment.text)
    .join(" · ");
}

/** Compact route marker for the editor's bottom border. */
export function formatRouteCompact(route: RouteDisplayInput): string {
  const head = route.provider ?? (route.strategy && route.strategy !== "direct" ? route.strategy : null);
  if (!head) return "";
  const attempt = route.attempt ?? 0;
  const parts = [`⇄${head}${attempt > 1 ? `#${attempt}` : ""}`];
  if (route.cache === "HIT") parts.push("HIT");
  if ((route.pipeline ?? []).length > 0) parts.push("+");
  return parts.join("·");
}

export interface TddLabelLike {
  phase: string;
  locked: number;
  attempts: number;
  maxAttempts: number;
  violations: number;
  active: boolean;
}

export function formatTddLabel(status: TddLabelLike | undefined): string | undefined {
  if (!status?.active) return undefined;
  const retry = status.attempts > 0 ? ` ${String(status.attempts)}/${String(status.maxAttempts)}` : "";
  const violations = status.violations > 0 ? `!${String(status.violations)}` : "";
  return `tdd:${status.phase}${retry} L${String(status.locked)}${violations}`;
}
