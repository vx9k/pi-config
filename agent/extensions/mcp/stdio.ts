// stdio.ts — MCP stdio binding over newline-delimited JSON-RPC.
//
// The child process is spawned by the caller (so it can go through pi's
// sandbox runtime) and must already have piped stdio. stdout is protocol-only:
// anything unparsable is logged, never written to stdout, and stderr is kept in
// a bounded ring buffer for diagnostics.

import type { ChildProcess } from "node:child_process";
import { LineRingBuffer } from "../shared/ringbuffer.ts";
import { startTelemetrySpan } from "../shared/telemetry.ts";
import {
  JsonRpcError,
  JsonRpcLineParser,
  decodeJsonRpcMessage,
  encodeJsonRpcLine,
  isRecord,
  parseJsonRpcError,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcNotificationMessage,
  type JsonRpcRequestMessage,
} from "./jsonrpc.ts";

export interface StdioProcessHandle {
  child: ChildProcess;
  kill: (graceMs?: number) => void;
}

export interface StdioTransportOptions {
  server: string;
  spawnProcess: () => Promise<StdioProcessHandle>;
  onNotification: (method: string, params: Record<string, unknown>) => void;
  /** Answer a legacy server-initiated request; undefined sends -32601. */
  onServerRequest?: ((message: JsonRpcRequestMessage) => Promise<Record<string, unknown> | undefined>) | undefined;
  onLog?: ((line: string) => void) | undefined;
  maxStderrLines?: number | undefined;
}

interface Pending {
  method: string;
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  cleanup: (() => void) | undefined;
}

export class StdioTransport {
  readonly kind = "stdio" as const;
  private readonly options: StdioTransportOptions;
  private readonly parser = new JsonRpcLineParser();
  private readonly pending = new Map<JsonRpcId, Pending>();
  private readonly stderrBuffer: LineRingBuffer;
  private handle: StdioProcessHandle | undefined;
  private nextId = 1;
  private closed = false;
  private startPromise: Promise<void> | undefined;

  constructor(options: StdioTransportOptions) {
    this.options = options;
    this.stderrBuffer = new LineRingBuffer(options.maxStderrLines ?? 200);
  }

  get stderrTail(): string {
    return this.stderrBuffer.tail();
  }

  async start(): Promise<void> {
    if (this.startPromise) {
      await this.startPromise;
      return;
    }
    this.startPromise = this.doStart();
    await this.startPromise;
  }

