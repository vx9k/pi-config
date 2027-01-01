// jsonrpc.ts — JSON-RPC 2.0 framing shared by MCP (and reusable for A2A/ACP).
//
// This module deliberately knows nothing about MCP: it only encodes and
// frames JSON-RPC messages, parses newline-delimited JSON (the stdio binding)
// and Server-Sent Events (the Streamable HTTP response binding), and models
// the error object. Keeping it protocol-agnostic means a future A2A or ACP
// transport can reuse it unchanged.

export type JsonRpcId = string | number;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcRequestMessage {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotificationMessage {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResultResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: Record<string, unknown>;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type JsonRpcMessage =
  | JsonRpcRequestMessage
  | JsonRpcNotificationMessage
  | JsonRpcResultResponse
  | JsonRpcErrorResponse;

/** Standard JSON-RPC 2.0 codes. */
export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;

/** MCP codes allocated by the 2026-07-28 revision (reserved range). */
export const MCP_HEADER_MISMATCH = -32020;
export const MCP_MISSING_CLIENT_CAPABILITY = -32021;
export const MCP_UNSUPPORTED_PROTOCOL_VERSION = -32022;

/** True for a non-null, non-array object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || typeof value === "number";
}

/** Frame one message for the stdio binding (newline-delimited JSON). */
export function encodeJsonRpcLine(message: JsonRpcMessage): string {
  return `${JSON.stringify(message)}\n`;
}

/**
 * Incremental parser for newline-delimited JSON-RPC. A line that is not valid
 * JSON is reported through `onInvalid` instead of throwing, so one bad write
 * from a server cannot desynchronize the whole stream.
 */
export class JsonRpcLineParser {
  private buffer = "";
  private readonly maxLineBytes: number;

  constructor(maxLineBytes = 16 * 1024 * 1024) {
    this.maxLineBytes = maxLineBytes;
  }

  push(chunk: string | Buffer, onInvalid?: (line: string) => void): unknown[] {
    this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const messages: unknown[] = [];
    while (true) {
      const newline = this.buffer.indexOf("\n");
      if (newline === -1) break;
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim() === "") continue;
      try {
        messages.push(JSON.parse(line));
      } catch {
        onInvalid?.(line);
      }
    }
    if (Buffer.byteLength(this.buffer, "utf8") > this.maxLineBytes) {
      throw new Error(`JSON-RPC line exceeds ${this.maxLineBytes} bytes; dropping buffer`);
    }
    return messages;
  }

  get bufferedBytes(): number {
    return Buffer.byteLength(this.buffer, "utf8");
  }
}

/** One SSE event: `event` name, concatenated `data`, and a raw `id`. */
export interface SseEvent {
  event: string;
  data: string;
  id?: string;
}

/**
 * Incremental Server-Sent Events parser. Handles CRLF/CR/LF line endings,
 * multi-line `data:`, comments (including keep-alive `:` lines) and the
 * optional `id`/`event` fields. Bounded buffer guards against hostile input.
 */
export class SseParser {
  private buffer = "";
  private eventName = "";
  private dataLines: string[] = [];
  private lastId: string | undefined;
  private readonly maxBytes: number;

  constructor(maxBytes = 64 * 1024 * 1024) {
    this.maxBytes = maxBytes;
  }

  /** Push a chunk and return every event completed by it. */
  push(chunk: string | Buffer): SseEvent[] {
    this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const events: SseEvent[] = [];
    while (true) {
      const match = /\r\n|\r|\n/.exec(this.buffer);
      if (!match) break;
      const index = match.index;
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + match[0].length);
      if (line === "") {
        const event = this.flush();
        if (event) events.push(event);
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") this.eventName = value;
      else if (field === "data") this.dataLines.push(value);
      else if (field === "id") this.lastId = value;
      // `retry` is irrelevant for a request-scoped stream and is ignored.
    }
    if (Buffer.byteLength(this.buffer, "utf8") > this.maxBytes) {
      throw new Error(`SSE buffer exceeds ${this.maxBytes} bytes`);
    }
    return events;
  }

  private flush(): SseEvent | undefined {
    if (this.dataLines.length === 0) {
      this.eventName = "";
      return undefined;
    }
    const event: SseEvent = {
      event: this.eventName === "" ? "message" : this.eventName,
      data: this.dataLines.join("\n"),
      ...(this.lastId !== undefined ? { id: this.lastId } : {}),
    };
    this.eventName = "";
    this.dataLines = [];
    return event;
  }
}

/** A JSON-RPC error surfaced as an exception, keeping the numeric code. */
export class JsonRpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  readonly method: string | undefined;

  constructor(method: string | undefined, error: JsonRpcErrorObject) {
    super(error.message === "" ? `JSON-RPC error ${error.code}` : error.message);
    this.name = "JsonRpcError";
    this.code = error.code;
    this.data = error.data;
    this.method = method;
  }

  get isMethodNotFound(): boolean {
    return this.code === JSONRPC_METHOD_NOT_FOUND;
  }
}

/** Parse an error object from untrusted wire data. */
export function parseJsonRpcError(value: unknown): JsonRpcErrorObject | undefined {
  if (!isRecord(value)) return undefined;
  const code = value["code"];
  const message = value["message"];
  if (typeof code !== "number" || typeof message !== "string") return undefined;
  return { code, message, ...(value["data"] !== undefined ? { data: value["data"] } : {}) };
}

/**
 * Decode one wire message into a typed envelope. Returns undefined for
 * anything that is not a JSON-RPC 2.0 shape, so transports can ignore junk
 * frames without weakening their own types.
 */
export function decodeJsonRpcMessage(value: unknown): JsonRpcMessage | undefined {
  if (!isRecord(value) || value["jsonrpc"] !== "2.0") return undefined;
  const method = value["method"];
  if (typeof method === "string") {
    const id = value["id"];
    const params = isRecord(value["params"]) ? value["params"] : undefined;
    if (isJsonRpcId(id)) {
      return { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) };
    }
    return { jsonrpc: "2.0", method, ...(params ? { params } : {}) };
  }
  const id = value["id"];
  const error = parseJsonRpcError(value["error"]);
  if (error) {
    return { jsonrpc: "2.0", ...(isJsonRpcId(id) ? { id } : {}), error };
  }
  const result = value["result"];
  if (isRecord(result) && isJsonRpcId(id)) {
    return { jsonrpc: "2.0", id, result };
  }
  return undefined;
}
