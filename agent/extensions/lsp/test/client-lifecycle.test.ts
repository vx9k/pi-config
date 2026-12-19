import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { LspClient } from "../client.ts";
import { parseCallEdges, parseCallHierarchyItems } from "../calls.ts";
import type { LspServerConfig } from "../config.ts";

const here = dirname(fileURLToPath(import.meta.url));
const mockServer = join(here, "mock-lsp-server.mjs");

function mockConfig(): LspServerConfig {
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

async function harness(env: Record<string, string>): Promise<{
  client: LspClient;
  dir: string;
  logFile: string;
  logs: () => Promise<Record<string, unknown>[]>;
  cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "pi-lsp-lifecycle-"));
  const logFile = join(dir, "lsp.ndjson");
  const client = new LspClient({
    server: mockConfig(),
    root: dir,
    timeoutSec: 5,
    diagnosticsDebounceMs: 10,
    spawnProcess: () => {
      const child = spawn(process.execPath, [mockServer], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, MOCK_LSP_LOG: logFile, ...env },
      });
      return Promise.resolve({ child, kill: () => child.kill("SIGKILL") });
    },
  });
  await client.start();
  return {
    client,
    dir,
    logFile,
    logs: async () => {
      try {
        const text = await readFile(logFile, "utf8");
        return text
          .split("\n")
          .filter((line) => line.trim() !== "")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
      } catch {
        return [];
      }
    },
    cleanup: async () => {
      await client.shutdown();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function method(message: Record<string, unknown>): string {
  return typeof message["method"] === "string" ? message["method"] : "";
}

test("document versions increase monotonically with didOpen/didChange/didSave", async () => {
  const h = await harness({});
  try {
    const file = join(h.dir, "a.ts");
    await writeFile(file, "const value = 1;\n", "utf8");
    const first = await h.client.getDiagnosticsForFile(file, "const value = 1;\n", "typescript", 500);
    assert.equal(first.length, 1);
    assert.equal(first[0]?.message, "mock diagnostic");

    // Identical content: no second didOpen and no didChange.
    await h.client.getDiagnosticsForFile(file, "const value = 1;\n", "typescript", 500);
    let logs = await h.logs();
    assert.equal(logs.filter((message) => method(message) === "textDocument/didOpen").length, 1);
    assert.equal(logs.filter((message) => method(message) === "textDocument/didChange").length, 0);

    // Edited content: one didChange with version 2 and a didSave.
    const second = await h.client.getDiagnosticsForFile(file, "const value = 2;\n", "typescript", 500);
    assert.equal(second[0]?.message, "mock diagnostic updated");
    logs = await h.logs();
    const changes = logs.filter((message) => method(message) === "textDocument/didChange");
    assert.equal(changes.length, 1);
    const changeParams = changes[0]?.["params"] as { textDocument?: { version?: number } };
    assert.equal(changeParams.textDocument?.version, 2);
    const saves = logs.filter((message) => method(message) === "textDocument/didSave");
    assert.equal(saves.length, 1);
    assert.deepEqual(
      h.client.documentVersions().map((document) => document.version),
      [2],
    );

    // Same content again: no extra didChange/didSave.
    await h.client.getDiagnosticsForFile(file, "const value = 2;\n", "typescript", 500);
    logs = await h.logs();
    assert.equal(logs.filter((message) => method(message) === "textDocument/didChange").length, 1);
    assert.equal(logs.filter((message) => method(message) === "textDocument/didSave").length, 1);

    h.client.closeDocument(`file://${file}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const after = await h.logs();
    assert.equal(after.filter((message) => method(message) === "textDocument/didClose").length, 1);
    assert.equal(h.client.documentVersions().length, 0);
    // Reopening starts at version 1 again.
    await h.client.getDiagnosticsForFile(file, "const value = 3;\n", "typescript", 500);
    const reopened = (await h.logs()).filter((message) => method(message) === "textDocument/didOpen");
    assert.equal(reopened.length, 2);
  } finally {
    await h.cleanup();
  }
});

test("pull diagnostics are preferred when the server advertises them", async () => {
  const h = await harness({ MOCK_PULL: "1" });
  try {
    const file = join(h.dir, "b.ts");
    await writeFile(file, "const ok = 1;\n", "utf8");
    const diagnostics = await h.client.getDiagnosticsForFile(file, "const ok = 1;\n", "typescript", 500);
    const pull = diagnostics.find((entry) => entry.code === "PULL");
    assert.ok(pull);
    assert.equal(pull.message, "pull diagnostic");
    const related = h.client.cachedDiagnostics("file:///related.ts");
    assert.equal(related[0]?.message, "related diagnostic");
    const logs = await h.logs();
    assert.equal(logs.filter((message) => method(message) === "textDocument/diagnostic").length, 1);
    const updated = await h.client.getDiagnosticsForFile(file, "const bad = 1;\n", "typescript", 500);
    assert.equal(
      updated.some((entry) => entry.message === "pull: bad"),
      true,
    );
  } finally {
    await h.cleanup();
  }
});

test("call hierarchy requests parse into compact edges", async () => {
  const h = await harness({});
  try {
    const file = join(h.dir, "c.ts");
    await writeFile(file, "function main() {}\n", "utf8");
    const prepared = parseCallHierarchyItems(
      await h.client.prepareCallHierarchy(file, { line: 0, character: 10 }, "typescript"),
    );
    assert.equal(prepared[0]?.name, "main");
    const incoming = parseCallEdges(await h.client.callHierarchyCalls("incoming", prepared[0]), "incoming");
    assert.equal(incoming.length, 2);
    const firstIncoming = incoming[0];
    assert.ok(firstIncoming);
    assert.equal(firstIncoming.name, "caller");
    assert.equal(firstIncoming.uri, "file:///caller.ts");
    const outgoing = parseCallEdges(await h.client.callHierarchyCalls("outgoing", prepared[0]), "outgoing");
    const firstOutgoing = outgoing[0];
    assert.ok(firstOutgoing);
    assert.equal(firstOutgoing.name, "callee");
    assert.equal(firstOutgoing.line, 5);
  } finally {
    await h.cleanup();
  }
});

test("server stderr is captured without corrupting the protocol", async () => {
  const h = await harness({});
  try {
    const file = join(h.dir, "d.ts");
    await writeFile(file, "const x = 1;\n", "utf8");
    await h.client.getDiagnosticsForFile(file, "const x = 1;\n", "typescript", 200);
    assert.match(h.client.stderr, /mock-lsp ready/);
    assert.equal(h.client.stderrLines().includes("mock-lsp ready"), true);
  } finally {
    await h.cleanup();
  }
});
