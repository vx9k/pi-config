import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildCategories,
  configFileName,
  displayValue,
  getPathValue,
  parseSettingValue,
  setPathValue,
} from "../menu.ts";

test("categories cover core settings and all LSP presets", () => {
  const categories = buildCategories([]);
  const ids = new Set(categories.map((c) => c.id));
  for (const id of ["models", "interaction", "sandbox", "platform", "context", "pretty", "lsp", "devtools"]) {
    assert.ok(ids.has(id), `missing category ${id}`);
  }
  const sandbox = categories.find((c) => c.id === "sandbox");
  assert.ok(sandbox);
  assert.ok(sandbox.settings.some((s) => s.id === "sandbox.process.backend"));
  assert.ok(sandbox.settings.some((s) => s.id === "sandbox.process.graceMs"));
  assert.ok(sandbox.settings.some((s) => s.id === "sandbox.permissions.trustPrompt"));
  assert.ok(sandbox.settings.some((s) => s.id === "sandbox.windows.backend"));
  const platform = categories.find((c) => c.id === "platform");
  assert.ok(platform);
  assert.ok(platform.settings.some((s) => s.id === "platform.clipboard"));
  assert.equal(configFileName("platform"), "platform.json");
  const pretty = categories.find((c) => c.id === "pretty");
  assert.ok(pretty);
  assert.ok(pretty.settings.some((s) => s.id === "pretty.lockedIn"));
  const lsp = categories.find((c) => c.id === "lsp");
  assert.ok(lsp);
  assert.ok(lsp.settings.some((s) => s.id === "lsp.server.clangd"));
  assert.ok(lsp.settings.some((s) => s.id === "lsp.server.rust-analyzer"));
  assert.ok(lsp.settings.some((s) => s.id === "lsp.server.nix"));
  const mcp = buildCategories(["github"]).find((c) => c.id === "mcp");
  assert.equal(mcp?.settings[0]?.path.join("."), "mcpServers.github.enabled");
  assert.equal(configFileName("sandbox"), "sandbox.json");
  assert.equal(configFileName("platform"), "platform.json");
  assert.equal(configFileName("settings"), "settings.json");
});

test("dotted path get/set and value parsing/display", () => {
  const obj: Record<string, unknown> = {};
  setPathValue(obj, ["retry", "provider", "maxRetries"], 2);
  assert.deepEqual(obj, { retry: { provider: { maxRetries: 2 } } });
  assert.equal(getPathValue(obj, ["retry", "provider", "maxRetries"]), 2);
  assert.equal(getPathValue(obj, ["missing", "x"]), undefined);
  const categories = buildCategories([]);
  const models = categories.find((c) => c.id === "models");
  const def = models?.settings.find((s) => s.id === "settings.retry.enabled");
  assert.ok(def);
  assert.equal(displayValue(def, { settings: {} }), "true");
  assert.equal(displayValue(def, { settings: { retry: { enabled: false } } }), "false");
  assert.equal(parseSettingValue(def, "true"), true);
  assert.equal(parseSettingValue(def, "false"), false);
  const numDef = models?.settings.find((s) => s.id === "settings.retry.maxRetries");
  assert.ok(numDef);
  assert.equal(parseSettingValue(numDef, "5"), 5);
  assert.throws(() => parseSettingValue(numDef, "abc"), /Invalid number/);
});
