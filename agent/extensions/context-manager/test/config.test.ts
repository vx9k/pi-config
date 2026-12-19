import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CONFIG, parseConfig } from "../config.ts";

test("parseConfig returns defaults for missing input", () => {
  assert.deepEqual(parseConfig(undefined), DEFAULT_CONFIG);
  assert.deepEqual(parseConfig({}), DEFAULT_CONFIG);
});

test("parseConfig merges partial valid values", () => {
  const cfg = parseConfig({
    memory: { maxInjectedChars: 2000 },
    prune: { atPercent: 75, enabled: false },
  });
  assert.equal(cfg.memory.maxInjectedChars, 2000);
  assert.equal(cfg.memory.maxNoteChars, DEFAULT_CONFIG.memory.maxNoteChars);
  assert.equal(cfg.prune.atPercent, 75);
  assert.equal(cfg.prune.enabled, false);
  assert.equal(cfg.prune.minChars, DEFAULT_CONFIG.prune.minChars);
});

test("parseConfig falls back on invalid values", () => {
  const cfg = parseConfig({
    memory: { enabled: "yes", maxNoteChars: -5, maxNotesPerScope: 0 },
    prune: { atPercent: 150, keepRecentToolResults: -1, minChars: 1.5, maxPrunedChars: "big" },
  });
  assert.equal(cfg.memory.enabled, DEFAULT_CONFIG.memory.enabled);
  assert.equal(cfg.memory.maxNoteChars, DEFAULT_CONFIG.memory.maxNoteChars);
  assert.equal(cfg.memory.maxNotesPerScope, DEFAULT_CONFIG.memory.maxNotesPerScope);
  assert.equal(cfg.prune.atPercent, DEFAULT_CONFIG.prune.atPercent);
  assert.equal(cfg.prune.keepRecentToolResults, DEFAULT_CONFIG.prune.keepRecentToolResults);
  assert.equal(cfg.prune.minChars, DEFAULT_CONFIG.prune.minChars);
  assert.equal(cfg.prune.maxPrunedChars, DEFAULT_CONFIG.prune.maxPrunedChars);
});

test("autoCompact is the single toggle; legacy keys migrate with a warning", () => {
  const legacy = parseConfig({
    prune: { enabled: true, atPercent: 60, maxPerTurn: 6 },
    memory: { maxInjectedChars: 2000 },
  });
  assert.equal(legacy.autoCompact, "auto");
  assert.equal(legacy.memory.maxInjectedChars, 2000);
  assert.equal(legacy.warnings.length, 1);
  assert.match(legacy.warnings[0] ?? "", /legacy/);

  const explicit = parseConfig({
    autoCompact: "conservative",
    prune: { atPercent: 60 },
    memory: { maxInjectedChars: 2000 },
  });
  assert.equal(explicit.autoCompact, "conservative");
  assert.equal(explicit.memory.maxInjectedChars, 2000);
  assert.deepEqual(explicit.warnings, []);

  assert.equal(parseConfig({ autoCompact: "nonsense" }).autoCompact, "auto");
  assert.match(parseConfig({ autoCompact: "nonsense" }).warnings[0] ?? "", /autoCompact/);
});
