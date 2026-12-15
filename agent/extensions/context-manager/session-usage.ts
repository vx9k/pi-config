// session-usage.ts — pure session token/cost/cache aggregation. No pi imports,
// so it is unit-testable with plain `node --test`.
//
// pi stores per-response usage on assistant messages and per-operation usage on
// `usage` entries (cache warming, extension subagents). Both carry
// input/output/cacheRead/cacheWrite token counts and a precomputed cost, so the
// cache economics can be reported without another API call.

export interface UsageCostLike {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
}

export interface UsageNumbers {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  cost?: UsageCostLike;
}

export interface UsageEntryLike {
  type?: string;
  message?: { role?: string; usage?: UsageNumbers; provider?: string; model?: string };
  usage?: UsageNumbers;
  provider?: string;
  model?: string;
}

export interface UsageTotals {
  /** Assistant messages (not `usage` entries) in the scanned branch. */
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  /** USD, from the precomputed `usage.cost` fields. */
  cost: number;
  costInput: number;
  costOutput: number;
  costCacheRead: number;
  costCacheWrite: number;
}

export interface ModelUsage {
  provider: string;
  model: string;
  totals: UsageTotals;
}

export interface UsageReport {
  totals: UsageTotals;
  byModel: ModelUsage[];
}

export function emptyTotals(): UsageTotals {
  return {
    requests: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0,
    costInput: 0,
    costOutput: 0,
    costCacheRead: 0,
    costCacheWrite: 0,
  };
}

function toNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function addUsage(totals: UsageTotals, usage: UsageNumbers): void {
  const cost = (usage.cost ?? {}) as UsageCostLike;
  totals.input += toNumber(usage.input);
  totals.output += toNumber(usage.output);
  totals.cacheRead += toNumber(usage.cacheRead);
  totals.cacheWrite += toNumber(usage.cacheWrite);
  totals.totalTokens += toNumber(usage.totalTokens);
  totals.cost += toNumber(cost.total);
  totals.costInput += toNumber(cost.input);
  totals.costOutput += toNumber(cost.output);
  totals.costCacheRead += toNumber(cost.cacheRead);
  totals.costCacheWrite += toNumber(cost.cacheWrite);
}

function usageOf(entry: UsageEntryLike): { usage: UsageNumbers; provider: string; model: string; isRequest: boolean } | null {
  if (entry.type === "usage") {
    if (!entry.usage) return null;
    return {
      usage: entry.usage,
      provider: entry.provider ?? "",
      model: entry.model ?? "",
      isRequest: false,
    };
  }
  const message = entry.message;
  if (!message || !message.usage) return null;
  return {
    usage: message.usage,
    provider: message.provider ?? "",
    model: message.model ?? "",
    isRequest: message.role === "assistant",
  };
}

/** Sum every usage record on the branch, overall and per provider/model. */
export function collectUsage(entries: UsageEntryLike[]): UsageReport {
  const totals = emptyTotals();
  const byModel = new Map<string, ModelUsage>();
  for (const entry of entries) {
    const found = usageOf(entry);
    if (!found) continue;
    addUsage(totals, found.usage);
    if (found.isRequest) totals.requests++;
    if (!found.model && !found.provider) continue;
    const key = `${found.provider}/${found.model}`;
    let bucket = byModel.get(key);
    if (!bucket) {
      bucket = { provider: found.provider, model: found.model, totals: emptyTotals() };
      byModel.set(key, bucket);
    }
    addUsage(bucket.totals, found.usage);
  }
  return { totals, byModel: [...byModel.values()] };
}

/** Prompt-side tokens: uncached input plus everything read from or written to cache. */
export function promptTokens(totals: UsageTotals): number {
  return totals.input + totals.cacheRead + totals.cacheWrite;
}

/** Share of prompt tokens served from the prompt cache, 0..1, or null. */
export function cacheReadShare(totals: UsageTotals): number | null {
  const prompt = promptTokens(totals);
  if (prompt <= 0) return null;
  return totals.cacheRead / prompt;
}

