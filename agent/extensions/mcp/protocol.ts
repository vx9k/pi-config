// protocol.ts — MCP 2026-07-28 wire types, per-request `_meta` envelope,
// Streamable HTTP request metadata headers, content blocks, cache hints and
// output-schema validation. Pure: no I/O, no pi imports.
//
// The 2026-07-28 revision is stateless. Every request carries its protocol
// version and client capabilities in `_meta`; there is no `initialize`
// handshake and no `Mcp-Session-Id`. The pieces below implement only what this
// client advertises (no sampling), so servers get an accurate capability set.

import { isRecord } from "./jsonrpc.ts";

export const PROTOCOL_2026 = "2026-07-28";
export const PROTOCOL_LEGACY = "2025-11-25";
export type McpProtocolVersion = typeof PROTOCOL_2026 | typeof PROTOCOL_LEGACY;

/** Reserved `_meta` keys defined by the 2026-07-28 revision. */
export const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
export const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
export const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
export const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
export const META_SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId";
export const META_LOG_LEVEL = "io.modelcontextprotocol/logLevel";

/** Extension identifiers this client understands. */
export const EXT_TASKS = "io.modelcontextprotocol/tasks";

export interface McpImplementation {
  name: string;
  version: string;
  title?: string;
  description?: string;
  websiteUrl?: string;
}

/**
 * Capabilities actually implemented by this client. `roots` is advertised
 * because tool calls may need the workspace root; sampling and elicitation are
 * not, so MRTR input requests for them fail fast with a clear error instead of
 * pretending to support them.
 */
export interface McpClientCapabilities {
  roots?: Record<string, never>;
  experimental?: Record<string, Record<string, unknown>>;
  extensions?: Record<string, Record<string, unknown>>;
}

export interface McpServerCapabilities {
  logging?: Record<string, unknown>;
  completions?: Record<string, unknown>;
  prompts?: { listChanged?: boolean };
  resources?: { subscribe?: boolean; listChanged?: boolean };
  tools?: { listChanged?: boolean };
  extensions?: Record<string, Record<string, unknown>>;
  experimental?: Record<string, Record<string, unknown>>;
}

/** Progress token attached to a request's `_meta`. */
export type ProgressToken = string | number;

/**
 * Build the `_meta` object for one outgoing request. `progressToken` is only
 * present when the caller wants progress notifications.
 */
export function buildRequestMeta(
  clientInfo: McpImplementation,
  capabilities: McpClientCapabilities,
  progressToken?: ProgressToken,
): Record<string, unknown> {
  return {
    [META_PROTOCOL_VERSION]: PROTOCOL_2026,
    [META_CLIENT_INFO]: clientInfo,
    [META_CLIENT_CAPABILITIES]: capabilities,
    ...(progressToken !== undefined ? { progressToken } : {}),
  };
}

