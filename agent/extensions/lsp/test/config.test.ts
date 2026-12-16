import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_LSP_SERVERS,
  findRoot,
  isWithinWorkspace,
  languageIdForPath,
  parseLspConfig,
  serverForPath,
  serverInstallHint,
} from "../config.ts";

test("default presets cover the supported languages", () => {
  const config = parseLspConfig(undefined);
  assert.equal(config.enabled, true);
  assert.equal(config.servers.length, DEFAULT_LSP_SERVERS.length);
  const ids = new Set(config.servers.map((s) => s.id));
  for (const id of ["clangd", "rust-analyzer", "python", "typescript", "css", "html", "markdown", "bash", "nix"]) {
    assert.ok(ids.has(id), `missing preset ${id}`);
  }
  assert.equal(serverForPath(config, "/p/a.cpp")?.id, "clangd");
  assert.equal(serverForPath(config, "/p/a.rs")?.id, "rust-analyzer");
  assert.equal(serverForPath(config, "/p/a.py")?.id, "python");
  assert.equal(serverForPath(config, "/p/a.tsx")?.id, "typescript");
  assert.equal(serverForPath(config, "/p/a.js")?.id, "typescript");
  assert.equal(serverForPath(config, "/p/a.css")?.id, "css");
  assert.equal(serverForPath(config, "/p/a.html")?.id, "html");
  assert.equal(serverForPath(config, "/p/a.md")?.id, "markdown");
  assert.equal(serverForPath(config, "/p/a.sh")?.id, "bash");
  assert.equal(serverForPath(config, "/p/a.nix")?.id, "nix");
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
  const config = parseLspConfig(undefined);
  const rust = config.servers.find((s) => s.id === "rust-analyzer");
  assert.ok(rust);
  assert.match(serverInstallHint(rust) ?? "", /nix profile install nixpkgs#rust-analyzer/);
  const nix = config.servers.find((s) => s.id === "nix");
  assert.ok(nix);
  assert.match(serverInstallHint(nix) ?? "", /nixd/);
  assert.equal(serverInstallHint({ id: "custom" }), undefined);
});

test("language ids, workspace check and root detection", () => {
  assert.equal(languageIdForPath("/p/a.c"), "c");
  assert.equal(languageIdForPath("/p/a.cpp"), "cpp");
  assert.equal(languageIdForPath("/p/a.tsx"), "typescriptreact");
  assert.equal(languageIdForPath("/p/a.nix"), "nix");
  assert.equal(isWithinWorkspace("/p/src/a.ts", "/p"), true);
  assert.equal(isWithinWorkspace("/p-evil/a.ts", "/p"), false);
  assert.equal(isWithinWorkspace("/p", "/p"), true);
  const existing = new Set(["/p/crate/Cargo.toml"]);
  assert.equal(
    findRoot("/p/crate/src/main.rs", "/p", ["Cargo.toml"], (p) => existing.has(p)),
    "/p/crate",
  );
  assert.equal(findRoot("/p/other/main.rs", "/p", ["Cargo.toml"], (p) => existing.has(p)), "/p");
  assert.equal(findRoot("/outside/a.rs", "/p", ["Cargo.toml"], () => true), "/p");
});
