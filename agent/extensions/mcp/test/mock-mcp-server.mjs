// mock-mcp-server.mjs — minimal stdio MCP server for the extension tests.
//
// Records every received JSON-RPC message to MOCK_LOG_FILE (one JSON per line)
// so tests can assert the exact envelope and headers the client sent.
// MOCK_LEGACY=1 makes the server reject `server/discover` with -32601, which
// exercises the 2025-11-25 fallback.

import { appendFileSync } from "node:fs";

const LOG_FILE = process.env.MOCK_LOG_FILE;
const LEGACY = process.env.MOCK_LEGACY === "1";

function record(message) {
  if (!LOG_FILE) return;
  appendFileSync(LOG_FILE, `${JSON.stringify(message)}\n`, "utf8");
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } });
}

function fail(id, code, message, data) {
  send({ jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
}

const tools = [
  {
    name: "echo",
    title: "Echo",
    description: "Echo text back",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    outputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  { name: "fail", description: "Always fails as a tool error", inputSchema: { type: "object", properties: {} } },
  { name: "boom", description: "Protocol error", inputSchema: { type: "object", properties: {} } },
  { name: "mrtr", description: "Needs client input", inputSchema: { type: "object", properties: {} } },
  { name: "big", description: "Large output", inputSchema: { type: "object", properties: {} } },
  { name: "task", description: "Long running task", inputSchema: { type: "object", properties: {} } },
  { name: "slow", description: "Never answers", inputSchema: { type: "object", properties: {} } },
  { name: "blocks", description: "All content block types", inputSchema: { type: "object", properties: {} } },
  {
    name: "header",
    description: "Uses an x-mcp-header parameter",
    inputSchema: {
      type: "object",
      properties: { region: { type: "string", "x-mcp-header": "Region" }, query: { type: "string" } },
      required: ["region", "query"],
    },
  },
];

let taskPolls = 0;

function handle(message) {
  record(message);
  const { id, method, params } = message;
  if (method === "server/discover") {
    if (LEGACY) {
      fail(id, -32601, "Method not found");
      return;
    }
    reply(id, {
      supportedVersions: ["2026-07-28"],
      capabilities: {
        tools: { listChanged: true },
        resources: { subscribe: true, listChanged: true },
        prompts: { listChanged: true },
        extensions: { "io.modelcontextprotocol/tasks": {} },
      },
      instructions: "Mock MCP server for tests",
      ttlMs: 1000,
      cacheScope: "public",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "mock-2026", version: "1.2.3" } },
    });
    return;
  }
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: { listChanged: false }, resources: {}, prompts: {} },
        serverInfo: { name: "mock-legacy", version: "2.0.0" },
        instructions: undefined,
      },
    });
    return;
  }
  if (method === "notifications/initialized") return;
  if (method === "ping") {
    reply(id, {});
    return;
  }
  if (method === "tools/list") {
    reply(id, { tools, ttlMs: 500, cacheScope: "private" });
    return;
  }
  if (method === "tools/call") {
    const name = params?.name;
    if (name === "echo") {
      const token = params?._meta?.progressToken;
      if (token !== undefined) {
        send({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: { progressToken: token, progress: 1, total: 2, message: "halfway" },
        });
      }
      reply(id, {
        content: [{ type: "text", text: String(params?.arguments?.text ?? "") }],
        structuredContent: { text: String(params?.arguments?.text ?? "") },
      });
      return;
    }
    if (name === "fail") {
      reply(id, { content: [{ type: "text", text: "tool failed on purpose" }], isError: true });
      return;
    }
    if (name === "boom") {
      fail(id, -32603, "server exploded");
      return;
    }
    if (name === "mrtr") {
      if (!params?.inputResponses) {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            resultType: "input_required",
            requestState: "rs-1",
            inputRequests: {
              q1: {
                method: "elicitation/create",
                params: {
                  message: "Which e-mail?",
                  requestedSchema: {
                    type: "object",
                    properties: { email: { type: "string" } },
                    required: ["email"],
                  },
                },
              },
            },
          },
        });
        return;
      }
      reply(id, {
        content: [{ type: "text", text: `responses:${JSON.stringify(params.inputResponses)}` }],
      });
      return;
    }
    if (name === "big") {
      reply(id, { content: [{ type: "text", text: "x".repeat(20_000) }] });
      return;
    }
    if (name === "task") {
      reply(id, { task: { taskId: "task-1", pollIntervalMs: 5 } });
      return;
    }
    if (name === "slow") {
      return;
    }
    if (name === "blocks") {
      reply(id, {
        content: [
          { type: "resource_link", uri: "file:///a.txt", name: "a.txt" },
          { type: "resource", resource: { uri: "file:///b.txt", text: "embedded text" } },
          {
            type: "resource",
            resource: { uri: "file:///c.bin", blob: Buffer.from("PNG").toString("base64"), mimeType: "image/png" },
          },
          { type: "image", data: Buffer.from("img").toString("base64"), mimeType: "image/png" },
          { type: "audio", data: "AAAA", mimeType: "audio/wav" },
        ],
      });
      return;
    }
    if (name === "header") {
      reply(id, { content: [{ type: "text", text: `region:${String(params?.arguments?.region ?? "")}` }] });
      return;
    }
    fail(id, -32602, `Unknown tool ${String(name)}`);
    return;
  }
  if (method === "tasks/get") {
    taskPolls += 1;
    if (taskPolls < 3) {
      reply(id, { taskId: "task-1", status: "working" });
      return;
    }
    reply(id, {
      taskId: "task-1",
      status: "completed",
      result: { content: [{ type: "text", text: "task result" }] },
    });
    return;
  }
  if (method === "resources/list") {
    if (params?.cursor === "page-2") {
      reply(id, {
        resources: [{ uri: "file:///second.txt", name: "second", mimeType: "text/plain" }],
        ttlMs: 500,
        cacheScope: "private",
      });
      return;
    }
    reply(id, {
      resources: [
        { uri: "file:///first.txt", name: "first", mimeType: "text/plain" },
        { uri: "ui://widget/app.html", name: "widget", mimeType: "text/html;profile=mcp-app" },
      ],
      nextCursor: "page-2",
      ttlMs: 500,
      cacheScope: "private",
    });
    return;
  }
  if (method === "resources/templates/list") {
    reply(id, {
      resourceTemplates: [{ uriTemplate: "file:///{path}", name: "files" }],
      ttlMs: 500,
      cacheScope: "private",
    });
    return;
  }
  if (method === "resources/read") {
    if (params?.uri === "file:///c.bin") {
      reply(id, {
        contents: [
          {
            uri: "file:///c.bin",
            blob: Buffer.from("BINARY").toString("base64"),
            mimeType: "application/octet-stream",
          },
        ],
        ttlMs: 500,
        cacheScope: "private",
      });
      return;
    }
    reply(id, {
      contents: [{ uri: params?.uri, text: "resource text", mimeType: "text/plain" }],
      ttlMs: 500,
      cacheScope: "private",
    });
    return;
  }
  if (method === "completion/complete") {
    reply(id, { completion: { values: ["alpha", "beta"], total: 2 } });
    return;
  }
  if (method === "prompts/list") {
    reply(id, {
      prompts: [{ name: "review", description: "Review code", arguments: [{ name: "code", required: true }] }],
      ttlMs: 500,
      cacheScope: "private",
    });
    return;
  }
  if (method === "prompts/get") {
    if (!params?.arguments?.code) {
      fail(id, -32602, "missing required argument code");
      return;
    }
    reply(id, {
      description: "Review",
      messages: [{ role: "user", content: { type: "text", text: `review:${params.arguments.code}` } }],
    });
    return;
  }
  if (method === "subscriptions/listen") {
    send({
      jsonrpc: "2.0",
      method: "notifications/subscriptions/acknowledged",
      params: {
        notifications: params?.notifications ?? {},
        _meta: { "io.modelcontextprotocol/subscriptionId": id },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "notifications/tools/list_changed",
      params: {},
    });
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          resultType: "complete",
          _meta: { "io.modelcontextprotocol/subscriptionId": id },
        },
      });
    }, 10);
    return;
  }
  if (method === "notifications/cancelled") return;
  if (id !== undefined) fail(id, -32601, `Method not found: ${String(method)}`);
}

let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  while (true) {
    const newline = buffer.indexOf("\n");
    if (newline === -1) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line === "") continue;
    try {
      handle(JSON.parse(line));
    } catch (err) {
      process.stderr.write(`mock-mcp-server: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
