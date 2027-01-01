import assert from "node:assert/strict";
import { test } from "node:test";
import {
  billedTokens,
  cacheReadShare,
  cacheSavings,
  cacheSummary,
  collectUsage,
  emptyTotals,
  formatCacheLine,
  formatTokenCount,
  formatUsageLines,
  formatUsd,
  promptTokens,
  type UsageEntryLike,
} from "../session-usage.ts";

function assistant(
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  provider = "openrouter",
  model = "deepseek/deepseek-flash-latest",
): UsageEntryLike {
  return {
    type: "message",
    message: {
      role: "assistant",
      provider,
      model,
      usage: {
        input,
        output,
        cacheRead,
        cacheWrite,
        totalTokens: input + output + cacheRead + cacheWrite,
        cost: {
          input: input / 1_000_000,
          output: (output / 1_000_000) * 2,
          cacheRead: (cacheRead / 1_000_000) * 0.1,
          cacheWrite: (cacheWrite / 1_000_000) * 1.25,
          total: input / 1_000_000 + (output / 1_000_000) * 2,
        },
      },
    },
  };
}

test("collectUsage sums assistant usage and per-model buckets", () => {
  const report = collectUsage([
    assistant(1000, 100, 0, 0),
    assistant(500, 50, 2000, 100),
    // Non-assistant messages (tool results) carry no usage.
    { type: "message", message: { role: "toolResult" } },
    // Usage entries (cache warming) count toward tokens/cost, not requests.
    {
      type: "usage",
      provider: "openrouter",
      model: "deepseek/deepseek-flash-latest",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 50000,
        cacheWrite: 0,
        totalTokens: 50000,
        cost: { cacheRead: 0.005, total: 0.005 },
      },
    },
  ]);
  assert.equal(report.totals.requests, 2);
  assert.equal(report.totals.input, 1500);
  assert.equal(report.totals.output, 150);
  assert.equal(report.totals.cacheRead, 52000);
  assert.equal(report.totals.cacheWrite, 100);
  assert.equal(report.byModel.length, 1);
  assert.equal(report.byModel[0]?.totals.cacheRead, 52000);
  assert.ok(Math.abs(report.totals.cost - (0.0015 + 0.0003 + 0.005)) < 1e-9);
});

test("collectUsage keeps models apart and ignores empty usage", () => {
  const report = collectUsage([
    assistant(100, 10, 0, 0, "openrouter", "a/one"),
    assistant(200, 20, 0, 0, "openrouter", "b/two"),
    { type: "message", message: { role: "assistant", usage: undefined } },
  ]);
  assert.deepEqual(report.byModel.map((bucket) => `${bucket.provider}/${bucket.model}`).sort(), [
    "openrouter/a/one",
    "openrouter/b/two",
  ]);
  assert.equal(report.totals.requests, 2);
  assert.equal(collectUsage([]).totals.requests, 0);
  assert.deepEqual(collectUsage([]).totals, emptyTotals());
});

test("prompt/cache/billed token math", () => {
  const totals = { ...emptyTotals(), input: 1000, output: 100, cacheRead: 3000, cacheWrite: 1000 };
  assert.equal(promptTokens(totals), 5000);
  assert.equal(cacheReadShare(totals), 0.6);
  assert.equal(billedTokens(totals), 5100);
  assert.equal(cacheReadShare(emptyTotals()), null);
});

test("cacheSavings compares cache reads against the uncached input rate", () => {
  const totals = {
    ...emptyTotals(),
    cacheRead: 1_000_000,
    costCacheRead: 0.1,
  };
  // At $1/M uncached input, 1M cached tokens would have cost $1 and did cost $0.10.
  assert.ok(Math.abs((cacheSavings(totals, 1) ?? 0) - 0.9) < 1e-9);
  // Unknown rate or no cache reads: nothing to claim.
  assert.equal(cacheSavings(totals, null), null);
  assert.equal(cacheSavings({ ...totals, cacheRead: 0 }, 1), null);
});

test("cacheSummary aggregates priced models only", () => {
  const report = collectUsage([
    assistant(1000, 100, 1000, 0, "openrouter", "priced/model"),
    assistant(1000, 100, 1000, 0, "openrouter", "unpriced/model"),
  ]);
  const summary = cacheSummary(report, (provider, model) =>
    provider === "openrouter" && model === "priced/model" ? 2 : null,
  );
  assert.equal(summary.readShare, 0.5);
  assert.equal(summary.cacheRead, 2000);
  assert.equal(summary.promptTokens, 4000);
  // 1000 priced tokens: $2/M would have cost $0.002, actually billed $0.0001.
  assert.ok(Math.abs((summary.savedUsd ?? 0) - (0.002 - 0.0001)) < 1e-9);

  // No priced models: savings are unknown, not zero.
  const unknown = cacheSummary(report, () => null);
  assert.equal(unknown.savedUsd, null);
  assert.equal(unknown.readShare, 0.5);
});

test("token and USD formatting", () => {
  assert.equal(formatTokenCount(0), "0");
  assert.equal(formatTokenCount(950), "950");
  assert.equal(formatTokenCount(15_400), "15k");
  assert.equal(formatTokenCount(1_500_000), "1.5M");
  assert.equal(formatUsd(0), "$0.00");
  assert.equal(formatUsd(0.0019), "$0.0019");
  assert.equal(formatUsd(0.42), "$0.420");
  assert.equal(formatUsd(12.3), "$12.30");
});

test("formatCacheLine reports share, traffic and savings", () => {
  assert.equal(
    formatCacheLine({
      readShare: 0.68,
      cacheRead: 1_200_000,
      cacheWrite: 340_000,
      promptTokens: 2_200_000,
      savedUsd: 0.42,
    }),
    "Cache: 68% of prompt tokens from cache · 1.2M read / 340k written · saved ~$0.420",
  );
  // Unpriced models: share only, savings omitted.
  assert.equal(
    formatCacheLine({ readShare: 0.5, cacheRead: 1000, cacheWrite: 0, promptTokens: 2000, savedUsd: null }),
    "Cache: 50% of prompt tokens from cache · 1k read / 0 written",
  );
  // Empty branch: no line at all.
  assert.equal(
    formatCacheLine({ readShare: null, cacheRead: 0, cacheWrite: 0, promptTokens: 0, savedUsd: null }),
    null,
  );
});

test("formatUsageLines omits the block for an empty branch", () => {
  const empty = cacheSummary(collectUsage([]), () => null);
  assert.deepEqual(formatUsageLines(collectUsage([]), empty), []);

  const report = collectUsage([assistant(1000, 100, 1000, 0)]);
  const summary = cacheSummary(report, () => 2);
  const lines = formatUsageLines(report, summary);
  assert.equal(lines.length, 3);
  assert.match(lines[0] ?? "", /^Tokens: 1 requests · 2k prompt · 100 output · 2\.1k billed$/);
  assert.match(lines[1] ?? "", /^Cost: /);
  assert.match(lines[2] ?? "", /^Cache: 50% of prompt tokens from cache/);
});
