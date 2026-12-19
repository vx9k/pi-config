import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { detectPlatform } from "../../shared/platform.ts";
import {
  DEFAULT_LSP_SERVERS,
  clangdCompileCommandsArgs,
  findRoot,
  isWithinWorkspace,
  languageIdForPath,
  loadLspConfigResult,
  parseLspConfig,
  serverForPath,
  serverInstallHint,
} from "../config.ts";

test("default presets cover the supported languages", () => {
  const config = parseLspConfig(undefined);
  assert.equal(config.enabled, true);
  assert.equal(config.servers.length, DEFAULT_LSP_SERVERS.length);
  const ids = new Set(config.servers.map((s) => s.id));
  for (const id of [
    "clangd",
    "rust-analyzer",
    "python",
    "typescript",
    "css",
    "html",
    "markdown",
    "bash",
    "nix",
    "zig",
  ]) {
    assert.ok(ids.has(id), `missing preset ${id}`);
  }
  assert.equal(serverForPath(config, "/p/a.cpp")?.id, "clangd");
  assert.equal(serverForPath(config, "/p/a.rs")?.id, "rust-analyzer");
  assert.equal(serverForPath(config, "/p/a.zig")?.id, "zig");
  assert.equal(serverForPath(config, "/p/build.zig.zon")?.id, "zig");
  assert.equal(serverForPath(config, "/p/a.py")?.id, "python");
  assert.equal(serverForPath(config, "/p/a.tsx")?.id, "typescript");
  assert.equal(serverForPath(config, "/p/a.js")?.id, "typescript");
  assert.equal(serverForPath(config, "/p/a.css")?.id, "css");
  assert.equal(serverForPath(config, "/p/a.html")?.id, "html");
  assert.equal(serverForPath(config, "/p/a.md")?.id, "markdown");
  assert.equal(serverForPath(config, "/p/a.sh")?.id, "bash");
  assert.equal(serverForPath(config, "/p/a.nix")?.id, "nix");
  const clangd = config.servers.find((s) => s.id === "clangd");
  assert.ok(clangd);
  assert.ok(clangd.args.includes("--background-index"));
  assert.ok(clangd.args.includes("--clang-tidy"));
  assert.ok(clangd.args.includes("--enable-config"));
});

test("config overrides and custom servers", () => {
  const config = parseLspConfig({
    enabled: true,
    timeoutSec: 5,
    servers: {
      clangd: { args: ["--compile-commands-dir=build"], enabled: false },
      custom: { language: "custom", extensions: ["foo"], command: "/bin/foo", args: ["--stdio"], sandbox: false },
    },
  });
  const clangd = config.servers.find((s) => s.id === "clangd");
  assert.equal(clangd?.enabled, false);
  assert.deepEqual(clangd.args, ["--compile-commands-dir=build"]);
  assert.equal(config.timeoutSec, 5);
  const custom = config.servers.find((s) => s.id === "custom");
  assert.equal(custom?.command, "/bin/foo");
  assert.deepEqual(custom.extensions, [".foo"]);
  assert.equal(custom.sandbox, false);
  assert.equal(serverForPath(config, "/p/x.foo")?.id, "custom");
});

test("autoDiscover false uses only explicitly configured servers", () => {
  const explicit = parseLspConfig({
    autoDiscover: false,
    servers: { python: { command: "basedpyright-langserver" } },
  });
  assert.equal(explicit.servers.length, 1);
  assert.equal(explicit.servers[0]?.id, "python");
  assert.equal(explicit.servers[0].command, "basedpyright-langserver");
  assert.equal(explicit.servers[0].language, "python");
  assert.equal(serverForPath(explicit, "/p/a.ts"), undefined);
  assert.equal(serverForPath(explicit, "/p/a.py")?.id, "python");
  assert.equal(parseLspConfig({ autoDiscover: false }).servers.length, 0);
});

test("missing preset servers expose install hints", () => {
  const linux = detectPlatform({ platform: "linux", env: { HOME: "/home/tester" } });
  const mac = detectPlatform({ platform: "darwin", env: { HOME: "/Users/tester" } });
  const win = detectPlatform({ platform: "win32", env: { USERPROFILE: "C:\\Users\\tester" } });
  const config = parseLspConfig(undefined);
  const rust = config.servers.find((s) => s.id === "rust-analyzer");
  assert.ok(rust);
  assert.match(serverInstallHint(rust, linux) ?? "", /rustup component add rust-analyzer/);
  assert.match(serverInstallHint(rust, mac) ?? "", /rustup component add rust-analyzer/);
  assert.match(serverInstallHint(rust, win) ?? "", /rustup component add rust-analyzer/);
  assert.deepEqual(rust.initializationOptions, {
    cargo: { buildScripts: { enable: true, rebuildOnSave: true } },
    procMacro: { enable: true, attributes: { enable: true } },
  });
  assert.ok(rust.extraReadOnly.includes("~/.rustup"));
  const zig = config.servers.find((s) => s.id === "zig");
  assert.ok(zig);
  assert.equal(zig.command, "zls");
  assert.match(serverInstallHint(zig, linux) ?? "", /zls/);
  assert.match(serverInstallHint(zig, win) ?? "", /zls/);
  assert.match(serverInstallHint(zig, mac) ?? "", /zls/);
  const nix = config.servers.find((s) => s.id === "nix");
  assert.ok(nix);
  assert.match(serverInstallHint(nix, linux) ?? "", /nixd/);
  const clangd = config.servers.find((s) => s.id === "clangd");
  assert.ok(clangd);
  assert.doesNotMatch(serverInstallHint(clangd, linux) ?? "", /nix profile/);
  const typescript = config.servers.find((s) => s.id === "typescript");
  assert.ok(typescript);
  assert.match(serverInstallHint(typescript, win) ?? "", /npm install -g/);
  assert.equal(serverInstallHint({ id: "custom" }, linux), undefined);
});

