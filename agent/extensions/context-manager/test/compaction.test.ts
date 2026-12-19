import assert from "node:assert/strict";
import { test } from "node:test";
import {
  calculateCompactionPlan,
  calculateOutputReserve,
  evaluatePressure,
  formatCompactionPlan,
  planEscalation,
  projectedTokens,
  COMPACTION_INSTRUCTIONS,
} from "../compaction.ts";

test("thresholds scale by window with no fixed 48k reserve", () => {
  const small = calculateCompactionPlan({ mode: "auto", contextWindow: 32_000, maxOutputTokens: 4_096 });
  const medium = calculateCompactionPlan({ mode: "auto", contextWindow: 200_000, maxOutputTokens: 16_384 });
  const large = calculateCompactionPlan({ mode: "auto", contextWindow: 1_000_000, maxOutputTokens: 32_768 });
  assert.ok(small && medium && large);
  assert.ok(small.triggerTokens < medium.triggerTokens);
  assert.ok(medium.triggerTokens < large.triggerTokens);
  assert.notEqual(small.triggerTokens, 48_000);
  assert.notEqual(medium.triggerTokens, 48_000);
  assert.equal(large.windowClass, "large");
  assert.ok(large.triggerTokens <= 320 * 1_024, "large windows get a safety ceiling");
  assert.ok(large.outputReserve >= 32_768);
  assert.ok(small.outputReserve >= 4_096);
  assert.ok(large.targetTokens < large.triggerTokens);
  assert.ok(!formatCompactionPlan(small).includes("32k"));
});

test("output reserve follows declared max output but is clamped", () => {
  assert.equal(calculateOutputReserve(100_000, 20_000), 20_480);
  assert.equal(calculateOutputReserve(10_000, 1), 1_024);
  assert.equal(calculateOutputReserve(10_000, 8_000), 2_048);
  assert.equal(calculateOutputReserve(100_000, 90_000), 24_576);
});

test("modes shift trigger/target deterministically", () => {
  const base = { contextWindow: 200_000, maxOutputTokens: 16_384 };
  const aggressive = calculateCompactionPlan({ ...base, mode: "aggressive" });
  const auto = calculateCompactionPlan({ ...base, mode: "auto" });
  const conservative = calculateCompactionPlan({ ...base, mode: "conservative" });
  const off = calculateCompactionPlan({ ...base, mode: "off" });
  assert.ok(aggressive && auto && conservative && off);
  assert.ok(aggressive.triggerTokens < auto.triggerTokens);
  assert.ok(auto.triggerTokens < conservative.triggerTokens);
  assert.equal(off.triggerTokens, off.contextWindow);
  assert.equal(off.cooldownTurns, 0);
  assert.equal(
    calculateCompactionPlan({ ...base, mode: "auto" })?.triggerTokens,
    auto.triggerTokens,
    "deterministic",
  );
});

test("projected usage includes growth and respects cooldown", () => {
  const plan = calculateCompactionPlan({
    mode: "auto",
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    growthTokensPerTurn: 20_000,
  });
  assert.ok(plan);
  assert.equal(projectedTokens(plan.triggerTokens - 2_000, 2_000), plan.triggerTokens);
  const first = evaluatePressure({
    plan,
    usageTokens: plan.triggerTokens,
    turnIndex: 10,
    lastCompactionTurn: null,
  });
  assert.equal(first.triggered, true);
  const cooling = evaluatePressure({
    plan,
    usageTokens: plan.triggerTokens,
    turnIndex: 10,
    lastCompactionTurn: 9,
  });
  assert.equal(cooling.triggered, false);
  assert.equal(cooling.reason, "cooldown");
  assert.ok(cooling.cooldownRemaining > 0);
  const after = evaluatePressure({
    plan,
    usageTokens: plan.triggerTokens,
    turnIndex: 9 + plan.cooldownTurns,
    lastCompactionTurn: 9,
  });
  assert.equal(after.triggered, true);
});

test("escalation masks first and summarizes only when masking is insufficient", () => {
  const plan = calculateCompactionPlan({ mode: "auto", contextWindow: 200_000, maxOutputTokens: 16_384 });
  assert.ok(plan);
  const enough = planEscalation({ plan, projected: plan.triggerTokens + 10_000, maskableTokens: 40_000 });
  assert.equal(enough.action, "mask");
  assert.ok(enough.afterMaskTokens <= plan.summarizeAtTokens);
  const insufficient = planEscalation({ plan, projected: plan.triggerTokens + 10_000, maskableTokens: 1_000 });
  assert.equal(insufficient.action, "summarize");
  const below = planEscalation({ plan, projected: plan.triggerTokens - 1, maskableTokens: 10_000 });
  assert.equal(below.action, "none");
  const noMask = planEscalation({ plan, projected: plan.triggerTokens + 10_000, maskableTokens: 0 });
  assert.equal(noMask.action, "summarize");
});

test("summarizer instructions preserve prefix, active errors, and checkpoint rollback", () => {
  assert.match(COMPACTION_INSTRUCTIONS, /static system prompt/);
  assert.match(COMPACTION_INSTRUCTIONS, /tool schemas/);
  assert.match(COMPACTION_INSTRUCTIONS, /active todo/);
  assert.match(COMPACTION_INSTRUCTIONS, /tool errors/);
  assert.match(COMPACTION_INSTRUCTIONS, /file:line/);
});
