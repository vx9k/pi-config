import assert from "node:assert/strict";
import { test } from "node:test";
import {
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_PROTOCOL_VERSION,
  PROTOCOL_2026,
  buildRequestMeta,
  buildStreamableHttpHeaders,
  collectMcpHeaderParams,
  decodeHeaderValue,
  encodeHeaderValue,
  isMcpAppResource,
  parseCallToolResult,
  parseContentBlock,
  parseInputRequiredResult,
  parseToolDefinition,
  readCacheHints,
  resultTypeOf,
  validateStructuredContent,
} from "../protocol.ts";

const clientInfo = { name: "pi", version: "1.0.0" };

test("2026-07-28 _meta envelope uses the reserved keys and only real capabilities", () => {
  const meta = buildRequestMeta(clientInfo, { roots: {}, extensions: { "io.modelcontextprotocol/tasks": {} } });
  assert.equal(meta[META_PROTOCOL_VERSION], PROTOCOL_2026);
  assert.deepEqual(meta[META_CLIENT_INFO], clientInfo);
  assert.deepEqual(meta[META_CLIENT_CAPABILITIES], {
    roots: {},
    extensions: { "io.modelcontextprotocol/tasks": {} },
  });
  assert.equal("progressToken" in meta, false);
  const withToken = buildRequestMeta(clientInfo, {}, "t-1");
  assert.equal(withToken["progressToken"], "t-1");
  // No legacy initialize fields may leak into the envelope.
  assert.equal("protocolVersion" in withToken, false);
});

test("Streamable HTTP headers mirror method/name and encode unsafe values", () => {
  const headers = buildStreamableHttpHeaders({
    protocolVersion: PROTOCOL_2026,
    method: "tools/call",
    name: "get_weather",
  });
  assert.equal(headers["MCP-Protocol-Version"], PROTOCOL_2026);
  assert.equal(headers["Mcp-Method"], "tools/call");
  assert.equal(headers["Mcp-Name"], "get_weather");
  assert.equal(encodeHeaderValue("Hello, 世界"), `=?base64?${Buffer.from("Hello, 世界", "utf8").toString("base64")}?=`);
  assert.equal(decodeHeaderValue(encodeHeaderValue(" padded ")), " padded ");
  const encoded = buildStreamableHttpHeaders({
    protocolVersion: PROTOCOL_2026,
    method: "resources/read",
    name: "file:///tmp/a b.json",
  });
  assert.equal(decodeHeaderValue(encoded["Mcp-Name"] ?? ""), "file:///tmp/a b.json");
});

test("x-mcp-header annotations are validated and mirrored from arguments", () => {
  const schema = {
    type: "object",
    properties: {
      region: { type: "string", "x-mcp-header": "Region" },
      nested: {
        type: "object",
        properties: { tenant: { type: "integer", "x-mcp-header": "Tenant" } },
      },
      query: { type: "string" },
    },
  };
  const collected = collectMcpHeaderParams(schema);
  assert.equal(collected.error, undefined);
  assert.deepEqual(
    collected.params.map((param) => param.name),
    ["Region", "Tenant"],
  );
  const headers = buildStreamableHttpHeaders({
    protocolVersion: PROTOCOL_2026,
    method: "tools/call",
    name: "execute_sql",
    arguments: { region: "us-west1", nested: { tenant: 42 } },
    headerParams: collected.params,
  });
  assert.equal(headers["Mcp-Param-Region"], "us-west1");
  assert.equal(headers["Mcp-Param-Tenant"], "42");
  // Null/absent values omit the header.
  const missing = buildStreamableHttpHeaders({
    protocolVersion: PROTOCOL_2026,
    method: "tools/call",
    name: "execute_sql",
    arguments: { region: null },
    headerParams: collected.params,
  });
  assert.equal("Mcp-Param-Region" in missing, false);
});

test("invalid x-mcp-header annotations invalidate the tool definition", () => {
  assert.match(
    collectMcpHeaderParams({ type: "object", properties: { a: { type: "number", "x-mcp-header": "A" } } }).error ?? "",
    /string, integer or boolean/,
  );
  assert.match(
    collectMcpHeaderParams({ type: "object", properties: { a: { type: "string", "x-mcp-header": "bad name" } } })
      .error ?? "",
    /valid HTTP field name/,
  );
  assert.match(
    collectMcpHeaderParams({
      type: "object",
      properties: { a: { type: "string", "x-mcp-header": "A" }, b: { type: "string", "x-mcp-header": "a" } },
    }).error ?? "",
    /more than once/,
  );
});

