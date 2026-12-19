// legacy.ts — isolated adapter for the initialization-based MCP revision.
//
// Protocol versions up to 2025-11-25 use an `initialize` handshake, an
// `Mcp-Session-Id` for Streamable HTTP, and server-initiated JSON-RPC requests
// (roots/sampling/elicitation). None of that is sent in 2026-07-28 mode; this
// module keeps the legacy shapes in one place so the two wire dialects cannot
// mix. Nothing here imports the 2026 envelope builder.

import { HttpStatusError } from "./http.ts";
import { JsonRpcError, isRecord, JSONRPC_METHOD_NOT_FOUND, MCP_UNSUPPORTED_PROTOCOL_VERSION } from "./jsonrpc.ts";
import { PROTOCOL_LEGACY, type McpImplementation, type McpServerCapabilities } from "./protocol.ts";

/** Legacy `initialize` params (client side). */
export function legacyInitializeParams(input: {
  clientInfo: McpImplementation;
  workspaceUri: string;
  serveRoots: boolean;
}): Record<string, unknown> {
  return {
    protocolVersion: PROTOCOL_LEGACY,
    capabilities: {
      ...(input.serveRoots ? { roots: {} } : {}),
    },
    clientInfo: input.clientInfo,
  };
}

export interface LegacyInitializeResult {
  protocolVersion: string;
  capabilities: McpServerCapabilities;
  serverInfo: McpImplementation | undefined;
  instructions: string | undefined;
}

function parseImplementation(value: unknown): McpImplementation | undefined {
  if (!isRecord(value) || typeof value["name"] !== "string" || typeof value["version"] !== "string") return undefined;
  return {
    name: value["name"],
    version: value["version"],
    ...(typeof value["title"] === "string" ? { title: value["title"] } : {}),
    ...(typeof value["description"] === "string" ? { description: value["description"] } : {}),
  };
}

/** Parse an `initialize` result; older servers may omit `serverInfo`. */
export function parseLegacyInitializeResult(result: Record<string, unknown>): LegacyInitializeResult {
  const version = result["protocolVersion"];
  const capabilities = isRecord(result["capabilities"]) ? (result["capabilities"] as McpServerCapabilities) : {};
  return {
    protocolVersion: typeof version === "string" ? version : PROTOCOL_LEGACY,
    capabilities,
    serverInfo: parseImplementation(result["serverInfo"]),
    instructions: typeof result["instructions"] === "string" ? result["instructions"] : undefined,
  };
}

/** Result of answering a legacy server-initiated request. */
export interface LegacyRoot {
  uri: string;
  name?: string;
}

export function rootsResult(roots: readonly LegacyRoot[]): Record<string, unknown> {
  return { roots: roots.map((root) => ({ ...root })) };
}

/** Whether an error means "this server does not speak 2026-07-28". */
export function shouldFallBackToLegacy(err: unknown): boolean {
  if (err instanceof JsonRpcError) {
    if (err.code === JSONRPC_METHOD_NOT_FOUND) return true;
    if (err.code === MCP_UNSUPPORTED_PROTOCOL_VERSION) {
      const supported = isRecord(err.data) ? err.data["supported"] : undefined;
      if (Array.isArray(supported)) {
        return !supported.includes("2026-07-28");
      }
      return true;
    }
    return false;
  }
  if (err instanceof HttpStatusError) {
    // 404/405: the endpoint does not implement the modern MCP POST semantics
    // (a legacy HTTP+SSE endpoint answers 405 to POST). 400 is only a fallback
    // signal when the body carries no recognized modern JSON-RPC error, which
    // HttpStatusError implies (JsonRpcError would have been thrown otherwise).
    return err.status === 404 || err.status === 405 || err.status === 400;
  }
  return false;
}

/**
 * Legacy connections support `ping`; 2026-07-28 removed it. The health check
 * is a request, so a dead session is detected before a tool call is lost.
 */
export function legacyPingMethod(): "ping" {
  return "ping";
}
