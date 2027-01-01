// http.ts — Streamable HTTP binding (2026-07-28) plus the legacy GET stream.
//
// Every JSON-RPC message is its own POST. A request's reply is either one JSON
// object or a request-scoped SSE stream (notifications first, then the final
// response). Notifications get 202 with no body. In 2026-07-28 mode there is
// no session header, no GET endpoint and no server-initiated request; the
// legacy adapter may still read a GET stream for servers of earlier revisions.

import { startTelemetrySpan } from "../shared/telemetry.ts";
import {
  JsonRpcError,
  SseParser,
  decodeJsonRpcMessage,
  isJsonRpcId,
  isRecord,
  parseJsonRpcError,
  type JsonRpcMessage,
  type JsonRpcRequestMessage,
} from "./jsonrpc.ts";

export class HttpStatusError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string, method: string) {
    super(`MCP ${method}: HTTP ${status}${body === "" ? "" : ` — ${body.slice(0, 300)}`}`);
    this.name = "HttpStatusError";
    this.status = status;
    this.body = body;
  }
}

export class UnauthorizedError extends Error {
  readonly wwwAuthenticate: string | undefined;
  readonly resourceMetadataUrl: string | undefined;

  constructor(message: string, wwwAuthenticate: string | undefined, resourceMetadataUrl: string | undefined) {
    super(message);
    this.name = "UnauthorizedError";
    this.wwwAuthenticate = wwwAuthenticate;
    this.resourceMetadataUrl = resourceMetadataUrl;
  }
}

export interface HttpTransportOptions {
  server: string;
  url: string;
  protocolVersion: string;
  /** Configured headers (may contain expanded secrets). */
  headers: Record<string, string>;
  onNotification: (method: string, params: Record<string, unknown>) => void;
  onLog?: ((line: string) => void) | undefined;
  /** Extra headers per request, e.g. a freshly refreshed bearer token. */
  authHeaders?: (() => Promise<Record<string, string>>) | undefined;
  /** Legacy servers may send JSON-RPC requests; 2026 servers must not. */
  onServerRequest?: ((message: JsonRpcRequestMessage) => Promise<Record<string, unknown> | undefined>) | undefined;
  allowServerRequests?: boolean | undefined;
  fetchImpl?: typeof fetch | undefined;
  /** Default request timeout; 0 disables. */
  timeoutMs?: number | undefined;
  /** Mirror `MCP-Protocol-Version` (legacy revisions require it after initialize). */
  legacyProtocolHeader?: string | undefined;
}

/** Live state of the legacy protocol session (undefined in 2026-07-28 mode). */
interface LegacySessionState {
  sessionId: string | undefined;
  sendSession: boolean;
  protocolHeader: string | undefined;
}

export interface HttpRequestOptions {
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  /** Standard metadata headers for this request. */
  metadataHeaders?: Record<string, string> | undefined;
}

interface StreamReader {
  read(): Promise<{ readonly done: boolean; readonly value: Uint8Array | undefined }>;
  cancel(): Promise<void>;
}

interface PostedResponse {
  response: Response;
  /** Aborts when the request or body deadline expires (undefined without one). */
  signal: AbortSignal | undefined;
  timedOut: () => boolean;
  /** Clears the deadline; call after the body is consumed or abandoned. */
  cleanup: () => void;
}

function timeoutError(method: string, timeoutMs: number | undefined, cause?: unknown): Error {
  const suffix = timeoutMs !== undefined && timeoutMs > 0 ? ` after ${String(timeoutMs)}ms` : "";
  return cause === undefined
    ? new Error(`MCP ${method} timed out${suffix}`)
    : new Error(`MCP ${method} timed out${suffix}`, { cause });
}