/** Tokens a request actually billed for, including cache writes. */
export function billedTokens(totals: UsageTotals): number {
  return totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
}

/**
 * USD saved by prompt caching: what the cache-read tokens would have cost at the
 * model's uncached input rate, minus what they were actually billed.
 * Null when the rate is unknown or nothing was read from cache.
 */
export function cacheSavings(totals: UsageTotals, inputRatePerMillion: number | null): number | null {
  if (inputRatePerMillion === null || totals.cacheRead <= 0) return null;
  const wouldHaveCost = (totals.cacheRead / 1_000_000) * inputRatePerMillion;
  return wouldHaveCost - totals.costCacheRead;
}

export interface CacheSummary {
  /** Share of prompt tokens read from cache, 0..1. */
  readShare: number | null;
  cacheRead: number;
  cacheWrite: number;
  promptTokens: number;
  /** Summed savings where a per-model input rate was known. */
  savedUsd: number | null;
}

/**
 * Cache summary for a report. `rateFor` resolves a model's uncached input price
 * (USD per million tokens); return null for models the caller cannot price.
 */
export function cacheSummary(
  report: UsageReport,
  rateFor: (provider: string, model: string) => number | null,
): CacheSummary {
  let saved = 0;
  let priced = false;
  for (const bucket of report.byModel) {
    const savedForModel = cacheSavings(bucket.totals, rateFor(bucket.provider, bucket.model));
    if (savedForModel === null) continue;
    saved += savedForModel;
    priced = true;
  }
  return {
    readShare: cacheReadShare(report.totals),
    cacheRead: report.totals.cacheRead,
    cacheWrite: report.totals.cacheWrite,
    promptTokens: promptTokens(report.totals),
    savedUsd: priced ? saved : null,
  };
}

// --- formatting -------------------------------------------------------------

/** 950 → "950", 15_400 → "15k", 1_500_000 → "1.5M". */
export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) {
    const m = Math.round((n / 1_000_000) * 10) / 10;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) {
    const k = Math.round((n / 1000) * 10) / 10;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}k`;
  }
  return String(Math.round(n));
}

/** USD with enough precision to read sub-cent cache savings. */
export function formatUsd(n: number): string {
  if (!Number.isFinite(n) || n === 0) return "$0.00";
  const abs = Math.abs(n);
  if (abs < 0.01) return `$${n.toFixed(4)}`;
  if (abs < 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

/** Cache effectiveness line, or null when the branch has no prompt tokens yet. */
export function formatCacheLine(summary: CacheSummary): string | null {
  if (summary.promptTokens <= 0) return null;
  const share = summary.readShare ?? 0;
  const parts = [`${Math.round(share * 100)}% of prompt tokens from cache`];
  if (summary.cacheRead > 0 || summary.cacheWrite > 0) {
    parts.push(
      `${formatTokenCount(summary.cacheRead)} read / ${formatTokenCount(summary.cacheWrite)} written`,
    );
  }
  if (summary.savedUsd !== null) parts.push(`saved ~${formatUsd(summary.savedUsd)}`);
  return `Cache: ${parts.join(" · ")}`;
}

/** Token/cost summary lines for /context. */
export function formatUsageLines(report: UsageReport, summary: CacheSummary): string[] {
  const { totals } = report;
  const lines: string[] = [];
  if (totals.requests === 0 && totals.totalTokens === 0) return lines;
  lines.push(
    `Tokens: ${totals.requests} requests · ${formatTokenCount(promptTokens(totals))} prompt · ` +
      `${formatTokenCount(totals.output)} output · ${formatTokenCount(billedTokens(totals))} billed`,
  );
  lines.push(
    `Cost: ${formatUsd(totals.cost)} total (input ${formatUsd(totals.costInput)}, ` +
      `output ${formatUsd(totals.costOutput)})`,
  );
  const cache = formatCacheLine(summary);
  if (cache) lines.push(cache);
  return lines;
}

