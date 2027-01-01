import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  convertContent,
  inlineOrSpill,
  mcpNamespace,
  piToolName,
  promptSnippet,
  toolDescription,
  type McpToolBackend,
  type McpToolOptions,
} from "../content.ts";
import type { McpToolCallOutcome } from "../client.ts";
import type { McpStdioServerConfig } from "../config.ts";
import type { McpToolDefinition } from "../protocol.ts";

const server: McpStdioServerConfig = {
  kind: "stdio",
  name: "srv",
  command: "mock",
  args: [],
  env: {},
  enabled: true,
  exposure: "direct",
  toolExposure: {},
  timeoutSec: 5,
  protocol: "auto",
  keepAlive: false,
  source: "global",
  network: false,
  sandbox: false,
  extraReadOnly: [],
  extraWritable: [],
};

const definition: McpToolDefinition = {
  name: "echo",
  title: "Echo",
  description: "Echo text",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
  annotations: { readOnlyHint: true, idempotentHint: true, title: "Echo" },
};

function options(directory: string, overrides: Partial<McpToolOptions> = {}): McpToolOptions {
  const backend: McpToolBackend = {
    server,
    callTool: () => Promise.reject(new Error("not used")),
    exposureFor: () => "direct",
  };
  return {
    backend,
    spillDirectory: directory,
    spillThresholdBytes: 200,
    spillPreviewBytes: 64,
    ...overrides,
  };
}

function outcomeOf(partial: Partial<McpToolCallOutcome> = {}): McpToolCallOutcome {
  return {
    result: { content: [{ type: "text", text: "ok" }], isError: false, ...partial.result },
    raw: {},
    task: undefined,
    issues: [],
    ...partial,
  };
}

test("tool descriptions carry the server, hints and a stable snippet", () => {
  assert.equal(toolDescription("srv", definition), "[mcp:srv] Echo text (read-only, idempotent)");
  assert.equal(toolDescription("srv", { name: "plain", inputSchema: { type: "object" } }), "[mcp:srv] plain");
  assert.equal(promptSnippet(definition), "MCP: Echo text");
  assert.equal(piToolName("my-server", "get.weather/v2"), "mcp__my_server__get_weather_v2");
  const long = { ...definition, description: "x".repeat(200) };
  assert.match(promptSnippet(long), /^MCP: x{87}\.\.\.$/);
});

test("content conversion keeps text/images and summarizes binary/audio/link blocks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-content-"));
  try {
    const rich = outcomeOf({
      result: {
        content: [
          { type: "text", text: "hello" },
          { type: "image", data: "aW1n", mimeType: "image/png" },
          { type: "resource_link", uri: "file:///a.txt", name: "a.txt" },
          { type: "resource", resource: { uri: "file:///b.txt", text: "embedded" } },
          {
            type: "resource",
            resource: { uri: "file:///c.bin", blob: Buffer.from("BIN").toString("base64"), mimeType: "image/png" },
          },
          { type: "audio", data: "AAAA", mimeType: "audio/wav" },
          { type: "unknown", raw: { type: "hologram" } },
        ],
        structuredContent: { text: "hello" },
        isError: false,
      },
    });
    const blocks = await convertContent(rich, options(dir), "echo");
    const texts = blocks.flatMap((block) => (block.type === "text" ? [block.text] : []));
    assert.deepEqual(texts.slice(0, 2), ["hello", "embedded"]);
    const joined = texts.join("\n");
    assert.match(joined, /resource link: file:\/\/\/a\.txt \(a\.txt\)/);
    assert.match(joined, /audio: audio\/wav, 3 bytes/);
    assert.match(joined, /unsupported content block: \{"type":"hologram"\}/);
    assert.match(joined, /structuredContent:\n\{\n {2}"text": "hello"\n\}/);
    const blobNote = texts.find((text) => text.includes("binary resource: file:///c.bin"));
    assert.ok(blobNote);
    const path = /saved to (.+)\]/.exec(blobNote)?.[1];
    assert.ok(path);
    assert.equal(await readFile(path, "utf8"), "BIN");
    assert.deepEqual(await readdir(join(dir, "blobs")), [path.split("/").at(-1) ?? ""]);
    assert.equal(
      blocks.some((block) => block.type === "image"),
      true,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("large text and structuredContent spill instead of flooding context", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-content-"));
  try {
    const big = outcomeOf({ result: { content: [{ type: "text", text: "x".repeat(5000) }], isError: false } });
    const spilled = await inlineOrSpill("y".repeat(5000), options(dir), "srv", "big");
    assert.match(spilled.text, /spilled to disk: 5000 bytes/);
    const structured = outcomeOf({
      result: { content: [], isError: false, structuredContent: { payload: "z".repeat(5000) } },
    });
    const blocks = await convertContent(structured, options(dir, { spillThresholdBytes: 100 }), "echo");
    const text = blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    assert.match(text, /structuredContent spilled to disk/);
    assert.equal((await readdir(dir)).length, 2);
    assert.ok(big);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("outputSchema issues and empty results are explained", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-content-"));
  try {
    const mismatch = outcomeOf({
      result: { content: [], isError: false, structuredContent: { text: 42 } },
      issues: [{ path: "$.text", message: "expected string" }],
    });
    const blocks = await convertContent(mismatch, options(dir), "echo");
    const text = blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    assert.match(text, /outputSchema warnings:\n- \$\.text: expected string/);
    const emptyError = outcomeOf({ result: { content: [], isError: true } });
    const empty = await convertContent(emptyError, options(dir), "echo");
    assert.equal(empty[0]?.type === "text" ? empty[0].text : "", "MCP tool returned an error with no content");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a server namespace matches its tool-name prefix and carries guidance", () => {
  const namespace = mcpNamespace({ name: "my-server", description: "Docs" }, "Use it");
  assert.equal(namespace.name, "mcp__my_server");
  assert.deepEqual(namespace.aliases, ["my-server"]);
  assert.equal(namespace.description, "Docs");
  assert.equal(namespace.instructions, "Use it");
  assert.ok(piToolName("my-server", "get.weather").startsWith(`${namespace.name}__`));
  assert.deepEqual(mcpNamespace({ name: "bare" }), { name: "mcp__bare", aliases: ["bare"] });
});