/** Encode a header value per the 2026-07-28 "Value Encoding" rules. */
export function encodeHeaderValue(value: string): string {
  const printableAscii = /^[\x20-\x7E]*$/.test(value);
  const padded = value !== value.trim();
  const looksEncoded = value.startsWith("=?base64?") && value.endsWith("?=");
  if (printableAscii && !padded && !looksEncoded) return value;
  return `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/** Decode a header value produced by {@link encodeHeaderValue}. */
export function decodeHeaderValue(value: string): string {
  if (value.startsWith("=?base64?") && value.endsWith("?=")) {
    return Buffer.from(value.slice("=?base64?".length, -2), "base64").toString("utf8");
  }
  return value;
}

const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export type McpHeaderParamType = "string" | "integer" | "boolean";

export interface McpHeaderParam {
  /** Property path from the schema root, each step a `properties` key. */
  path: string[];
  /** Name portion; the header is `Mcp-Param-<name>`. */
  name: string;
  type: McpHeaderParamType;
}

export interface McpHeaderParamsResult {
  params: McpHeaderParam[];
  error?: string;
}

function isPrimitiveHeaderType(value: unknown): value is McpHeaderParamType {
  return value === "string" || value === "integer" || value === "boolean";
}

/**
 * Collect `x-mcp-header` annotations from a tool input schema and validate
 * every constraint the transport imposes. An invalid annotation invalidates
 * the tool definition (the caller drops the tool and logs the reason) rather
 * than producing a request the server would reject.
 */
export function collectMcpHeaderParams(inputSchema: unknown): McpHeaderParamsResult {
  if (!isRecord(inputSchema)) return { params: [] };
  const params: McpHeaderParam[] = [];
  const seen = new Set<string>();
  const walk = (node: unknown, path: string[], depth: number): string | undefined => {
    if (depth > 16) return `input schema nesting exceeds 16 levels at ${path.join(".")}`;
    if (!isRecord(node)) return undefined;
    const properties = node["properties"];
    if (!isRecord(properties)) return undefined;
    for (const [key, child] of Object.entries(properties)) {
      if (!isRecord(child)) continue;
      const childPath = [...path, key];
      const header = child["x-mcp-header"];
      if (header !== undefined) {
        if (typeof header !== "string" || header === "") {
          return `x-mcp-header at ${childPath.join(".")} must be a non-empty string`;
        }
        if (!HTTP_TOKEN.test(header)) {
          return `x-mcp-header "${header}" at ${childPath.join(".")} is not a valid HTTP field name`;
        }
        if (seen.has(header.toLowerCase())) {
          return `x-mcp-header "${header}" is used more than once`;
        }
        const type = child["type"];
        if (!isPrimitiveHeaderType(type)) {
          return `x-mcp-header at ${childPath.join(".")} must annotate a string, integer or boolean`;
        }
        seen.add(header.toLowerCase());
        params.push({ path: childPath, name: header, type });
      }
      const nested = walk(child, childPath, depth + 1);
      if (nested) return nested;
    }
    return undefined;
  };
  const error = walk(inputSchema, [], 0);
  return error ? { params: [], error } : { params };
}

function valueAtPath(value: unknown, path: readonly string[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

/** Serialize an argument value for an `x-mcp-header` / `Mcp-Name` header. */
export function headerPrimitiveToString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" && Number.isInteger(value)) return String(value);
  return undefined;
}

export interface StreamableHttpHeaderOptions {
  protocolVersion: string;
  method: string;
  /** Target name for tools/call, resources/read (URI) and prompts/get. */
  name?: string | undefined;
  /** Tool arguments, used for `x-mcp-header` parameter mirroring. */
  arguments?: unknown;
  /** Tool header params collected from the tool's input schema. */
  headerParams?: readonly McpHeaderParam[] | undefined;
}

/**
 * Standard request-metadata headers for a Streamable HTTP POST. The transport
 * adds `Content-Type`, `Accept` and authentication.
 */
export function buildStreamableHttpHeaders(options: StreamableHttpHeaderOptions): Record<string, string> {
  const headers: Record<string, string> = {
    "MCP-Protocol-Version": options.protocolVersion,
    "Mcp-Method": options.method,
  };
  if (options.name !== undefined) headers["Mcp-Name"] = encodeHeaderValue(options.name);
  if (options.headerParams && options.arguments !== undefined) {
    for (const param of options.headerParams) {
      const raw = valueAtPath(options.arguments, param.path);
      if (raw === null || raw === undefined) continue;
      const text = headerPrimitiveToString(raw);
      if (text === undefined) continue;
      headers[`Mcp-Param-${param.name}`] = encodeHeaderValue(text);
    }
  }
  return headers;
}

export function isResultType(value: unknown): value is string {
  return typeof value === "string";
}

/** All results carry `resultType`; earlier revisions omit it, which is "complete". */
export function resultTypeOf(result: Record<string, unknown>): string {
  const value = result["resultType"];
  return isResultType(value) ? value : "complete";
}

export interface McpInputRequest {
  method: string;
  params?: Record<string, unknown>;
}

export interface McpInputRequiredResult {
  resultType: "input_required";
  inputRequests: Record<string, McpInputRequest>;
  requestState?: string;
}

function parseInputRequest(value: unknown): McpInputRequest | undefined {
  if (!isRecord(value) || typeof value["method"] !== "string") return undefined;
  const params = value["params"];
  return {
    method: value["method"],
    ...(isRecord(params) ? { params } : {}),
  };
}

/** Parse an `InputRequiredResult` interim result, or undefined when it is not one. */
export function parseInputRequiredResult(result: Record<string, unknown>): McpInputRequiredResult | undefined {
  if (resultTypeOf(result) !== "input_required") return undefined;
  const rawRequests = result["inputRequests"];
  const inputRequests: Record<string, McpInputRequest> = {};
  if (isRecord(rawRequests)) {
    for (const [key, value] of Object.entries(rawRequests)) {
      const parsed = parseInputRequest(value);
      if (parsed) inputRequests[key] = parsed;
    }
  }
  const requestState = result["requestState"];
  return {
    resultType: "input_required",
    inputRequests,
    ...(typeof requestState === "string" ? { requestState } : {}),
  };
}

export interface McpCacheHints {
  ttlMs: number;
  cacheScope: "public" | "private";
}

/**
 * Read the caching hints of a cacheable result. A missing/zero TTL means
 * "immediately stale", and a missing `cacheScope` is treated as private (the
 * safe choice for authorization-scoped data).
 */
export function readCacheHints(result: Record<string, unknown>): McpCacheHints {
  const ttl = result["ttlMs"];
  const scope = result["cacheScope"];
  return {
    ttlMs: typeof ttl === "number" && Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, 24 * 60 * 60 * 1000) : 0,
    cacheScope: scope === "public" ? "public" : "private",
  };
}

export interface McpAnnotations {
  audience?: ("user" | "assistant")[];
  priority?: number;
  lastModified?: string;
}

export function parseAnnotations(value: unknown): McpAnnotations | undefined {
  if (!isRecord(value)) return undefined;
  const audience: ("user" | "assistant")[] = [];
  const rawAudience: readonly unknown[] = Array.isArray(value["audience"])
    ? value["audience"].map((entry: unknown) => entry)
    : [];
  for (const entry of rawAudience) {
    if (entry === "user" || entry === "assistant") audience.push(entry);
  }
  const priority = typeof value["priority"] === "number" ? value["priority"] : undefined;
  const lastModified = typeof value["lastModified"] === "string" ? value["lastModified"] : undefined;
  if (audience.length === 0 && priority === undefined && lastModified === undefined) return undefined;
  return {
    ...(audience.length > 0 ? { audience } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(lastModified !== undefined ? { lastModified } : {}),
  };
}

export interface McpResourceContents {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

export function parseResourceContents(value: unknown): McpResourceContents | undefined {
  if (!isRecord(value) || typeof value["uri"] !== "string") return undefined;
  const mimeType = typeof value["mimeType"] === "string" ? value["mimeType"] : undefined;
  const text = typeof value["text"] === "string" ? value["text"] : undefined;
  const blob = typeof value["blob"] === "string" ? value["blob"] : undefined;
  if (text === undefined && blob === undefined) return undefined;
  return {
    uri: value["uri"],
    ...(mimeType !== undefined ? { mimeType } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(blob !== undefined ? { blob } : {}),
  };
}

export type McpContentBlock =
  | { type: "text"; text: string; annotations?: McpAnnotations }
  | { type: "image"; data: string; mimeType: string; annotations?: McpAnnotations }
  | { type: "audio"; data: string; mimeType: string; annotations?: McpAnnotations }
  | {
      type: "resource_link";
      uri: string;
      name: string;
      title?: string;
      description?: string;
      mimeType?: string;
      annotations?: McpAnnotations;
    }
  | { type: "resource"; resource: McpResourceContents; annotations?: McpAnnotations }
  | { type: "unknown"; raw: unknown };

/** Parse one content block; unknown block types are preserved, not dropped. */
export function parseContentBlock(value: unknown): McpContentBlock | undefined {
  if (!isRecord(value)) return undefined;
  const annotations = parseAnnotations(value["annotations"]);
  const type = value["type"];
  if (type === "text" && typeof value["text"] === "string") {
    return { type: "text", text: value["text"], ...(annotations ? { annotations } : {}) };
  }
  if (type === "image" && typeof value["data"] === "string" && typeof value["mimeType"] === "string") {
    return { type: "image", data: value["data"], mimeType: value["mimeType"], ...(annotations ? { annotations } : {}) };
  }
  if (type === "audio" && typeof value["data"] === "string" && typeof value["mimeType"] === "string") {
    return { type: "audio", data: value["data"], mimeType: value["mimeType"], ...(annotations ? { annotations } : {}) };
  }
  if (type === "resource_link" && typeof value["uri"] === "string" && typeof value["name"] === "string") {
    return {
      type: "resource_link",
      uri: value["uri"],
      name: value["name"],
      ...(typeof value["title"] === "string" ? { title: value["title"] } : {}),
      ...(typeof value["description"] === "string" ? { description: value["description"] } : {}),
      ...(typeof value["mimeType"] === "string" ? { mimeType: value["mimeType"] } : {}),
      ...(annotations ? { annotations } : {}),
    };
  }
  if (type === "resource") {
    const resource = parseResourceContents(value["resource"]);
    if (resource) return { type: "resource", resource, ...(annotations ? { annotations } : {}) };
  }
  return { type: "unknown", raw: value };
}

export interface McpCallToolResult {
  content: McpContentBlock[];
  structuredContent?: unknown;
  isError: boolean;
}

/** Parse a `tools/call` result (never throws; malformed blocks become unknown). */
export function parseCallToolResult(result: Record<string, unknown>): McpCallToolResult {
  const blocks: McpContentBlock[] = [];
  if (Array.isArray(result["content"])) {
    for (const raw of result["content"]) {
      const block = parseContentBlock(raw);
      if (block) blocks.push(block);
    }
  }
  const isError = result["isError"] === true;
  return {
    content: blocks,
    isError,
    ...(result["structuredContent"] !== undefined ? { structuredContent: result["structuredContent"] } : {}),
  };
}

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export function parseToolAnnotations(value: unknown): McpToolAnnotations | undefined {
  if (!isRecord(value)) return undefined;
  const out: McpToolAnnotations = {};
  if (typeof value["title"] === "string") out.title = value["title"];
  for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
    if (typeof value[hint] === "boolean") out[hint] = value[hint];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface McpToolDefinition {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

/** Parse one `tools/list` entry. The root `inputSchema` must be an object schema. */
export function parseToolDefinition(value: unknown): McpToolDefinition | undefined {
  if (!isRecord(value) || typeof value["name"] !== "string" || value["name"] === "") return undefined;
  const inputSchema = value["inputSchema"];
  if (!isRecord(inputSchema)) return undefined;
  const outputSchema = value["outputSchema"];
  const annotations = parseToolAnnotations(value["annotations"]);
  return {
    name: value["name"],
    ...(typeof value["title"] === "string" ? { title: value["title"] } : {}),
    ...(typeof value["description"] === "string" ? { description: value["description"] } : {}),
    inputSchema,
    ...(isRecord(outputSchema) ? { outputSchema } : {}),
    ...(annotations ? { annotations } : {}),
  };
}

export interface McpResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
  annotations?: McpAnnotations;
}

export function parseResource(value: unknown): McpResource | undefined {
  if (!isRecord(value) || typeof value["uri"] !== "string") return undefined;
  const name = typeof value["name"] === "string" ? value["name"] : value["uri"];
  const annotations = parseAnnotations(value["annotations"]);
  return {
    uri: value["uri"],
    name,
    ...(typeof value["title"] === "string" ? { title: value["title"] } : {}),
    ...(typeof value["description"] === "string" ? { description: value["description"] } : {}),
    ...(typeof value["mimeType"] === "string" ? { mimeType: value["mimeType"] } : {}),
    ...(typeof value["size"] === "number" ? { size: value["size"] } : {}),
    ...(annotations ? { annotations } : {}),
  };
}

export interface McpResourceTemplate {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export function parseResourceTemplate(value: unknown): McpResourceTemplate | undefined {
  if (!isRecord(value) || typeof value["uriTemplate"] !== "string") return undefined;
  return {
    uriTemplate: value["uriTemplate"],
    name: typeof value["name"] === "string" ? value["name"] : value["uriTemplate"],
    ...(typeof value["title"] === "string" ? { title: value["title"] } : {}),
    ...(typeof value["description"] === "string" ? { description: value["description"] } : {}),
    ...(typeof value["mimeType"] === "string" ? { mimeType: value["mimeType"] } : {}),
  };
}

export interface McpPromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

export interface McpPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments: McpPromptArgument[];
}

export function parsePrompt(value: unknown): McpPrompt | undefined {
  if (!isRecord(value) || typeof value["name"] !== "string") return undefined;
  const args: McpPromptArgument[] = [];
  if (Array.isArray(value["arguments"])) {
    for (const raw of value["arguments"]) {
      if (!isRecord(raw) || typeof raw["name"] !== "string") continue;
      args.push({
        name: raw["name"],
        ...(typeof raw["description"] === "string" ? { description: raw["description"] } : {}),
        ...(typeof raw["required"] === "boolean" ? { required: raw["required"] } : {}),
      });
    }
  }
  return {
    name: value["name"],
    ...(typeof value["title"] === "string" ? { title: value["title"] } : {}),
    ...(typeof value["description"] === "string" ? { description: value["description"] } : {}),
    arguments: args,
  };
}

/** MCP Apps resources are HTML/UI; this client does not render them. */
export function isMcpAppResource(uri: string, mimeType?: string): boolean {
  if (uri.startsWith("ui://")) return true;
  if (!mimeType) return false;
  return mimeType.split(";")[0]?.trim().toLowerCase() === "text/html";
}

export interface SchemaIssue {
  path: string;
  message: string;
}

interface ValidationState {
  issues: SchemaIssue[];
  maxIssues: number;
  depth: number;
  root: Record<string, unknown>;
}

function addIssue(state: ValidationState, path: string, message: string): void {
  if (state.issues.length < state.maxIssues) state.issues.push({ path: path === "" ? "$" : path, message });
}

function lookupRef(root: Record<string, unknown>, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let current: unknown = root;
  for (const rawSegment of ref.slice(2).split("/")) {
    const segment = rawSegment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isRecord(current)) return undefined;
    current = current[segment];
  }
  return current;
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case "object":
      return isRecord(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

/**
 * Validate a `structuredContent` value against a tool's `outputSchema`.
 *
 * This is a deliberately small JSON Schema 2020-12 subset: the keywords that
 * actually guard structured tool output (type, properties/required, items,
 * enum/const, numeric/string bounds, anyOf/oneOf/allOf/not, local `$ref`). It
 * returns actionable issues, bounded so a pathological schema cannot flood
 * the model. An absent or non-object schema is treated as "no constraints".
 */
export function validateStructuredContent(schema: unknown, value: unknown, maxIssues = 12): SchemaIssue[] {
  if (!isRecord(schema) || Object.keys(schema).length === 0) return [];
  const state: ValidationState = { issues: [], maxIssues, depth: 0, root: schema };
  validateNode(schema, value, "$", state);
  return state.issues;
}

function validateNode(schema: unknown, value: unknown, path: string, state: ValidationState): void {
  if (state.issues.length >= state.maxIssues) return;
  if (schema === true || schema === undefined || schema === null) return;
  if (schema === false) {
    addIssue(state, path, "value is not allowed here");
    return;
  }
  if (!isRecord(schema)) return;
  if (state.depth > 32) return;
  state.depth += 1;
  try {
    const ref = schema["$ref"];
    if (typeof ref === "string") {
      const target = lookupRef(state.root, ref);
      if (target !== undefined) validateNode(target, value, path, state);
    }
    const type = schema["type"];
    if (typeof type === "string") {
      if (!matchesType(type, value)) {
        addIssue(state, path, `expected ${type}, got ${describeValue(value)}`);
        return;
      }
    } else if (Array.isArray(type)) {
      const allowed = type.filter((entry): entry is string => typeof entry === "string");
      if (allowed.length > 0 && !allowed.some((entry) => matchesType(entry, value))) {
        addIssue(state, path, `expected one of ${allowed.join(" | ")}, got ${describeValue(value)}`);
        return;
      }
    }
    if (Array.isArray(schema["enum"])) {
      const options = schema["enum"];
      if (!options.some((option) => JSON.stringify(option) === JSON.stringify(value))) {
        addIssue(state, path, "value is not one of the allowed enum values");
      }
    }
    if (schema["const"] !== undefined && JSON.stringify(schema["const"]) !== JSON.stringify(value)) {
      addIssue(state, path, "value does not match const");
    }
    const allOf = schema["allOf"];
    if (Array.isArray(allOf)) for (const entry of allOf) validateNode(entry, value, path, state);
    const anyOf = schema["anyOf"];
    if (Array.isArray(anyOf) && anyOf.length > 0) {
      const ok = anyOf.some((entry) => validateStructuredContent(asSchemaRoot(entry), value, 1).length === 0);
      if (!ok) addIssue(state, path, "value does not match any allowed variant");
    }
    const oneOf = schema["oneOf"];
    if (Array.isArray(oneOf) && oneOf.length > 0) {
      const matches = oneOf.filter((entry) => validateStructuredContent(asSchemaRoot(entry), value, 1).length === 0);
      if (matches.length !== 1) {
        addIssue(state, path, matches.length === 0 ? "value matches no variant" : "value matches multiple variants");
      }
    }
    if (isRecord(schema["not"]) && validateStructuredContent(schema["not"], value, 1).length === 0) {
      addIssue(state, path, "value matches a forbidden schema");
    }
    if (typeof value === "string") {
      const minLength = schema["minLength"];
      const maxLength = schema["maxLength"];
      if (typeof minLength === "number" && value.length < minLength) {
        addIssue(state, path, `string is shorter than ${minLength}`);
      }
      if (typeof maxLength === "number" && value.length > maxLength) {
        addIssue(state, path, `string is longer than ${maxLength}`);
      }
      const pattern = schema["pattern"];
      if (typeof pattern === "string") {
        try {
          if (!new RegExp(pattern).test(value)) addIssue(state, path, `string does not match ${pattern}`);
        } catch {
          // An invalid pattern is the schema author's problem, not a value error.
        }
      }
    }
    if (typeof value === "number") {
      const minimum = schema["minimum"];
      const maximum = schema["maximum"];
      if (typeof minimum === "number" && value < minimum) addIssue(state, path, `value is below ${minimum}`);
      if (typeof maximum === "number" && value > maximum) addIssue(state, path, `value is above ${maximum}`);
    }
    if (Array.isArray(value)) {
      const items = schema["items"];
      if (isRecord(items)) {
        for (const [index, entry] of value.entries()) {
          validateNode(items, entry, `${path}[${index}]`, state);
        }
      }
      const minItems = schema["minItems"];
      const maxItems = schema["maxItems"];
      if (typeof minItems === "number" && value.length < minItems)
        addIssue(state, path, `array has fewer than ${minItems} items`);
      if (typeof maxItems === "number" && value.length > maxItems)
        addIssue(state, path, `array has more than ${maxItems} items`);
    }
    if (isRecord(value)) {
      const required = schema["required"];
      if (Array.isArray(required)) {
        for (const key of required) {
          if (typeof key === "string" && !(key in value))
            addIssue(state, `${path}.${key}`, "required property is missing");
        }
      }
      const properties = schema["properties"];
      const additional = schema["additionalProperties"];
      if (isRecord(properties)) {
        for (const [key, childSchema] of Object.entries(properties)) {
          if (key in value) validateNode(childSchema, value[key], `${path}.${key}`, state);
        }
        if (additional === false) {
          for (const key of Object.keys(value)) {
            if (!(key in properties)) addIssue(state, `${path}.${key}`, "additional properties are not allowed");
          }
        }
      } else if (isRecord(additional)) {
        for (const [key, child] of Object.entries(value)) {
          validateNode(additional, child, `${path}.${key}`, state);
        }
      }
    }
  } finally {
    state.depth -= 1;
  }
}

function asSchemaRoot(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
