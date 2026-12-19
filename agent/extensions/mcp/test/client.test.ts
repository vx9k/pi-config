import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { McpConnection } from "../client.ts";
import { DEFAULT_MCP_SETTINGS, type McpClientSettings, type McpStdioServerConfig } from "../config.ts";
import { JsonRpcError } from "../jsonrpc.ts";

const here = dirname(fileURLToPath(import.meta.url));
const mockServer = join(here, "mock-mcp-server.mjs");

interface Harness {
  connection: McpConnection;
  logs: () => Promise<Record<string, unknown>[]>;
  dir: string;
  cleanup: () => Promise<void>;
}

async function harness(
  options: {
    env?: Record<string, string>;
    settings?: Partial<McpClientSettings>;
    elicit?: (message: string, schema: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;
    onToolsChanged?: () => void;
  } = {},
): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-client-"));
  const logFile = join(dir, "requests.ndjson");
  const server: McpStdioServerConfig = {
    kind: "stdio",
    name: "mock",
    command: process.execPath,
    args: [mockServer],
    env: { MOCK_LOG_FILE: logFile, ...options.env },
    enabled: true,
    exposure: "direct",
    toolExposure: {},
    timeoutSec: 5,
    protocol: "auto",
    keepAlive: true,
    source: "global",
    network: false,
    sandbox: false,
    extraReadOnly: [],
    extraWritable: [],
  };
  const settings: McpClientSettings = {
    ...DEFAULT_MCP_SETTINGS,
    subscriptions: false,
    ...options.settings,
  };
  const connection = new McpConnection({
    server,
    settings,
    agentDir: dir,
    workspace: dir,
    spawnProcess: () => {
      const child = spawn(process.execPath, [mockServer], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, MOCK_LOG_FILE: logFile, ...options.env },
      });
      return Promise.resolve({
        child,
        kill: (graceMs = 500) => {
          child.kill("SIGTERM");
          setTimeout(() => child.kill("SIGKILL"), graceMs).unref();
        },
      });
    },
    ...(options.elicit ? { elicit: options.elicit } : {}),
    events: {
      ...(options.onToolsChanged ? { onToolsChanged: options.onToolsChanged } : {}),
    },
  });
  return {
    connection,
    dir,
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
      await connection.disconnect();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function metaOf(message: Record<string, unknown>): Record<string, unknown> {
  const params = message["params"];
  if (!params || typeof params !== "object") return {};
  const meta = (params as Record<string, unknown>)["_meta"];
  return meta && typeof meta === "object" ? (meta as Record<string, unknown>) : {};
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("condition not met before timeout");
}

test("negotiates 2026-07-28 with stateless requests and no initialize", async () => {
  const h = await harness();
  try {
    await h.connection.connect();
    assert.equal(h.connection.statusValue, "connected");
    assert.equal(h.connection.protocolMode, "2026-07-28");
    const info = h.connection.info;
    assert.ok(info);
    assert.equal(info.name, "mock-2026");
    assert.equal(info.version, "1.2.3");
    const logs = await h.logs();
    const discover = logs.find((message) => message["method"] === "server/discover");
    assert.ok(discover, "server/discover is the first request");
    assert.equal(logs[0]?.["method"], "server/discover");
    const meta = metaOf(discover);
    assert.equal(meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
    assert.deepEqual(meta["io.modelcontextprotocol/clientCapabilities"], {
      roots: {},
      extensions: { "io.modelcontextprotocol/tasks": {} },
    });
    assert.deepEqual(meta["io.modelcontextprotocol/clientInfo"], {
      name: "pi",
      version: "1.0.0",
      title: "pi MCP client",
      description: "Stateless MCP client for pi",
    });
    assert.equal(
      logs.some((message) => message["method"] === "initialize"),
      false,
    );
    assert.equal(
      logs.some((message) => message["method"] === "notifications/initialized"),
      false,
    );
    const toolsList = logs.find((message) => message["method"] === "tools/list");
    assert.ok(toolsList);
    assert.equal(metaOf(toolsList)["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
    // Removed 2026 features are never sent.
    for (const removed of [
      "ping",
      "logging/setLevel",
      "notifications/roots/list_changed",
      "initialize",
      "notifications/initialized",
    ]) {
      assert.equal(
        logs.some((message) => message["method"] === removed),
        false,
        ` must not be sent`,
      );
    }
  } finally {
    await h.cleanup();
  }
});

test("falls back to the isolated 2025-11-25 adapter when discovery is missing", async () => {
  const h = await harness({ env: { MOCK_LEGACY: "1" } });
  try {
    await h.connection.connect();
    assert.equal(h.connection.protocolMode, "2025-11-25");
    assert.equal(h.connection.info?.name, "mock-legacy");
    const logs = await h.logs();
    const initialize = logs.find((message) => message["method"] === "initialize");
    assert.ok(initialize);
    const params = initialize["params"] as Record<string, unknown>;
    assert.equal(params["protocolVersion"], "2025-11-25");
    assert.deepEqual(params["capabilities"], { roots: {} });
    assert.equal(
      logs.some((message) => message["method"] === "notifications/initialized"),
      true,
    );
    // The legacy initialize must not carry the 2026 per-request envelope.
    assert.deepEqual(params["_meta"], undefined);
    const toolsList = logs.find((message) => message["method"] === "tools/list");
    assert.ok(toolsList);
    assert.deepEqual(metaOf(toolsList), {});
    // Legacy connections still answer ping; 2026 ones never send it.
    assert.equal(await h.connection.healthCheck(), true);
    const after = await h.logs();
    assert.equal(
      after.some((message) => message["method"] === "ping"),
      true,
    );
  } finally {
    await h.cleanup();
  }
});

test("tool results keep structuredContent, tool errors and protocol errors distinct", async () => {
  const h = await harness();
  try {
    await h.connection.connect();
    const echo = await h.connection.callTool("echo", { text: "hello" });
    assert.equal(echo.result.isError, false);
    assert.deepEqual(echo.result.structuredContent, { text: "hello" });
    assert.deepEqual(echo.issues, [], "outputSchema matches");
    const fail = await h.connection.callTool("fail", {});
    assert.equal(fail.result.isError, true);
    assert.match(fail.result.content[0]?.type === "text" ? fail.result.content[0].text : "", /tool failed/);
    await assert.rejects(
      async () => await h.connection.callTool("boom", {}),
      (err: unknown) => err instanceof JsonRpcError && err.code === -32603 && err.message.includes("server exploded"),
    );
    // The transport survives a tool error and a protocol error.
    const again = await h.connection.callTool("echo", { text: "still alive" });
    assert.deepEqual(again.result.structuredContent, { text: "still alive" });
  } finally {
    await h.cleanup();
  }
});

test("MRTR round-trip sends inputResponses and requestState", async () => {
  const h = await harness({
    elicit: (message) => {
      assert.match(message, /e-mail/i);
      return Promise.resolve({ action: "accept", content: { email: "pi@example.com" } });
    },
  });
  try {
    await h.connection.connect();
    const outcome = await h.connection.callTool("mrtr", {});
    const text = outcome.result.content[0]?.type === "text" ? outcome.result.content[0].text : "";
    assert.match(text, /responses:/);
    assert.match(text, /pi@example\.com/);
    const logs = await h.logs();
    const calls = logs.filter((message) => message["method"] === "tools/call");
    assert.equal(calls.length, 2);
    const retryParams = calls[1]?.["params"] as Record<string, unknown>;
    assert.deepEqual(retryParams["inputResponses"], {
      q1: { action: "accept", content: { email: "pi@example.com" } },
    });
    assert.equal(retryParams["requestState"], "rs-1");
  } finally {
    await h.cleanup();
  }
});

test("tasks extension polls tasks/get until the result is ready", async () => {
  const h = await harness();
  try {
    await h.connection.connect();
    const outcome = await h.connection.callTool("task", {}, {});
    const text = outcome.result.content[0]?.type === "text" ? outcome.result.content[0].text : "";
    assert.equal(text, "task result");
    const logs = await h.logs();
    assert.equal(logs.filter((message) => message["method"] === "tasks/get").length, 3);
  } finally {
    await h.cleanup();
  }
});

test("aborting a tool call sends notifications/cancelled", async () => {
  const h = await harness();
  try {
    await h.connection.connect();
    const controller = new AbortController();
    const pending = h.connection.callTool("slow", {}, { signal: controller.signal });
    setTimeout(() => {
      controller.abort();
    }, 80);
    await assert.rejects(async () => await pending, /aborted/);
    await waitFor(async () => (await h.logs()).some((message) => message["method"] === "notifications/cancelled"));
    const cancelled = (await h.logs()).find((message) => message["method"] === "notifications/cancelled");
    const params = cancelled?.["params"] as Record<string, unknown>;
    assert.equal(params["reason"], "aborted");
    assert.equal(typeof params["requestId"], "number");
  } finally {
    await h.cleanup();
  }
});

test("subscriptions/listen opts in and dispatches list_changed", async () => {
  let toolsChanged = 0;
  const h = await harness({
    settings: { subscriptions: true },
    onToolsChanged: () => {
      toolsChanged += 1;
    },
  });
  try {
    await h.connection.connect();
    await waitFor(() => toolsChanged > 0);
    const logs = await h.logs();
    const listen = logs.find((message) => message["method"] === "subscriptions/listen");
    assert.ok(listen);
    const params = listen["params"] as Record<string, unknown>;
    assert.deepEqual(params["notifications"], {
      toolsListChanged: true,
      promptsListChanged: true,
      resourcesListChanged: true,
    });
    assert.equal(metaOf(listen)["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
  } finally {
    await h.cleanup();
  }
});

test("lists are paginated, cached by TTL and include MCP Apps by default", async () => {
  const h = await harness();
  try {
    await h.connection.connect();
    const resources = await h.connection.listResources();
    assert.deepEqual(
      resources.map((resource) => resource.uri),
      ["file:///first.txt", "ui://widget/app.html", "file:///second.txt"],
    );
    const again = await h.connection.listResources();
    assert.equal(again.length, 3);
    const logs = await h.logs();
    assert.equal(
      logs.filter((message) => message["method"] === "resources/list").length,
      2,
      "one page per cursor, then cached",
    );
    const templates = await h.connection.listResourceTemplates();
    assert.equal(templates[0]?.uriTemplate, "file:///{path}");
    const prompts = await h.connection.listPrompts();
    assert.equal(prompts[0]?.name, "review");
    const text = await h.connection.readResource("file:///first.txt");
    assert.equal(text[0]?.text, "resource text");
    const blob = await h.connection.readResource("file:///c.bin");
    assert.equal(blob[0]?.blob, Buffer.from("BINARY").toString("base64"));
    h.connection.invalidateAll();
    await h.connection.listResources();
    assert.equal((await h.logs()).filter((message) => message["method"] === "resources/list").length, 4);
  } finally {
    await h.cleanup();
  }
});

test("apps mode off filters MCP App resources", async () => {
  const h = await harness({ settings: { apps: { mode: "off", confirm: true } } });
  try {
    await h.connection.connect();
    const resources = await h.connection.listResources();
    assert.deepEqual(
      resources.map((resource) => resource.uri),
      ["file:///first.txt", "file:///second.txt"],
    );
    assert.equal(h.connection.isConnected, true, "filtering apps does not affect the connection");
  } finally {
    await h.cleanup();
  }
});

test("prompt/resource argument completion is supported", async () => {
  const h = await harness();
  try {
    await h.connection.connect();
    const values = await h.connection.complete({ type: "ref/prompt", name: "review" }, { name: "code", value: "a" });
    assert.deepEqual(values, ["alpha", "beta"]);
    const logs = await h.logs();
    const completion = logs.find((message) => message["method"] === "completion/complete");
    assert.ok(completion);
    const params = completion["params"] as Record<string, unknown>;
    assert.deepEqual(params["ref"], { type: "ref/prompt", name: "review" });
    assert.deepEqual(params["argument"], { name: "code", value: "a" });
  } finally {
    await h.cleanup();
  }
});

test("prompt arguments are validated before the request", async () => {
  const h = await harness();
  try {
    await h.connection.connect();
    await assert.rejects(async () => await h.connection.getPrompt("review", {}), /requires argument "code"/);
    const prompt = await h.connection.getPrompt("review", { code: "x" });
    const promptMessage = prompt.messages[0];
    assert.ok(promptMessage);
    assert.equal(promptMessage.type, "text");
    assert.match(promptMessage.text, /review:x/);
  } finally {
    await h.cleanup();
  }
});

test("a disconnected server reconnects lazily on the next call", async () => {
  const h = await harness();
  try {
    await h.connection.connect();
    await h.connection.disconnect();
    assert.equal(h.connection.statusValue, "closed");
    const outcome = await h.connection.callTool("echo", { text: "after idle" });
    assert.deepEqual(outcome.result.structuredContent, { text: "after idle" });
    const logs = await h.logs();
    assert.equal(logs.filter((message) => message["method"] === "server/discover").length, 2);
  } finally {
    await h.cleanup();
  }
});

test("progress tokens reach the server and updates reach the caller", async () => {
  const h = await harness();
  try {
    await h.connection.connect();
    const updates: { progress: number; total: number | undefined; message: string | undefined }[] = [];
    await h.connection.callTool(
      "echo",
      { text: "p" },
      {
        onProgress: (update) => {
          updates.push({ progress: update.progress, total: update.total, message: update.message });
        },
      },
    );
    assert.deepEqual(updates, [{ progress: 1, total: 2, message: "halfway" }]);
    const logs = await h.logs();
    const call = logs.find((message) => message["method"] === "tools/call");
    assert.ok(call);
    const params = call["params"] as Record<string, unknown>;
    const meta = params["_meta"] as Record<string, unknown>;
    assert.equal(typeof meta["progressToken"], "string");
  } finally {
    await h.cleanup();
  }
});

test("progress is opt-out via settings.progress", async () => {
  const h = await harness({ settings: { progress: false } });
  try {
    await h.connection.connect();
    let called = false;
    await h.connection.callTool(
      "echo",
      { text: "p" },
      {
        onProgress: () => {
          called = true;
        },
      },
    );
    assert.equal(called, false);
    const logs = await h.logs();
    const call = logs.find((message) => message["method"] === "tools/call");
    assert.ok(call);
    const params = call["params"] as Record<string, unknown>;
    const meta = params["_meta"] as Record<string, unknown>;
    assert.equal("progressToken" in meta, false);
  } finally {
    await h.cleanup();
  }
});
