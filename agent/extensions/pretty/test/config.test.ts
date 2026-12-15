import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PRETTY_CONFIG, parsePrettyConfig } from "../config.ts";

test("pretty config defaults and partial merge", () => {
  assert.deepEqual(parsePrettyConfig(undefined), DEFAULT_PRETTY_CONFIG);
  const cfg = parsePrettyConfig({
    enabled: false,
    shimmer: "nope",
    hideFooter: false,
    sidePanel: { width: 36, enabled: false, minTerminalWidth: 80, compactWriteEdit: false },
  });
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.shimmer, DEFAULT_PRETTY_CONFIG.shimmer);
  assert.equal(cfg.hideFooter, false);
  assert.equal(cfg.titlebarSpinner, DEFAULT_PRETTY_CONFIG.titlebarSpinner);
  assert.equal(cfg.sidePanel.width, 36);
  assert.equal(cfg.sidePanel.enabled, false);
  assert.equal(cfg.sidePanel.minTerminalWidth, 80);
  assert.equal(cfg.sidePanel.compactWriteEdit, false);

  const invalid = parsePrettyConfig({ sidePanel: { width: 2, minTerminalWidth: 1 } });
  assert.equal(invalid.sidePanel.width, DEFAULT_PRETTY_CONFIG.sidePanel.width);
  assert.equal(invalid.sidePanel.minTerminalWidth, DEFAULT_PRETTY_CONFIG.sidePanel.minTerminalWidth);
});
