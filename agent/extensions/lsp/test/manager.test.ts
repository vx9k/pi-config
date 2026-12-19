import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { DEFAULT_LSP_CONFIG, type LspServerConfig } from "../config.ts";
import { LspManager, isTransportFailure } from "../manager.ts";

const here = dirname(fileURLToPath(import.meta.url));
const mockServer = join(here, "mock-lsp-server.mjs");

function mockServerConfig(): LspServerConfig {
  return {
    id: "mock",
    language: "typescript",
    extensions: [".ts"],
    markers: [],
    command: process.execPath,
    fallbackCommands: [],
    args: [mockServer],
    enabled: true,
    network: false,
    sandbox: false,
    env: {},
    extraReadOnly: [],
    extraWritable: [],
  };
}

test("idle reaping closes servers and the next request reconnects lazily", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-lsp-manager-"));
  const manager = new LspManager(dir, dir, {
    ...DEFAULT_LSP_CONFIG,
    idleShutdownMs: 5000,
    servers: [mockServerConfig()],
  });
  try {
    const file = join(dir, "a.ts");
    await writeFile(file, "const x = 1;\n", "utf8");
    const active = await manager.ensureClientForFile(file);
    assert.equal(manager.activeClients().length, 1);
    assert.equal(active.client.isRunning, true);
    // Nothing is idle yet.
    assert.equal(await manager.reapIdle(Date.now()), 0);
    assert.equal(await manager.reapIdle(Date.now() + 10_000), 1);
    assert.equal(manager.activeClients().length, 0);
    const restarted = await manager.ensureClientForFile(file);
    assert.equal(restarted.client.isRunning, true);
    assert.equal(manager.activeClients().length, 1);
  } finally {
    await manager.shutdownAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test("transport failures are recognized for bounded restarts", () => {
  assert.equal(isTransportFailure(new Error("LSP server mock is not running.")), true);
  assert.equal(isTransportFailure(new Error("LSP server mock exited (1): boom")), true);
  assert.equal(isTransportFailure(new Error("LSP textDocument/hover failed (‑32601): nope")), false);
  assert.equal(isTransportFailure("protocol error"), true);
  assert.equal(isTransportFailure(new Error("timeout")), false);
});
