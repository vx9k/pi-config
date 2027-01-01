import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PRETTY_CONFIG, parsePrettyConfig } from "../config.ts";

test("pretty config defaults and partial merge", () => {
  assert.deepEqual(parsePrettyConfig(undefined), DEFAULT_PRETTY_CONFIG);
  const cfg = parsePrettyConfig({
    enabled: false,
    hideFooter: false,
    sidePanel: { width: 36, enabled: false, minTerminalWidth: 80, compactWriteEdit: false },
  });
  assert.equal(cfg.enabled, false);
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

test("showRoute defaults on and can be disabled", () => {
  assert.equal(DEFAULT_PRETTY_CONFIG.showRoute, true);
  assert.equal(parsePrettyConfig({}).showRoute, true);
  assert.equal(parsePrettyConfig({ showRoute: false }).showRoute, false);
  // Non-boolean values fall back to the default.
  assert.equal(parsePrettyConfig({ showRoute: "no" }).showRoute, true);
});

test("phaseColors defaults on and can be disabled", () => {
  assert.equal(DEFAULT_PRETTY_CONFIG.phaseColors, true);
  assert.equal(parsePrettyConfig({}).phaseColors, true);
  assert.equal(parsePrettyConfig({ phaseColors: false }).phaseColors, false);
  assert.equal(parsePrettyConfig({ phaseColors: "no" }).phaseColors, true);
});

test("legacy lockedIn/shimmer keys are ignored without changing the new config", () => {
  const cfg = parsePrettyConfig({ lockedIn: true, shimmer: true, titlebarSpinner: false });
  assert.equal(cfg.titlebarSpinner, false);
  assert.equal("lockedIn" in cfg, false);
  assert.equal("shimmer" in cfg, false);
});

test("terminal.vt defaults to auto and accepts off", () => {
  assert.equal(parsePrettyConfig(undefined).terminal.vt, "auto");
  assert.equal(parsePrettyConfig({ terminal: { vt: "off" } }).terminal.vt, "off");
  assert.equal(parsePrettyConfig({ terminal: { vt: "auto" } }).terminal.vt, "auto");
});

test("terminal.vt keeps a per-feature map and drops unknown or junk values", () => {
  assert.deepEqual(parsePrettyConfig({ terminal: { vt: { osc133: true, osc9_4: false } } }).terminal.vt, {
    osc133: true,
    osc9_4: false,
  });
  assert.deepEqual(parsePrettyConfig({ terminal: { vt: { osc133: "yes", nope: 1 } } }).terminal.vt, "auto");
  assert.deepEqual(parsePrettyConfig({ terminal: { vt: { kittyGraphics: false } } }).terminal.vt, {
    kittyGraphics: false,
  });
});
