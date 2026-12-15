import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatCompactTokens,
  formatContextLabel,
  formatCost,
  formatCwd,
  formatModelLabel,
  formatThinking,
} from "../format.ts";

test("compact token formatting", () => {
  assert.equal(formatCompactTokens(0), "0");
  assert.equal(formatCompactTokens(950), "950");
  assert.equal(formatCompactTokens(200_000), "200k");
  assert.equal(formatCompactTokens(1_048_576), "1M");
  assert.equal(formatCompactTokens(1_500_000), "1.5M");
});

test("cwd home shortening", () => {
  assert.equal(formatCwd("/home/vx/project", "/home/vx"), "~/project");
  assert.equal(formatCwd("/home/vx", "/home/vx"), "~");
  assert.equal(formatCwd("/tmp/x", "/home/vx"), "/tmp/x");
  assert.equal(formatCwd("/home/vx2/foo", "/home/vx"), "/home/vx2/foo");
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
