import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LOCKED_IN_LABEL,
  formatCompactTokens,
  formatContextLabel,
  formatCost,
  formatCwd,
  formatLockedInStatus,
  formatModelLabel,
  formatRouteCompact,
  formatRouteLine,
  formatPipelineStage,
  routeSegments,
  formatThinking,
  compactToolResult,
  lockedInStreak,
} from "../format.ts";

test("compact token formatting", () => {
  assert.equal(formatCompactTokens(0), "0");
  assert.equal(formatCompactTokens(950), "950");
  assert.equal(formatCompactTokens(200_000), "200k");
  assert.equal(formatCompactTokens(1_048_576), "1M");
  assert.equal(formatCompactTokens(1_500_000), "1.5M");
});

test("cwd home shortening", () => {
  assert.equal(formatCwd("/home/tester/project", "/home/tester"), "~/project");
  assert.equal(formatCwd("/home/tester", "/home/tester"), "~");
  assert.equal(formatCwd("/tmp/x", "/home/tester"), "/tmp/x");
  assert.equal(formatCwd("/home/tester2/foo", "/home/tester"), "/home/tester2/foo");
});

test("cost formatting", () => {
  assert.equal(formatCost(0), "$0.000");
  assert.equal(formatCost(0.0004), "$0.0004");
  assert.equal(formatCost(0.0421), "$0.042");
  assert.equal(formatCost(1.2346), "$1.235");
});

test("context/model/thinking labels", () => {
  assert.equal(formatContextLabel(undefined), "ctx ?");
  assert.equal(formatContextLabel({ tokens: 42000, contextWindow: 200000, percent: 21 }), "ctx 21%/200k");
  assert.equal(formatContextLabel({ tokens: null, contextWindow: 1_000_000, percent: null }), "ctx ?/1M");
  assert.equal(formatModelLabel(undefined), "no model");
  assert.equal(formatModelLabel({ provider: "openrouter", id: "x" }), "openrouter/x");
  assert.equal(formatThinking("off"), "off");
  assert.equal(formatThinking("high"), "high");
});

test("locked-in status cycles streaks and keeps elapsed text", () => {
  assert.equal(lockedInStreak(0), "≫");
  assert.equal(lockedInStreak(1), "≫≫");
  assert.equal(lockedInStreak(3), "≫≫≫≫");
  assert.equal(lockedInStreak(4), "≫");
  assert.equal(lockedInStreak(-1), "≫≫≫≫");
  assert.equal(lockedInStreak(0, 3), "≫≫≫≫");
  assert.equal(lockedInStreak(3, 3), "≫≫≫≫≫≫");
  const status = formatLockedInStatus("0.4s", 2);
  assert.ok(status.includes("LOCKED IN"));
  assert.ok(status.includes("0.4s"));
  assert.ok(status.includes("≫≫≫"));
  assert.ok(LOCKED_IN_LABEL.includes("LOCKED THE HELL IN"));
  const detailed = formatLockedInStatus("1.2s", 0, { degree: 3, spark: "▁▃▇", activity: "48 tok/s" });
  assert.ok(detailed.includes("LOCKED THE FUCK IN"));
  assert.ok(detailed.includes("▁▃▇"));
  assert.ok(detailed.includes("48 tok/s"));
  assert.ok(detailed.includes("1.2s"));
});

// --- OpenRouter route display ------------------------------------------------

test("formatPipelineStage drops duplicated stage names", () => {
  assert.equal(formatPipelineStage("plugin:web-search"), "web-search");
  assert.equal(formatPipelineStage("context_compression:context-compression"), "context-compression");
  assert.equal(formatPipelineStage("server_tools:server_tools"), "server-tools");
  assert.equal(formatPipelineStage("guardrail:content-filter"), "content-filter");
  assert.equal(formatPipelineStage("guardrail"), "guardrail");
});

test("routeSegments describes the selected provider and pipeline", () => {
  assert.deepEqual(
    routeSegments({
      provider: "together",
      strategy: "fallback",
      attempt: 2,
      byok: true,
      region: "eu",
      cache: "HIT",
      pipeline: ["plugin:web-search"],
    }),
    [
      { text: "⇄ together", tone: "accent" },
      { text: "fallback", tone: "dim" },
      { text: "attempt 2", tone: "warning" },
      { text: "byok", tone: "muted" },
      { text: "eu", tone: "dim" },
      { text: "cache HIT", tone: "success" },
      { text: "web-search", tone: "dim" },
    ],
  );
});

test("routeSegments is empty without any routing information", () => {
  assert.deepEqual(routeSegments({ provider: null }), []);
  // `direct` is the default and adds no information.
  assert.deepEqual(routeSegments({ provider: null, strategy: "direct" }), []);
  // Strategy alone is still informative (no provider reported).
  assert.deepEqual(routeSegments({ provider: null, strategy: "auto" }), [
    { text: "⇄ auto", tone: "muted" },
  ]);
});

test("formatRouteLine joins segments; formatRouteCompact stays short", () => {
  assert.equal(
    formatRouteLine({ provider: "deepinfra", attempt: 1, cache: "MISS" }),
    "⇄ deepinfra · cache MISS",
  );
  assert.equal(formatRouteLine({ provider: null }), "");
  assert.equal(formatRouteCompact({ provider: "together" }), "⇄together");
  assert.equal(
    formatRouteCompact({ provider: "together", attempt: 3, cache: "HIT", pipeline: ["guardrail"] }),
    "⇄together#3·HIT·+",
  );
  assert.equal(formatRouteCompact({ provider: null }), "");
});

test("compact devtools result summaries", () => {
  assert.deepEqual(compactToolResult("checks", "== PASS test ==\n$ npm test\nok\n2/2 check(s) passed."), {
    summary: "2/2 check(s) passed.",
    totalLines: 4,
  });
  assert.equal(compactToolResult("diagnostics", "No diagnostics found.")?.summary, "No diagnostics found.");
  assert.equal(
    compactToolResult("review", "== Diff summary (working tree) ==\n2 file(s) changed, +4 -1\nDiff:\n...")?.summary,
    "== Diff summary (working tree) == · 2 file(s) changed, +4 -1",
  );
  assert.equal(compactToolResult("git", "whatever"), undefined);
});