  private async doStart(): Promise<void> {
    const handle = await this.options.spawnProcess();
    this.handle = handle;
    const child = handle.child;
    child.stdout?.on("data", (chunk: Buffer) => {
      this.onStdout(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.onStderr(chunk);
    });
    child.once("error", (err) => {
      this.fail(`process error: ${err.message}`);
    });
    child.once("exit", (code, signal) => {
      this.fail(`exited (${code === null ? (signal ?? "unknown") : String(code)})`);
    });
  }

  private onStderr(chunk: Buffer): void {
    const text = chunk.toString("utf8");
    this.stderrBuffer.push(text);
    for (const line of text.split(/\r?\n/)) {
      if (line.trim() !== "") this.options.onLog?.(`[${this.options.server}] ${line}`);
    }
  }

  private onStdout(chunk: Buffer): void {
    let messages: unknown[];
    try {
      messages = this.parser.push(chunk, (line) => {
        this.options.onLog?.(`[${this.options.server}] non-JSON stdout line ignored (${line.length} chars)`);
      });
    } catch (err) {
      this.fail(`protocol error: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    for (const raw of messages) this.dispatch(raw);
  }

  private dispatch(raw: unknown): void {
    const message = decodeJsonRpcMessage(raw);
    if (!message) return;
    if ("error" in message) {
      const id = message.id;
      if (id === undefined) return;
      const pending = this.pending.get(id);
      if (!pending) return;
      this.settle(id);
      const error = parseJsonRpcError(message.error) ?? { code: -32603, message: "unknown error" };
      pending.reject(new JsonRpcError(pending.method, error));
      return;
    }
    if ("result" in message) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.settle(message.id);
      pending.resolve(message.result);
      return;
    }
    if ("id" in message) {
      void this.answerServerRequest({
        jsonrpc: "2.0",
        id: message.id,
        method: message.method,
        ...(message.params ? { params: message.params } : {}),
      });
      return;
    }
    this.options.onNotification(message.method, message.params ?? {});
  }

  private async answerServerRequest(message: JsonRpcRequestMessage): Promise<void> {
    const handler = this.options.onServerRequest;
    if (!handler) {
      this.write({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: `client does not handle ${message.method}` },
      });
      return;
    }
    try {
      const result = await handler(message);
      if (result === undefined) {
        this.write({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: `client declined ${message.method}` },
        });
        return;
      }
      this.write({ jsonrpc: "2.0", id: message.id, result });
    } catch (err) {
      this.write({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  private settle(id: JsonRpcId): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    pending.cleanup?.();
    this.pending.delete(id);
  }

  private write(message: JsonRpcMessage): void {
    const child = this.handle?.child;
    if (!child?.stdin || child.stdin.destroyed || this.closed) return;
    try {
      child.stdin.write(encodeJsonRpcLine(message));
    } catch (err) {
      this.options.onLog?.(
        `[${this.options.server}] write failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const message: JsonRpcNotificationMessage = {
      jsonrpc: "2.0",
      method,
      ...(params ? { params } : {}),
    };
    this.write(message);
  }

  async request(
    method: string,
    params: Record<string, unknown> | undefined,
    options: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined } = {},
  ): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error(`MCP stdio server "${this.options.server}" is not running`);
    if (options.signal?.aborted) throw new Error("MCP request aborted", { cause: options.signal.reason });
    const id = this.nextId++;
    const span = startTelemetrySpan("mcp.request", { server: this.options.server, method, transport: "stdio" });
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const pending: Pending = { method, resolve, reject, timer: undefined, cleanup: undefined };
      const timeoutMs = options.timeoutMs;
      if (timeoutMs !== undefined && timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.settle(id);
          this.notify("notifications/cancelled", { requestId: id, reason: "timeout" });
          span.end("error", { reason: "timeout" });
          reject(new Error(`MCP ${method} timed out after ${timeoutMs}ms (server ${this.options.server})`));
        }, timeoutMs);
      }
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.settle(id);
        this.notify("notifications/cancelled", { requestId: id, reason: "aborted" });
        span.end("error", { reason: "aborted" });
        reject(
          new Error(`MCP ${method} aborted (server ${this.options.server})`, { cause: abortReason(options.signal) }),
        );
      };
      if (options.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
        pending.cleanup = () => options.signal?.removeEventListener("abort", onAbort);
      }
      this.pending.set(id, {
        ...pending,
        resolve: (value) => {
          span.end("ok");
          resolve(value);
        },
        reject: (error) => {
          span.end("error", { reason: error.message.slice(0, 120) });
          reject(error);
        },
      });
      const message: JsonRpcRequestMessage = {
        jsonrpc: "2.0",
        id,
        method,
        ...(params ? { params } : {}),
      };
      this.write(message);
    });
  }

  /**
   * Start a long-lived request (`subscriptions/listen`). Notifications arrive
   * through the transport callback; the promise settles when the server ends
   * the subscription or the process exits.
   */
  async listen(
    method: string,
    params: Record<string, unknown>,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<void> {
    await this.request(method, params, {
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: 0,
    });
  }

  private fail(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    const detail = this.stderrBuffer.tail(10);
    const error = new Error(`MCP stdio server "${this.options.server}" ${reason}${detail === "" ? "" : `: ${detail}`}`);
    for (const [id, pending] of [...this.pending]) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.cleanup?.();
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  async close(graceMs = 1000): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const handle = this.handle;
    for (const [id, pending] of [...this.pending]) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.cleanup?.();
      this.pending.delete(id);
      pending.reject(new Error(`MCP stdio server "${this.options.server}" closed`));
    }
    try {
      handle?.child.stdin?.end();
    } catch {
      // stdin may already be gone
    }
    if (handle) {
      const exited = await waitForExit(handle.child, 300);
      if (!exited) {
        handle.kill(graceMs);
        await waitForExit(handle.child, graceMs + 500);
      }
    }
  }
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      resolve(value);
    };
    const onExit = () => {
      finish(true);
    };
    const timer = setTimeout(
      () => {
        finish(false);
      },
      Math.max(0, timeoutMs),
    );
    child.once("exit", onExit);
  });
}

function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason;
}

/** Parse a JSON-RPC response body that arrived as a single JSON object. */
export function parseResultBody(value: unknown, method: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`MCP ${method}: response body is not an object`);
  const message = decodeJsonRpcMessage(value);
  if (!message) throw new Error(`MCP ${method}: response is not JSON-RPC 2.0`);
  if ("error" in message) {
    throw new JsonRpcError(method, parseJsonRpcError(message.error) ?? { code: -32603, message: "unknown error" });
  }
  if ("result" in message) return message.result;
  throw new Error(`MCP ${method}: response has no result`);
}
