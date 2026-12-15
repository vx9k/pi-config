import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { LspClient } from "../client.ts";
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

test("LspClient talks to a mock server over Content-Length stdio", async () => {
  await mkdtemp(join(tmpdir(), "pi-lsp-test-")).then(async (dir) => {
    try {
      const file = join(dir, "a.ts");
      await writeFile(file, "const value = 1;\n", "utf8");
      const client = new LspClient({
        server: mockConfig(),
        root: dir,
        timeoutSec: 5,
        spawnProcess: async () => {
          const child = spawn(process.execPath, [mockServer], { stdio: ["pipe", "pipe", "pipe"] });
          return { child, kill: () => child.kill("SIGKILL") };
        },
      });
      try {
        await client.start();
        assert.equal(client.info?.name, "mock-lsp");
        const diagnostics = await client.getDiagnosticsForFile(
          file,
          "const value = 1;\n",
          "typescript",
          500,
        );
        assert.equal(diagnostics.length, 1);
        assert.equal(diagnostics[0].message, "mock diagnostic");
        assert.equal(diagnostics[0].uri?.startsWith("file://"), true);

        // Editing the document must yield the fresh publishDiagnostics, not the stale cache.
        const updated = await client.getDiagnosticsForFile(
          file,
          "const value = 2;\n",
          "typescript",
          500,
        );
        assert.equal(updated.length, 1);
        assert.equal(updated[0].message, "mock diagnostic updated");
        assert.equal(updated[0].severity, 1);

        const position = { line: 0, character: 6 };
        const hover = (await client.hover(file, position, "typescript")) as {
          contents: { value: string };
        };
        assert.match(hover.contents.value, /mock hover/);
        const defs = await client.definition(file, position, "typescript");
        assert.equal(defs.length, 1);
        assert.equal(defs[0].uri.startsWith("file://"), true);
        const refs = await client.references(file, position, "typescript");
        assert.equal(refs.length, 1);
        const symbols = (await client.documentSymbols(file, "typescript")) as Array<{ name: string }>;
        assert.equal(symbols[0].name, "docSymbol");
        const workspaceSymbols = (await client.workspaceSymbols("val")) as Array<{ name: string }>;
        assert.equal(workspaceSymbols[0].name, "sym:val");
        const rename = (await client.rename(file, position, "renamed", "typescript")) as {
          changes: Record<string, unknown[]>;
        };
        assert.equal(Object.values(rename.changes)[0].length, 1);
        const edits = await client.formatting(file, "typescript");
        assert.equal(edits.length, 1);
        const completions = (await client.completion(file, position, "typescript")) as {
          items: Array<{ label: string }>;
        };
        assert.equal(completions.items[0].label, "alpha");
        const actions = (await client.codeActions(file, { start: position, end: position }, "typescript", [])) as Array<{
          title: string;
        }>;
        assert.equal(actions[0].title, "Mock fix");
      } finally {
        await client.shutdown();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