test("cache hints default to immediately stale and private", () => {
  assert.deepEqual(readCacheHints({}), { ttlMs: 0, cacheScope: "private" });
  assert.deepEqual(readCacheHints({ ttlMs: 5000, cacheScope: "public" }), { ttlMs: 5000, cacheScope: "public" });
  assert.deepEqual(readCacheHints({ ttlMs: -1, cacheScope: "shared" }), { ttlMs: 0, cacheScope: "private" });
});

test("results default to complete, InputRequiredResult parses its requests", () => {
  assert.equal(resultTypeOf({}), "complete");
  const parsed = parseInputRequiredResult({
    resultType: "input_required",
    requestState: "opaque",
    inputRequests: {
      a: { method: "elicitation/create", params: { message: "e-mail?" } },
      b: { method: "roots/list" },
      broken: { params: {} },
    },
  });
  assert.ok(parsed);
  assert.equal(parsed.requestState, "opaque");
  assert.deepEqual(Object.keys(parsed.inputRequests), ["a", "b"]);
  assert.deepEqual(parsed.inputRequests["b"], { method: "roots/list" });
  assert.equal(parseInputRequiredResult({ resultType: "complete" }), undefined);
});

test("content blocks parse into typed variants, including unknown blocks", () => {
  assert.deepEqual(parseContentBlock({ type: "text", text: "hi" }), { type: "text", text: "hi" });
  const link = parseContentBlock({ type: "resource_link", uri: "file:///a", name: "a" });
  assert.equal(link?.type, "resource_link");
  const embedded = parseContentBlock({ type: "resource", resource: { uri: "file:///a", blob: "AA==" } });
  assert.equal(embedded?.type, "resource");
  assert.deepEqual(parseContentBlock({ type: "hologram", data: 1 }), {
    type: "unknown",
    raw: { type: "hologram", data: 1 },
  });
});

test("tool results distinguish isError from protocol errors", () => {
  const result = parseCallToolResult({
    content: [{ type: "text", text: "bad input" }],
    isError: true,
    structuredContent: { code: "E_BAD" },
  });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent && typeof result.structuredContent, "object");
  assert.equal(parseCallToolResult({ content: [] }).isError, false);
});

test("structuredContent validation finds actionable issues", () => {
  const schema = {
    type: "object",
    properties: {
      name: { type: "string", minLength: 2 },
      count: { type: "integer", minimum: 1 },
      tags: { type: "array", items: { type: "string" } },
    },
    required: ["name", "count"],
    additionalProperties: false,
  };
  assert.deepEqual(validateStructuredContent(schema, { name: "ok", count: 3, tags: ["a"] }), []);
  const issues = validateStructuredContent(schema, { name: "x", count: 0, tags: [1], extra: true });
  const text = issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n");
  assert.match(text, /\$\.name: string is shorter than 2/);
  assert.match(text, /\$\.count: value is below 1/);
  assert.match(text, /\$\.tags\[0\]: expected string/);
  assert.match(text, /\$\.extra: additional properties are not allowed/);
  assert.match(
    validateStructuredContent({ type: "object", required: ["id"] }, {})
      .map((issue) => issue.path)
      .join(","),
    /\$\.id/,
  );
});

test("MCP Apps resources are recognized and excluded", () => {
  assert.equal(isMcpAppResource("ui://widget/index.html"), true);
  assert.equal(isMcpAppResource("file:///a", "text/html;profile=mcp-app"), true);
  assert.equal(isMcpAppResource("file:///a", "text/plain"), false);
});

test("tool definitions require an object input schema", () => {
  const tool = parseToolDefinition({
    name: "echo",
    description: "Echo",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
    outputSchema: { type: "object" },
    annotations: { readOnlyHint: true, title: "Echo" },
  });
  assert.ok(tool);
  assert.equal(tool.name, "echo");
  assert.equal(tool.annotations?.readOnlyHint, true);
  assert.equal(parseToolDefinition({ name: "x" }), undefined);
});
