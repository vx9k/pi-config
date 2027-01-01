import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { test } from "node:test";
import { HttpTransport, UnauthorizedError } from "../http.ts";
import { JsonRpcError } from "../jsonrpc.ts";
import { McpConnection } from "../client.ts";
import { DEFAULT_MCP_SETTINGS } from "../config.ts";
import { createGhAuthHooks } from "../gh-auth.ts";

interface Recorded {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
  url: string;
}

interface MockServer {
  url: string;
  requests: Recorded[];
  legacy: boolean;
  close: () => Promise<void>;
}

async function startMock(
  options: { legacy?: boolean; githubLike?: boolean; legacyVersion?: string } = {},
): Promise<MockServer> {
  const requests: Recorded[] = [];
  const legacy = options.legacy === true;
  const githubLike = options.githubLike === true;
  const legacyVersion = options.legacyVersion ?? "2025-11-25";
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET" || req.method === "DELETE") {
      res.statusCode = 405;
      res.end();
      return;
    }
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      const body = raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>);
      const record: Recorded = { method: req.method ?? "", headers: req.headers, body, url: req.url ?? "" };
      requests.push(record);
      const method = typeof body["method"] === "string" ? body["method"] : "";
      const id = body["id"];
      const json = (value: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(200, { "Content-Type": "application/json", ...headers });
        res.end(JSON.stringify(value));
      };
      const reply = (result: Record<string, unknown>, headers: Record<string, string> = {}) => {
        json({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } }, headers);
      };
      // GitHub's hosted server answers some POSTs with an SSE stream that stays
      // open after the final result; the client must return on the result event
      // and cancel the stream instead of waiting for EOF.
      const sseReply = (result: Record<string, unknown>) => {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } })}\n\n`);
      };
      const error = (code: number, message: string, status = 200) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
      };

      if (method === "server/discover") {
        if (githubLike) {
          // Inconclusive discovery: the POST-only legacy server rejects the
          // modern probe without a JSON-RPC answer.
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end();
          return;
        }
        if (legacy) {
          error(-32601, "Method not found", 404);
          return;
        }
        reply({
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: { listChanged: false }, resources: {}, prompts: {} },
          ttlMs: 1000,
          cacheScope: "public",
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "mock-http", version: "9.9.9" } },
        });
        return;
      }
      if (method === "initialize") {
        if (githubLike) {
          sseReply({
            protocolVersion: legacyVersion,
            capabilities: { tools: {}, resources: {}, prompts: {} },
            serverInfo: { name: "github-like", version: "1.0.0" },
          });
          return;
        }
        reply(
          {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {}, resources: {}, prompts: {} },
            serverInfo: { name: "mock-http-legacy", version: "1.0.0" },
          },
          { "Mcp-Session-Id": "session-1" },
        );
        return;
      }
      if (method === "notifications/initialized" || method === "notifications/cancelled") {
        res.statusCode = 202;
        res.end();
        return;
      }
      if (method === "tools/list") {
        const tools = [
          {
            name: "echo",
            description: "Echo",
            inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
          },
          {
            name: "header",
            description: "Header mirroring",
            inputSchema: {
              type: "object",
              properties: { region: { type: "string", "x-mcp-header": "Region" }, q: { type: "string" } },
            },
          },
        ];
        if (githubLike) {
          sseReply({ tools, ttlMs: 0, cacheScope: "private" });
          return;
        }
        reply({
          tools,
          ttlMs: 0,
          cacheScope: "private",
        });
        return;
      }
      if (method === "tools/call") {
        const params = body["params"] as Record<string, unknown> | undefined;
        const name = params?.["name"];
        if (name === "sse") {
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          res.write(
            `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "t1", progress: 1, total: 2 } })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: { resultType: "complete", content: [{ type: "text", text: "streamed" }] },
            })}\n\n`,
          );
          res.end();
          return;
        }
        if (name === "slow") {
          // Keep the response stream open; the client's abort closes it.
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(":\n\n");
          return;
        }
        reply({
          content: [
            {
              type: "text",
              text: `echo:${stringField((params?.["arguments"] as Record<string, unknown> | undefined)?.["text"])}`,
            },
          ],
        });
        return;
      }
      if (method === "unauthorized") {
        res.writeHead(401, {
          "WWW-Authenticate": 'Bearer resource_metadata="https://example.com/prm"',
          "Content-Type": "application/json",
        });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      error(-32601, `Method not found: ${method}`);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("mock server did not bind");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    requests,
    legacy,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function transportFor(mock: MockServer, options: { protocolVersion?: string } = {}): HttpTransport {
  return new HttpTransport({
    server: "mock",
    url: mock.url,
    protocolVersion: "2026-07-28",
    headers: {},
    onNotification: () => undefined,
    timeoutMs: 3000,
    ...options,
  });
}

test("Streamable HTTP sends metadata headers, _meta and reads JSON responses", async () => {
  const mock = await startMock();
  try {
    const transport = transportFor(mock);
    const result = await transport.request(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "echo",
          arguments: { text: "hi" },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
      {
        metadataHeaders: {
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": "echo",
        },
      },
    );
    assert.equal((result["content"] as { text: string }[])[0]?.text, "echo:hi");
    const recorded = mock.requests[0];
    assert.ok(recorded);
    assert.equal(recorded.url, "/mcp");
    assert.equal(recorded.headers["mcp-protocol-version"], "2026-07-28");
    assert.equal(recorded.headers["mcp-method"], "tools/call");
    assert.equal(recorded.headers["mcp-name"], "echo");
    assert.equal(recorded.headers["accept"], "application/json, text/event-stream");
    assert.equal("mcp-session-id" in recorded.headers, false);
    assert.equal("last-event-id" in recorded.headers, false);
    const params = recorded.body["params"] as Record<string, unknown>;
    assert.equal((params["_meta"] as Record<string, unknown>)["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
  } finally {
    await mock.close();
  }
});

test("SSE responses deliver request-scoped progress and the final result", async () => {
  const mock = await startMock();
  try {
    const notifications: { method: string; params: Record<string, unknown> }[] = [];
    const transport = new HttpTransport({
      server: "mock",
      url: mock.url,
      protocolVersion: "2026-07-28",
      headers: {},
      onNotification: (method, params) => {
        notifications.push({ method, params });
      },
      timeoutMs: 3000,
    });
    const result = await transport.request(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sse" } },
      { metadataHeaders: { "Mcp-Method": "tools/call", "Mcp-Name": "sse" } },
    );
    assert.equal((result["content"] as { text: string }[])[0]?.text, "streamed");
    const progress = notifications[0];
    assert.ok(progress);
    assert.equal(progress.method, "notifications/progress");
    assert.equal(progress.params["progress"], 1);
  } finally {
    await mock.close();
  }
});

test("notifications POST 202 and errors map to typed exceptions", async () => {
  const mock = await startMock();
  try {
    const transport = transportFor(mock);
    await transport.notify({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(mock.requests[0]?.body["method"], "notifications/initialized");
    await assert.rejects(
      async () => await transport.request({ jsonrpc: "2.0", id: 3, method: "nope", params: {} }),
      (err: unknown) => err instanceof JsonRpcError && err.code === -32601,
    );
    const unauthorized = new HttpTransport({
      server: "mock",
      url: mock.url,
      protocolVersion: "2026-07-28",
      headers: {},
      onNotification: () => undefined,
      timeoutMs: 3000,
    });
    await assert.rejects(
      async () =>
        await unauthorized.request({
          jsonrpc: "2.0",
          id: 4,
          method: "unauthorized",
          params: {},
        }),
      (err: unknown) => err instanceof UnauthorizedError && (err.wwwAuthenticate ?? "").includes("example.com/prm"),
    );
  } finally {
    await mock.close();
  }
});

test("connection negotiates 2026-07-28 over HTTP and mirrors Mcp-Name", async () => {
  const mock = await startMock();
  try {
    const connection = new McpConnection({
      server: {
        kind: "http",
        name: "mock",
        url: mock.url,
        headers: {},
        enabled: true,
        exposure: "direct",
        toolExposure: {},
        timeoutSec: 5,
        protocol: "auto",
        keepAlive: true,
        source: "global",
      },
      settings: { ...DEFAULT_MCP_SETTINGS, subscriptions: false },
      agentDir: "/tmp",
      workspace: "/tmp",
    });
    try {
      await connection.connect();
      assert.equal(connection.protocolMode, "2026-07-28");
      assert.equal(connection.info?.name, "mock-http");
      const outcome = await connection.callTool("echo", { text: "over http" });
      assert.match(outcome.result.content[0]?.type === "text" ? outcome.result.content[0].text : "", /over http/);
      const call = mock.requests.find((request) => request.body["method"] === "tools/call");
      assert.ok(call);
      assert.equal(call.headers["mcp-name"], "echo");
      assert.equal(call.headers["mcp-method"], "tools/call");
      assert.equal(call.headers["mcp-protocol-version"], "2026-07-28");
      assert.equal("mcp-session-id" in call.headers, false);
    } finally {
      await connection.disconnect();
    }
  } finally {
    await mock.close();
  }
});

test("a gh-cli auth hook and GitHub toolset headers reach the wire", async () => {
  const mock = await startMock();
  try {
    const connection = new McpConnection({
      server: {
        kind: "http",
        name: "github",
        url: mock.url,
        headers: { "X-MCP-Toolsets": "repos,issues", "X-MCP-Readonly": "true" },
        hostAuth: "gh-cli",
        enabled: true,
        exposure: "deferred",
        toolExposure: {},
        timeoutSec: 5,
        protocol: "auto",
        keepAlive: true,
        source: "global",
      },
      settings: { ...DEFAULT_MCP_SETTINGS, subscriptions: false },
      agentDir: "/tmp",
      workspace: "/tmp",
      // What index.ts wires for `hostAuth: "gh-cli"`.
      oauth: createGhAuthHooks({ resolveToken: () => ({ token: "gho_test", source: "gh-cli" }) }),
    });
    try {
      await connection.connect();
      assert.ok(mock.requests.length > 0);
      for (const request of mock.requests) {
        assert.equal(request.headers["authorization"], "Bearer gho_test");
        assert.equal(request.headers["x-mcp-toolsets"], "repos,issues");
        assert.equal(request.headers["x-mcp-readonly"], "true");
      }
    } finally {
      await connection.disconnect();
    }
  } finally {
    await mock.close();
  }
});

test("HTTP discovery failure falls back to the legacy session without mixing headers", async () => {
  const mock = await startMock({ legacy: true });
  try {
    const connection = new McpConnection({
      server: {
        kind: "http",
        name: "mock",
        url: mock.url,
        headers: {},
        enabled: true,
        exposure: "direct",
        toolExposure: {},
        timeoutSec: 5,
        protocol: "auto",
        keepAlive: true,
        source: "global",
      },
      settings: { ...DEFAULT_MCP_SETTINGS, subscriptions: false },
      agentDir: "/tmp",
      workspace: "/tmp",
    });
    try {
      await connection.connect();
      assert.equal(connection.protocolMode, "2025-11-25");
      const initialize = mock.requests.find((request) => request.body["method"] === "initialize");
      assert.ok(initialize);
      assert.equal("mcp-method" in initialize.headers, false, "legacy initialize carries no MCP metadata headers");
      const params = initialize.body["params"] as Record<string, unknown>;
      assert.equal(params["protocolVersion"], "2025-11-25");
      assert.equal(params["_meta"], undefined);
      const list = mock.requests.find((request) => request.body["method"] === "tools/list");
      assert.ok(list);
      assert.equal(list.headers["mcp-session-id"], "session-1");
      assert.equal(list.headers["mcp-protocol-version"], "2025-11-25");
      assert.equal(list.headers["mcp-method"], undefined);
      const listParams = list.body["params"] as Record<string, unknown>;
      assert.equal(listParams["_meta"], undefined);
    } finally {
      await connection.disconnect();
    }
  } finally {
    await mock.close();
  }
});

test("HTTP cancellation closes the response stream instead of sending a notification", async () => {
  const mock = await startMock();
  try {
    const connection = new McpConnection({
      server: {
        kind: "http",
        name: "mock",
        url: mock.url,
        headers: {},
        enabled: true,
        exposure: "direct",
        toolExposure: {},
        timeoutSec: 5,
        protocol: "auto",
        keepAlive: true,
        source: "global",
      },
      settings: { ...DEFAULT_MCP_SETTINGS, subscriptions: false },
      agentDir: "/tmp",
      workspace: "/tmp",
    });
    try {
      await connection.connect();
      const controller = new AbortController();
      const pending = connection.callTool("slow", {}, { signal: controller.signal });
      setTimeout(() => {
        controller.abort();
      }, 50);
      await assert.rejects(async () => await pending, /abort/i);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(
        mock.requests.some((request) => request.body["method"] === "notifications/cancelled"),
        false,
      );
    } finally {
      await connection.disconnect();
    }
  } finally {
    await mock.close();
  }
});

function stalledResponse(contentType: string): Response {
  const body = new ReadableStream<Uint8Array>({
    start() {
      // Never enqueue and never close: the server opened a stream and stalled.
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": contentType } });
}

test("a stalled SSE response body times out instead of hanging forever", async () => {
  const transport = new HttpTransport({
    server: "stall",
    url: "https://stall.invalid/mcp",
    protocolVersion: "2026-07-28",
    headers: {},
    onNotification: () => undefined,
    timeoutMs: 30,
    fetchImpl: () => Promise.resolve(stalledResponse("text/event-stream")),
  });
  await assert.rejects(
    transport.request({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }, { timeoutMs: 30 }),
    /timed out/,
  );
});

test("a notification with an endless response body is cancelled instead of drained", async () => {
  const transport = new HttpTransport({
    server: "stall",
    url: "https://stall.invalid/mcp",
    protocolVersion: "2026-07-28",
    headers: {},
    onNotification: () => undefined,
    timeoutMs: 30,
    fetchImpl: () => Promise.resolve(stalledResponse("text/event-stream")),
  });
  // Regression: draining the body hung forever (`notifications/initialized`
  // against a server that answers with a long-lived SSE stream).
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hung = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error("notify hung on an endless body"));
    }, 2_000);
  });
  try {
    await Promise.race([transport.notify({ jsonrpc: "2.0", method: "notifications/initialized" }), hung]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
});

test("legacy requests send the version negotiated during initialize", async () => {
  let captured: Record<string, string> | undefined;
  const fetchImpl: typeof fetch = (_input, init) => {
    captured = Object.fromEntries(new Headers(init?.headers).entries());
    return Promise.resolve(
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 9, result: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  const transport = new HttpTransport({
    server: "legacy-version",
    url: "https://version.invalid/mcp",
    protocolVersion: "2026-07-28",
    headers: {},
    onNotification: () => undefined,
    timeoutMs: 1_000,
    legacyProtocolHeader: "2025-11-25",
    fetchImpl,
  });
  transport.beginLegacySession(undefined, "2025-06-18");
  await transport.request({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} });
  assert.equal(captured?.["mcp-protocol-version"], "2025-06-18");
});

test("a GitHub-like POST-only server connects despite open SSE result streams", async () => {
  // Regression for the footer stuck on `🟡 github·0`: discovery answered with a
  // plain HTTP error (no JSON-RPC), initialize/tools-list answered with SSE
  // streams that stay open after the result event, GET rejected with 405, and
  // the negotiated protocol version is older than PROTOCOL_LEGACY.
  const mock = await startMock({ legacy: true, githubLike: true, legacyVersion: "2025-06-18" });
  try {
    const connection = new McpConnection({
      server: {
        kind: "http",
        name: "github",
        url: mock.url,
        headers: { "X-MCP-Readonly": "true" },
        hostAuth: "gh-cli",
        enabled: true,
        exposure: "deferred",
        toolExposure: {},
        timeoutSec: 5,
        protocol: "auto",
        keepAlive: true,
        source: "global",
      },
      settings: { ...DEFAULT_MCP_SETTINGS, subscriptions: false },
      agentDir: "/tmp",
      workspace: "/tmp",
      oauth: createGhAuthHooks({ resolveToken: () => ({ token: "gho_test", source: "gh-cli" }) }),
    });
    try {
      await connection.connect();
      assert.equal(connection.effectiveProtocolVersion, "2025-06-18");
      const tools = await connection.listTools();
      assert.equal(tools.length, 2);
      const list = mock.requests.find((request) => request.body["method"] === "tools/list");
      assert.ok(list);
      assert.equal(list.headers["mcp-protocol-version"], "2025-06-18");
      assert.equal("mcp-session-id" in list.headers, false);
      assert.equal(
        mock.requests.some((request) => request.body["method"] === "server/discover"),
        true,
      );
    } finally {
      await connection.disconnect();
    }
  } finally {
    await mock.close();
  }
});