test("language ids, workspace check and root detection", () => {
  assert.equal(languageIdForPath("/p/a.c"), "c");
  assert.equal(languageIdForPath("/p/a.cpp"), "cpp");
  assert.equal(languageIdForPath("/p/a.tsx"), "typescriptreact");
  assert.equal(languageIdForPath("/p/a.nix"), "nix");
  assert.equal(languageIdForPath("/p/a.zig"), "zig");
  assert.equal(languageIdForPath("/p/build.zig.zon"), "zig");
  // Use native paths so the test is meaningful on every platform.
  const ws = resolve("/p");
  const crate = join(ws, "crate");
  assert.equal(isWithinWorkspace(join(ws, "src", "a.ts"), ws), true);
  assert.equal(isWithinWorkspace(resolve("/p-evil/a.ts"), ws), false);
  assert.equal(isWithinWorkspace(ws, ws), true);
  const existing = new Set([join(crate, "Cargo.toml")]);
  assert.equal(
    findRoot(join(crate, "src", "main.rs"), ws, ["Cargo.toml"], (p) => existing.has(p)),
    crate,
  );
  assert.equal(
    findRoot(join(ws, "other", "main.rs"), ws, ["Cargo.toml"], (p) => existing.has(p)),
    ws,
  );
  assert.equal(
    findRoot(resolve("/outside/a.rs"), ws, ["Cargo.toml"], () => true),
    ws,
  );
});

test("invalid lsp config reports an error while falling back to defaults", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "lsp-config-error-"));
  try {
    await writeFile(join(agentDir, "lsp.json"), "{ invalid", "utf8");
    const loaded = loadLspConfigResult(agentDir);
    assert.equal(loaded.config.servers.length, DEFAULT_LSP_SERVERS.length);
    assert.match(loaded.error ?? "", /lsp\.json/);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("clangd points at generated compile_commands.json files", async () => {
  const root = await mkdtemp(join(tmpdir(), "lsp-clangd-"));
  try {
    assert.deepEqual(clangdCompileCommandsArgs({ id: "clangd", args: [] }, root), []);
    await mkdir(join(root, "build"));
    await writeFile(join(root, "build", "compile_commands.json"), "[]", "utf8");
    assert.deepEqual(clangdCompileCommandsArgs({ id: "clangd", args: [] }, root), ["--compile-commands-dir=build"]);
    await writeFile(join(root, "compile_commands.json"), "[]", "utf8");
    assert.deepEqual(clangdCompileCommandsArgs({ id: "clangd", args: [] }, root), []);
    assert.deepEqual(clangdCompileCommandsArgs({ id: "clangd", args: ["--compile-commands-dir=other"] }, root), []);
    assert.deepEqual(clangdCompileCommandsArgs({ id: "rust-analyzer", args: [] }, root), []);
    const cmakeRoot = join(root, "cmake-project");
    await mkdir(cmakeRoot);
    await writeFile(join(cmakeRoot, "CMakeLists.txt"), "", "utf8");
    assert.deepEqual(clangdCompileCommandsArgs({ id: "clangd", args: [] }, cmakeRoot), [
      "--compile-commands-dir=build",
    ]);
    const mesonRoot = join(root, "meson-project");
    await mkdir(mesonRoot);
    await writeFile(join(mesonRoot, "meson.build"), "", "utf8");
    assert.deepEqual(clangdCompileCommandsArgs({ id: "clangd", args: [] }, mesonRoot), [
      "--compile-commands-dir=builddir",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("LSP overhaul settings parse, clamp and default safely", () => {
  const defaults = parseLspConfig(undefined);
  assert.equal(defaults.pullDiagnostics, true);
  assert.equal(defaults.diagnosticsDebounceMs, 300);
  assert.equal(defaults.diagnosticsOnEdit, "running");
  assert.equal(defaults.autoRestart, true);
  assert.equal(defaults.maxRestartsPerMinute, 2);
  assert.equal(defaults.idleShutdownMs, 300000);
  assert.equal(defaults.maxDiagnostics, 200);
  assert.equal(defaults.maxReferences, 200);
  assert.equal(defaults.maxSymbols, 200);
  assert.equal(defaults.maxCallItems, 100);

  const configured = parseLspConfig({
    pullDiagnostics: false,
    diagnosticsDebounceMs: 99999,
    diagnosticsOnEdit: "always",
    autoRestart: false,
    maxRestartsPerMinute: 99,
    idleShutdownMs: 0,
    maxDiagnostics: 0,
    maxReferences: 99999,
    maxSymbols: -5,
    maxCallItems: 7,
    logLines: 1,
  });
  assert.equal(configured.pullDiagnostics, false);
  assert.equal(configured.diagnosticsDebounceMs, 10000);
  assert.equal(configured.diagnosticsOnEdit, "always");
  assert.equal(configured.autoRestart, false);
  assert.equal(configured.maxRestartsPerMinute, 20);
  assert.equal(configured.idleShutdownMs, 0);
  assert.equal(configured.maxDiagnostics, 1);
  assert.equal(configured.maxReferences, 5000);
  assert.equal(configured.maxSymbols, 1);
  assert.equal(configured.maxCallItems, 7);
  assert.equal(configured.logLines, 10);

  assert.equal(parseLspConfig({ diagnosticsOnEdit: "sometimes" }).diagnosticsOnEdit, "running");
  assert.equal(parseLspConfig({ diagnosticsOnEdit: "off" }).diagnosticsOnEdit, "off");
});
