import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_TOOLS_CONFIG, parseToolsConfig } from "../config.ts";
import { chooseImplementation, detectBinaries, describeImplementation } from "../registry.ts";

test("parseToolsConfig: defaults for missing/invalid input", () => {
  assert.deepEqual(parseToolsConfig(undefined), DEFAULT_TOOLS_CONFIG);
  assert.deepEqual(parseToolsConfig({}), DEFAULT_TOOLS_CONFIG);
  assert.deepEqual(parseToolsConfig("nope"), DEFAULT_TOOLS_CONFIG);
});

test("parseToolsConfig: partial merge and clamping", () => {
  const cfg = parseToolsConfig({
    grep: { maxResults: 999_999, contextLines: 42, implementation: "external" },
    find: { maxResults: 0, fuzzyEngine: "fzf" },
    enabled: false,
  });
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.grep.maxResults, 10_000);
  assert.equal(cfg.grep.contextLines, 10);
  assert.equal(cfg.grep.implementation, "external");
  assert.equal(cfg.find.maxResults, 1);
  assert.equal(cfg.find.fuzzyEngine, "fzf");
  // Untouched fields keep defaults.
  assert.equal(cfg.grep.maxOutputKb, DEFAULT_TOOLS_CONFIG.grep.maxOutputKb);
  assert.equal(cfg.find.respectGitignore, true);
});

test("parseToolsConfig: unknown enum values fall back", () => {
  const cfg = parseToolsConfig({
    grep: { implementation: "ripgrep" },
    find: { fuzzyEngine: "skim" },
  });
  assert.equal(cfg.grep.implementation, "auto");
  assert.equal(cfg.find.fuzzyEngine, "auto");
});

test("detectBinaries reports absolute paths or null", () => {
  const found = detectBinaries((name) =>
    name === "rg" ? "/opt/tools/ripgrep/bin/rg" : name === "fd" ? "/opt/tools/fd/bin/fd" : undefined,
  );
  assert.deepEqual(found, { rg: "/opt/tools/ripgrep/bin/rg", fd: "/opt/tools/fd/bin/fd", fzf: null, eza: null });
  assert.deepEqual(
    detectBinaries(() => undefined),
    { rg: null, fd: null, fzf: null, eza: null },
  );
});

test("chooseImplementation: auto needs the binary, builtin never overrides", () => {
  assert.equal(chooseImplementation("auto", "/bin/rg"), "external");
  assert.equal(chooseImplementation("auto", null), "builtin");
  assert.equal(chooseImplementation("external", null), "external");
  assert.equal(chooseImplementation("builtin", "/bin/rg"), "builtin");
});

test("describeImplementation names the active backend", () => {
  const binaries = { rg: "/bin/rg", fd: "/bin/fd", fzf: null, eza: "/bin/eza" };
  assert.equal(describeImplementation("grep", "external", binaries), "external (/bin/rg)");
  assert.equal(describeImplementation("find", "external", binaries), "external (/bin/fd)");
  assert.match(describeImplementation("find", "builtin", binaries), /builtin/);
  assert.equal(describeImplementation("ls", "external", binaries), "external (/bin/eza)");
  assert.match(
    describeImplementation("grep", "external", { rg: null, fd: null, fzf: null, eza: null }),
    /not detected/,
  );
});