/** Settle with `promise`, or reject as soon as `signal` aborts. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      rejectPromise(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

function readerFor(body: ReadableStream<Uint8Array>): StreamReader {
  const reader: unknown = body.getReader();
  return reader as StreamReader;
}

function noopCleanup(): void {
  // No timeout was created, so there is nothing to clear.
}

function combineSignals(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): {
  signal: AbortSignal | undefined;
  cleanup: () => void;
  timedOut: () => boolean;
} {
  if (timeoutMs === undefined || timeoutMs <= 0) {
    return { signal, cleanup: noopCleanup, timedOut: () => false };
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("timeout"));
  }, timeoutMs);
  const onAbort = () => {
    controller.abort(signal?.reason);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
    timedOut: () => timedOut,
  };
}

async function readBodyText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

export class HttpTransport {
  readonly kind = "http" as const;
  private readonly options: HttpTransportOptions;
  private readonly fetchImpl: typeof fetch;
  private legacy: LegacySessionState = { sessionId: undefined, sendSession: false, protocolHeader: undefined };
  private serverRequestsAllowed: boolean;

  constructor(options: HttpTransportOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.serverRequestsAllowed = options.allowServerRequests ?? false;
  }

  /** No persistent connection state: a request is one POST. */
  start(): Promise<void> {
    return Promise.resolve();
  }

  /** Legacy adapters enable this after `initialize`; 2026-07-28 never does. */
  enableServerRequests(): void {
    this.serverRequestsAllowed = true;
  }

  /** Enable legacy session semantics after an `initialize` response. */
  beginLegacySession(sessionId: string | undefined, protocolVersion?: string): void {
    this.legacy = {
      sessionId,
      sendSession: sessionId !== undefined,
      // Send the version the server negotiated, not the newest one we know:
      // GitHub's hosted server negotiates 2025-06-18, and version-checking
      // middleware can reject a mismatched `MCP-Protocol-Version` header.
      protocolHeader: protocolVersion ?? this.options.legacyProtocolHeader,
    };
  }

  get sessionId(): string | undefined {
    return this.legacy.sessionId;
  }

  /** Terminate a legacy session (HTTP DELETE; ignored by 2026 servers). */
  async deleteSession(): Promise<void> {
    if (!this.legacy.sendSession) return;
    try {
      await this.fetchImpl(this.options.url, {
        method: "DELETE",
        headers: await this.baseHeaders(undefined),
      });
    } catch {
      // Session deletion is best effort.
    }
    this.legacy = { sessionId: undefined, sendSession: false, protocolHeader: undefined };
  }

  private async baseHeaders(metadata: Record<string, string> | undefined): Promise<Record<string, string>> {
    const auth = this.options.authHeaders ? await this.options.authHeaders() : {};
    return {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.options.headers,
      ...auth,
      ...(this.legacy.protocolHeader ? { "MCP-Protocol-Version": this.legacy.protocolHeader } : {}),
      ...(this.legacy.sendSession && this.legacy.sessionId ? { "Mcp-Session-Id": this.legacy.sessionId } : {}),
      ...metadata,
    };
  }

  private log(line: string): void {
    this.options.onLog?.(`[${this.options.server}] ${line}`);
  }

  /**
   * POST one JSON-RPC message. The request deadline stays armed until the
   * caller has consumed the body: a server that answers with headers and then
   * holds an SSE stream open must not be able to stall a connection forever.
   * The caller owns `cleanup()` on success; `post` cleans up on failure.
   */
  private async post(message: JsonRpcMessage, options: HttpRequestOptions): Promise<PostedResponse> {
    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs;
    const combined = combineSignals(options.signal, timeoutMs);
    const method = "method" in message ? message.method : "response";
    try {
      const headers = await this.baseHeaders(options.metadataHeaders);
      const response = await this.fetchImpl(this.options.url, {
        method: "POST",
        headers,
        body: JSON.stringify(message),
        ...(combined.signal ? { signal: combined.signal } : {}),
      });
      if (response.status === 401) {
        const body = await raceAbort(readBodyText(response), combined.signal);
        throw new UnauthorizedError(
          `MCP ${method}: unauthorized${body === "" ? "" : ` (${body.slice(0, 200)})`}`,
          response.headers.get("www-authenticate") ?? undefined,
          response.headers.get("resource-metadata") ?? undefined,
        );
      }
      if (!response.ok) {
        const body = await raceAbort(readBodyText(response), combined.signal);
        const parsed = parseErrorBody(body, method);
        if (parsed) throw parsed;
        throw new HttpStatusError(response.status, body, method);
      }
      const sessionId = response.headers.get("mcp-session-id");
      if (sessionId) {
        this.legacy = { ...this.legacy, sessionId };
      }
      return { response, signal: combined.signal, timedOut: combined.timedOut, cleanup: combined.cleanup };
    } catch (err) {
      combined.cleanup();
      if (combined.timedOut()) throw timeoutError(method, timeoutMs, err);
      throw err;
    }
  }

  /** Send a notification; 202/2xx are both accepted. */
  async notify(message: JsonRpcMessage, options: HttpRequestOptions = {}): Promise<void> {
    const method = "method" in message ? message.method : "notification";
    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs;
    const posted = await this.post(message, options);
    try {
      // A notification has no response body worth reading. Cancel it instead of
      // draining: a server that answers 200 with a long-lived SSE stream would
      // otherwise stall the caller (GitHub's hosted MCP does this for
      // `notifications/initialized`). The deadline above still covers headers.
      await posted.response.body?.cancel();
    } catch {
      // Cancelling is best effort; the status check below still applies.
    } finally {
      posted.cleanup();
    }
    if (posted.timedOut()) throw timeoutError(method, timeoutMs);
    if (posted.response.status !== 202 && posted.response.status !== 204 && !posted.response.ok) {
      throw new HttpStatusError(posted.response.status, "", method);
    }
  }

  /** Send a request and return its final result. */
  async request(message: JsonRpcRequestMessage, options: HttpRequestOptions = {}): Promise<Record<string, unknown>> {
    const span = startTelemetrySpan("mcp.request", {
      server: this.options.server,
      method: message.method,
      transport: "http",
    });
    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs;
    let posted: PostedResponse | undefined;
    try {
      posted = await this.post(message, options);
      const response = posted.response;
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("text/event-stream")) {
        const result = await this.readSseResponse(response, message, posted.signal);
        span.end("ok");
        return result;
      }
      const body: unknown = await raceAbort(response.json(), posted.signal).catch(() => undefined);
      const result = this.decodeSingleResponse(body, message);
      span.end("ok");
      return result;
    } catch (err) {
      span.end("error", { reason: err instanceof Error ? err.message.slice(0, 120) : "unknown" });
      if (posted?.timedOut() === true) throw timeoutError(message.method, timeoutMs, err);
      throw err;
    } finally {
      posted?.cleanup();
    }
  }

  private decodeSingleResponse(body: unknown, message: JsonRpcRequestMessage): Record<string, unknown> {
    const decoded = decodeJsonRpcMessage(body);
    if (!decoded) throw new Error(`MCP ${message.method}: response body is not a JSON-RPC message`);
    if ("error" in decoded) {
      throw new JsonRpcError(
        message.method,
        parseJsonRpcError(decoded.error) ?? { code: -32603, message: "unknown error" },
      );
    }
    if ("result" in decoded) {
      if (decoded.id !== message.id) {
        throw new Error(
          `MCP ${message.method}: response id ${String(decoded.id)} does not match request id ${String(message.id)}`,
        );
      }
      return decoded.result;
    }
    throw new Error(`MCP ${message.method}: server returned a notification instead of a response`);
  }

  private async readSseResponse(
    response: Response,
    message: JsonRpcRequestMessage,
    signal: AbortSignal | undefined,
  ): Promise<Record<string, unknown>> {
    const body = response.body;
    if (!body) throw new Error(`MCP ${message.method}: SSE response has no body`);
    const reader = readerFor(body);
    const sse = new SseParser();
    const decoder = new TextDecoder();
    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (true) {
        if (signal?.aborted) throw new Error(`MCP ${message.method} aborted`);
        const chunk = await reader.read();
        if (chunk.done) break;
        if (!chunk.value) continue;
        for (const event of sse.push(decoder.decode(chunk.value, { stream: true }))) {
          if (event.data.trim() === "") continue;
          const parsed = parseEventJson(event.data);
          if (parsed === undefined) {
            this.log(`ignored unparsable SSE event (${event.event})`);
            continue;
          }
          const decoded = decodeJsonRpcMessage(parsed);
          if (!decoded) continue;
          if ("error" in decoded) {
            throw new JsonRpcError(
              message.method,
              parseJsonRpcError(decoded.error) ?? { code: -32603, message: "unknown error" },
            );
          }
          if ("result" in decoded) {
            if (decoded.id === message.id || !this.serverRequestsAllowed) {
              return decoded.result;
            }
            continue;
          }
          if ("method" in decoded) {
            if ("id" in decoded) {
              if (this.serverRequestsAllowed) {
                await this.answerServerRequest(decoded);
              } else {
                this.log(`ignored server-initiated request ${decoded.method} on a 2026-07-28 stream`);
              }
              continue;
            }
            this.options.onNotification(decoded.method, decoded.params ?? {});
          }
        }
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await reader.cancel().catch(() => undefined);
    }
    if (signal?.aborted) {
      throw new Error(`MCP ${message.method} aborted`, { cause: signal.reason });
    }
    throw new Error(`MCP ${message.method}: stream closed before the response`);
  }

  private async answerServerRequest(message: JsonRpcRequestMessage): Promise<void> {
    const handler = this.options.onServerRequest;
    const response: JsonRpcMessage = handler
      ? await handler(message).then((result) => ({
          jsonrpc: "2.0" as const,
          id: message.id,
          ...(result === undefined
            ? { error: { code: -32601, message: `client declined ${message.method}` } }
            : { result }),
        }))
      : {
          jsonrpc: "2.0" as const,
          id: message.id,
          error: { code: -32601, message: `client does not handle ${message.method}` },
        };
    await this.notify(response, { timeoutMs: 10_000 });
  }

  /**
   * Open a long-lived POST stream (`subscriptions/listen`). Notifications are
   * dispatched until the server ends the stream or the caller aborts.
   */
  async listen(message: JsonRpcRequestMessage, options: HttpRequestOptions = {}): Promise<void> {
    const posted = await this.post(message, options);
    // A listen stream is long-lived by design: the deadline covers the headers,
    // and the caller aborts the stream through its own signal.
    posted.cleanup();
    const response = posted.response;
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream")) {
      // The server answered the listen request as plain JSON or not at all.
      await response.arrayBuffer().catch(() => undefined);
      if (!contentType.includes("application/json")) return;
      const body: unknown = await response.json().catch(() => undefined);
      const decoded = decodeJsonRpcMessage(body);
      if (decoded && "error" in decoded) {
        throw new JsonRpcError(
          message.method,
          parseJsonRpcError(decoded.error) ?? { code: -32603, message: "unknown error" },
        );
      }
      return;
    }
    const body = response.body;
    if (!body) return;
    const reader = readerFor(body);
    const sse = new SseParser();
    const decoder = new TextDecoder();
    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (true) {
        if (options.signal?.aborted) return;
        const chunk = await reader.read();
        if (chunk.done) return;
        if (!chunk.value) continue;
        for (const event of sse.push(decoder.decode(chunk.value, { stream: true }))) {
          if (event.data.trim() === "") continue;
          const parsed = parseEventJson(event.data);
          const decoded = parsed === undefined ? undefined : decodeJsonRpcMessage(parsed);
          if (!decoded) continue;
          if ("result" in decoded || "error" in decoded) return;
          if ("method" in decoded && !("id" in decoded)) {
            this.options.onNotification(decoded.method, decoded.params ?? {});
          }
        }
      }
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      await reader.cancel().catch(() => undefined);
    }
  }

  /**
   * Legacy (2025-11-25) standalone GET SSE stream, used for server messages
   * that are not tied to a request. 2026-07-28 servers answer 405 here and the
   * caller simply skips it.
   */
  async openLegacyGetStream(options: { signal?: AbortSignal | undefined } = {}): Promise<boolean> {
    const headers = await this.baseHeaders(undefined);
    const response = await this.fetchImpl(this.options.url, {
      method: "GET",
      headers: { ...headers, Accept: "text/event-stream" },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (response.status === 405 || response.status === 404) {
      await response.arrayBuffer().catch(() => undefined);
      return false;
    }
    if (!response.ok) {
      await response.arrayBuffer().catch(() => undefined);
      return false;
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream")) {
      await response.arrayBuffer().catch(() => undefined);
      return false;
    }
    const body = response.body;
    if (!body) return false;
    const reader = readerFor(body);
    const sse = new SseParser();
    const decoder = new TextDecoder();
    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    void (async () => {
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) return;
          if (!chunk.value) continue;
          for (const event of sse.push(decoder.decode(chunk.value, { stream: true }))) {
            const parsed = parseEventJson(event.data);
            const decoded = parsed === undefined ? undefined : decodeJsonRpcMessage(parsed);
            if (!decoded || !("method" in decoded)) continue;
            if ("id" in decoded && isJsonRpcId(decoded.id)) {
              await this.answerServerRequest({
                jsonrpc: "2.0",
                id: decoded.id,
                method: decoded.method,
                ...(decoded.params ? { params: decoded.params } : {}),
              });
              continue;
            }
            this.options.onNotification(decoded.method, decoded.params ?? {});
          }
        }
      } catch {
        // A dropped legacy stream is not fatal: calls reconnect on demand.
      } finally {
        options.signal?.removeEventListener("abort", onAbort);
        await reader.cancel().catch(() => undefined);
      }
    })();
    return true;
  }

  async close(): Promise<void> {
    // No persistent connection state: each POST is independent.
  }
}

function parseEventJson(data: string): unknown {
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return undefined;
  }
}

function parseErrorBody(body: string, method: string): Error | undefined {
  if (body.trim() === "") return undefined;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!isRecord(parsed)) return undefined;
    const error = parseJsonRpcError(parsed["error"]);
    if (!error) return undefined;
    return new JsonRpcError(method, error);
  } catch {
    return undefined;
  }
}
