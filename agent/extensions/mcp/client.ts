// client.ts — one MCP server connection: negotiation, requests, caching,
// pagination, MRTR, subscriptions, tasks, progress and cancellation.
//
// The connection speaks exactly one wire dialect at a time. `"2026-07-28"`
// sends the per-request `_meta` envelope and metadata headers and never sends
// `initialize`, `ping` or `Mcp-Session-Id`; `"2025-11-25"` runs the legacy
// handshake and may answer server-initiated requests. Negotiation happens once
// per connection and cannot be changed afterwards.

import { spawn, type ChildProcess } from "node:child_process";
import { basename } from "node:path";
import { createSandboxRuntime, findExecutable, killProcessTree, spawnSandboxedProcess } from "../shared/sandbox.ts";
import { hostPlatform, planHostLaunch } from "../shared/runtime.ts";
import { emitTelemetry } from "../shared/telemetry.ts";
import { CachedLoader, TtlCache, type CacheStats } from "./cache.ts";
import {
  effectiveExposure,
  serverEnvironment,
  type McpHttpServerConfig,
  type McpClientSettings,
  type McpServerConfig,
  type McpStdioServerConfig,
} from "./config.ts";
import { HttpTransport, UnauthorizedError, type HttpRequestOptions } from "./http.ts";
import { JsonRpcError, isRecord, type JsonRpcMessage } from "./jsonrpc.ts";
import {
  legacyInitializeParams,
  legacyPingMethod,
  parseLegacyInitializeResult,
  rootsResult,
  shouldFallBackToLegacy,
} from "./legacy.ts";
import { resolveInputRequired, type InputContext, type InputHandler, type InputResponseParams } from "./mrtr.ts";
import { collectPages, type CollectedPages, type Page } from "./pagination.ts";
import {
  EXT_TASKS,
  META_SUBSCRIPTION_ID,
  PROTOCOL_2026,
  PROTOCOL_LEGACY,
  buildRequestMeta,
  buildStreamableHttpHeaders,
  collectMcpHeaderParams,
  isMcpAppResource,
  parseCallToolResult,
  parseContentBlock,
  parsePrompt,
  parseResource,
  parseResourceContents,
  parseResourceTemplate,
  parseToolDefinition,
  readCacheHints,
  type McpCallToolResult,
  type McpCacheHints,
  type McpClientCapabilities,
  type McpContentBlock,
  type McpHeaderParam,
  type McpImplementation,
  type McpPrompt,
  type McpProtocolVersion,
  type McpResource,
  type McpResourceContents,
  type McpResourceTemplate,
  type McpServerCapabilities,
  type McpToolDefinition,
  validateStructuredContent,
  type SchemaIssue,
} from "./protocol.ts";
import { StdioTransport, type StdioProcessHandle } from "./stdio.ts";
import { pollTask, supportsTasks, taskHandleFromResult, type TaskHandle, type TaskSnapshot } from "./tasks.ts";
import { pathToFileUri } from "../shared/platform.ts";

export type McpConnectionStatus = "idle" | "connecting" | "connected" | "failed" | "closed";

export interface McpProgressUpdate {
  token: string | number;
  progress: number;
  total: number | undefined;
  message: string | undefined;
}

export interface McpConnectionEvents {
  onLog?: ((line: string) => void) | undefined;
  /** Tool definitions changed (list_changed, reconnect, refresh). */
  onToolsChanged?: (() => void) | undefined;
  onResourcesChanged?: (() => void) | undefined;
  onPromptsChanged?: (() => void) | undefined;
  onProgress?: ((update: McpProgressUpdate) => void) | undefined;
  onTaskUpdate?: ((snapshot: TaskSnapshot) => void) | undefined;
  onNotification?: ((method: string, params: Record<string, unknown>) => void) | undefined;
}

export interface McpOAuthHooks {
  /** Returns Authorization headers when a token is available. */
  authHeaders: () => Promise<Record<string, string> | undefined>;
  /** Interactive sign-in; resolves once a token is stored. */
  login: () => Promise<void>;
  /** True when the hook can start an interactive login. */
  interactive: boolean;
}

export interface McpConnectionOptions {
  server: McpServerConfig;
  settings: McpClientSettings;
  agentDir: string;
  workspace: string;
  events?: McpConnectionEvents | undefined;
  /** Test seam: spawn a stdio process without the sandbox. */
  spawnProcess?: (() => Promise<StdioProcessHandle>) | undefined;
  fetchImpl?: typeof fetch | undefined;
  oauth?: McpOAuthHooks | undefined;
  /** Answers `elicitation/create` MRTR requests. */
  elicit?:
    | ((message: string, requestedSchema: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>)
    | undefined;
}

export interface McpToolCallOutcome {
  result: McpCallToolResult;
  raw: Record<string, unknown>;
  task: TaskHandle | undefined;
  /** Output-schema validation issues (empty when there is no outputSchema). */
  issues: SchemaIssue[];
}

export interface McpServerInfo {
  name: string;
  version: string;
  title?: string | undefined;
}

/** Jittered exponential backoff for subscription reconnects. */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(60_000, 500 * 2 ** Math.max(0, attempt - 1));
  return Math.round(base * (0.5 + random() * 0.5));
}

function progressTokenString(value: number): string {
  return `pi-${value}`;
}

function pageItems<T>(result: Record<string, unknown>, key: string, parse: (item: unknown) => T | undefined): Page<T> {
  const items: T[] = [];
  const raw = result[key];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const parsed = parse(entry);
      if (parsed !== undefined) items.push(parsed);
    }
  }
  const next = result["nextCursor"];
  return {
    items,
    ...(typeof next === "string" && next !== "" ? { nextCursor: next } : {}),
    hints: readCacheHints(result),
  };
}

export class McpConnection {
  readonly server: McpServerConfig;
  private readonly settings: McpClientSettings;
  private readonly agentDir: string;
  private readonly workspace: string;
  private readonly events: McpConnectionEvents;
  private readonly options: McpConnectionOptions;

  private status: McpConnectionStatus = "idle";
  private mode: McpProtocolVersion = PROTOCOL_2026;
  private capabilities: McpServerCapabilities = {};
  private serverInfo: McpServerInfo | undefined;
  private instructions: string | undefined;
  private negotiatedVersion: string | undefined;
  private connectPromise: Promise<void> | undefined;
  private lastError: string | undefined;
  private transport: StdioTransport | HttpTransport | undefined;
  private subscription: AbortController | undefined;
  private nextProgressToken = 1;
  private readonly progressHandlers = new Map<string | number, (update: McpProgressUpdate) => void>();
  private readonly toolHeaderParams = new Map<string, readonly McpHeaderParam[]>();
  private readonly toolDefinitions = new Map<string, McpToolDefinition>();
  private readonly toolCache = new CachedLoader<McpToolDefinition[]>(new TtlCache<McpToolDefinition[]>());
  private readonly resourceCache = new CachedLoader<McpResource[]>(new TtlCache<McpResource[]>());
  private readonly templateCache = new CachedLoader<McpResourceTemplate[]>(new TtlCache<McpResourceTemplate[]>());
  private readonly promptCache = new CachedLoader<McpPrompt[]>(new TtlCache<McpPrompt[]>());
  private readonly readCache = new TtlCache<McpResourceContents[]>();
  private lastUsedAt = Date.now();

  constructor(options: McpConnectionOptions) {
    this.options = options;
    this.server = options.server;
    this.settings = options.settings;
    this.agentDir = options.agentDir;
    this.workspace = options.workspace;
    this.events = options.events ?? {};
  }

  // ---------------------------------------------------------------- state --

  get statusValue(): McpConnectionStatus {
    return this.status;
  }

  get protocolMode(): McpProtocolVersion {
    return this.mode;
  }

  get effectiveProtocolVersion(): string {
    return this.negotiatedVersion ?? this.mode;
  }

  get capabilitiesValue(): McpServerCapabilities {
    return this.capabilities;
  }

  get info(): McpServerInfo | undefined {
    return this.serverInfo;
  }

  get instructionsText(): string | undefined {
    return this.instructions;
  }

  get errorText(): string | undefined {
    return this.lastError;
  }

  get isConnected(): boolean {
    return this.status === "connected";
  }

  get lastUsed(): number {
    return this.lastUsedAt;
  }

  get cacheStats(): { tools: CacheStats; resources: CacheStats; prompts: CacheStats; reads: CacheStats } {
    return {
      tools: this.toolCache.stats(),
      resources: this.resourceCache.stats(),
      prompts: this.promptCache.stats(),
      reads: this.readCache.stats(),
    };
  }

  private log(line: string): void {
    this.events.onLog?.(`[${this.server.name}] ${line}`);
  }

  // -------------------------------------------------------------- connect --

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.status === "connected") return;
    if (this.connectPromise) {
      await this.connectPromise;
      return;
    }
    this.connectPromise = this.doConnect(signal);
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = undefined;
    }
  }

  private clientInfo(): McpImplementation {
    return { name: "pi", version: "1.0.0", title: "pi MCP client", description: "Stateless MCP client for pi" };
  }

  private clientCapabilities(): McpClientCapabilities {
    return {
      ...(this.settings.serveRoots ? { roots: {} } : {}),
      extensions: { [EXT_TASKS]: {} },
    };
  }

  private async doConnect(signal?: AbortSignal): Promise<void> {
    this.status = "connecting";
    this.lastError = undefined;
    emitTelemetry({ name: "mcp.connect", attributes: { server: this.server.name, transport: this.server.kind } });
    try {
      this.transport = this.createTransport();
      await this.transport.start();
      if (this.server.protocol === PROTOCOL_LEGACY) {
        await this.initializeLegacy(signal);
      } else {
        try {
          await this.discover2026(signal);
          this.mode = PROTOCOL_2026;
        } catch (err) {
          if (this.server.protocol === PROTOCOL_2026 || !shouldFallBackToLegacy(err)) {
            throw err;
          }
          this.log(`2026-07-28 discovery failed (${describeError(err)}); falling back to ${PROTOCOL_LEGACY}`);
          await this.restartTransport();
          await this.initializeLegacy(signal);
        }
      }
      this.status = "connected";
      this.lastUsedAt = Date.now();
      // Re-populate tool metadata (output schemas, x-mcp-header params) for
      // this connection; a cached list costs no request.
      if (this.capabilities.tools !== undefined || this.mode === PROTOCOL_LEGACY) {
        await this.listTools(signal).catch((err: unknown) => {
          this.log(`tools/list failed: ${describeError(err)}`);
        });
      }
      this.startSubscription();
    } catch (err) {
      this.status = "failed";
      this.lastError = describeError(err);
      await this.closeTransport();
      throw err;
    }
  }

  /** A stdio server that exits on an unknown method needs a fresh process. */
  private async restartTransport(): Promise<void> {
    await this.closeTransport();
    this.transport = this.createTransport();
    await this.transport.start();
  }

  private createTransport(): StdioTransport | HttpTransport {
    if (this.server.kind === "http") {
      return new HttpTransport({
        server: this.server.name,
        url: this.server.url,
        protocolVersion: PROTOCOL_2026,
        headers: this.server.headers,
        onNotification: (method, params) => {
          this.handleNotification(method, params);
        },
        onLog: (line) => {
          this.log(line);
        },
        ...(this.options.oauth ? { authHeaders: () => this.authHeaders() } : {}),
        onServerRequest: (message) => this.handleServerRequest(message.method, message.params ?? {}),
        allowServerRequests: this.server.protocol === PROTOCOL_LEGACY,
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        timeoutMs: this.server.timeoutSec * 1000,
        legacyProtocolHeader: PROTOCOL_LEGACY,
      });
    }
    return new StdioTransport({
      server: this.server.name,
      spawnProcess: () => this.spawnStdioServer(),
      onNotification: (method, params) => {
        this.handleNotification(method, params);
      },
      onLog: (line) => {
        this.log(line);
      },
      onServerRequest: (message) => this.handleServerRequest(message.method, message.params ?? {}),
    });
  }

  private async authHeaders(): Promise<Record<string, string>> {
    const oauth = this.options.oauth;
    if (!oauth) return {};
    const headers = await oauth.authHeaders();
    if (!headers) return {};
    return headers;
  }

  private async spawnStdioServer(): Promise<StdioProcessHandle> {
    const injected = this.options.spawnProcess;
    if (injected) return await injected();
    const server = this.server;
    if (server.kind !== "stdio") throw new Error("internal: stdio spawn for an HTTP server");
    const executable = findExecutable(server.command) ?? server.command;
    const argv = [executable, ...server.args];
    const env = serverEnvironment(server, this.settings);
    if (server.sandbox) {
      const runtime = await createSandboxRuntime(this.agentDir, this.workspace);
      const spawned = await spawnSandboxedProcess({
        agentDir: this.agentDir,
        workspace: this.workspace,
        cwd: server.cwd ?? this.workspace,
        network: server.network,
        extraReadOnly: server.extraReadOnly,
        extraWritable: server.extraWritable,
        env,
        argv,
        hostname: "pi-mcp",
        kind: `mcp-${server.name}`,
        runtime,
      });
      return { child: spawned.child, kill: spawned.kill };
    }
    return spawnUnsandboxed(server, env, argv);
  }

  private async discover2026(signal?: AbortSignal): Promise<void> {
    // Discovery is a probe: a POST-only legacy server may hold the SSE stream
    // open instead of answering `server/discover`. Keep it short so the legacy
    // fallback is not delayed by the regular request timeout.
    const result = await this.request2026(
      "server/discover",
      {},
      {
        signal,
        timeoutMs: Math.min(this.server.timeoutSec * 1000, 10_000),
      },
    );
    const versions = result["supportedVersions"];
    if (Array.isArray(versions) && versions.every((entry) => typeof entry === "string")) {
      const supported = versions.filter((entry): entry is string => typeof entry === "string");
      if (supported.length > 0 && !supported.includes(PROTOCOL_2026)) {
        throw new JsonRpcError("server/discover", {
          code: -32022,
          message: `server does not support ${PROTOCOL_2026}`,
          data: { supported },
        });
      }
    }
    this.applyServerMetadata(result);
    this.negotiatedVersion = PROTOCOL_2026;
  }

  private applyServerMetadata(result: Record<string, unknown>): void {
    const capabilities = result["capabilities"];
    this.capabilities = isRecord(capabilities) ? capabilities : {};
    const info = result["_meta"];
    const rawServerInfo = isRecord(info) ? info["io.modelcontextprotocol/serverInfo"] : undefined;
    this.serverInfo = parseServerInfo(rawServerInfo);
    const instructions = result["instructions"];
    this.instructions = typeof instructions === "string" ? instructions : undefined;
  }

  private rootsList(): Record<string, unknown> {
    return rootsResult([{ uri: pathToFileUri(this.workspace, hostPlatform()), name: basename(this.workspace) }]);
  }

  private async initializeLegacy(signal?: AbortSignal): Promise<void> {
    this.mode = PROTOCOL_LEGACY;
    const params = legacyInitializeParams({
      clientInfo: this.clientInfo(),
      workspaceUri: pathToFileUri(this.workspace, hostPlatform()),
      serveRoots: this.settings.serveRoots,
    });
    const result = await this.requestLegacy("initialize", params, {
      signal,
      timeoutMs: this.server.timeoutSec * 1000,
    });
    const parsed = parseLegacyInitializeResult(result);
    this.capabilities = parsed.capabilities;
    this.serverInfo = parsed.serverInfo ? toServerInfo(parsed.serverInfo) : undefined;
    this.instructions = parsed.instructions;
    this.negotiatedVersion = parsed.protocolVersion;
    const http = this.transport;
    if (http?.kind === "http") {
      http.enableServerRequests();
      http.beginLegacySession(http.sessionId, parsed.protocolVersion);
    }
    if (this.transport?.kind === "stdio") this.transport.notify("notifications/initialized", {});
    else if (http?.kind === "http") await http.notify({ jsonrpc: "2.0", method: "notifications/initialized" });
    // A legacy GET stream carries server messages that are not request-scoped.
    if (http?.kind === "http") {
      const controller = new AbortController();
      this.subscription = controller;
      void http.openLegacyGetStream({ signal: controller.signal }).catch(() => undefined);
    }
  }

  private startSubscription(): void {
    if (!this.settings.subscriptions || this.mode !== PROTOCOL_2026) return;
    const caps = this.capabilities;
    const wants =
      caps.tools?.listChanged === true ||
      caps.prompts?.listChanged === true ||
      caps.resources?.listChanged === true ||
      caps.resources?.subscribe === true;
    if (!wants) return;
    const controller = new AbortController();
    this.subscription?.abort();
    this.subscription = controller;
    void this.subscriptionLoop(controller).catch(() => undefined);
  }

  private async subscriptionLoop(controller: AbortController): Promise<void> {
    const filter = {
      toolsListChanged: this.capabilities.tools?.listChanged === true,
      promptsListChanged: this.capabilities.prompts?.listChanged === true,
      resourcesListChanged: this.capabilities.resources?.listChanged === true,
    };
    let attempt = 0;
    while (!controller.signal.aborted && this.status === "connected") {
      try {
        await this.listen2026("subscriptions/listen", { notifications: filter }, controller.signal);
        attempt = 0;
      } catch (err) {
        if (signalAborted(controller.signal)) return;
        this.log(`subscription stream ended (${describeError(err)})`);
      }
      if (signalAborted(controller.signal)) return;
      attempt += 1;
      await sleep(backoffDelay(attempt));
    }
  }

  // -------------------------------------------------------------- requests --

  private requestMeta(progressToken: string | number | undefined): Record<string, unknown> | undefined {
    if (this.mode !== PROTOCOL_2026) {
      return progressToken === undefined ? undefined : { progressToken };
    }
    return buildRequestMeta(this.clientInfo(), this.clientCapabilities(), progressToken);
  }

  private headersFor(
    method: string,
    options: { name?: string | undefined; arguments?: unknown; headerParams?: readonly McpHeaderParam[] | undefined },
  ): Record<string, string> | undefined {
    if (this.mode !== PROTOCOL_2026) return undefined;
    return buildStreamableHttpHeaders({
      protocolVersion: PROTOCOL_2026,
      method,
      name: options.name,
      arguments: options.arguments,
      headerParams: options.headerParams,
    });
  }

  /**
   * One HTTP round trip for a 2026 request (used both for the envelope and for
   * retries carrying `inputResponses`), with a single OAuth re-login on 401.
   */
  private async request2026(
    method: string,
    params: Record<string, unknown>,
    options: {
      signal?: AbortSignal | undefined;
      timeoutMs?: number | undefined;
      name?: string | undefined;
      arguments?: unknown;
      headerParams?: readonly McpHeaderParam[] | undefined;
      progressToken?: string | number | undefined;
    },
  ): Promise<Record<string, unknown>> {
    const meta = this.requestMeta(options.progressToken);
    const fullParams: Record<string, unknown> = { ...params, ...(meta ? { _meta: meta } : {}) };
    const headers = this.headersFor(method, options);
    return await this.sendRequest(method, fullParams, {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(headers ? { metadataHeaders: headers } : {}),
    });
  }

  private async requestLegacy(
    method: string,
    params: Record<string, unknown>,
    options: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined },
  ): Promise<Record<string, unknown>> {
    return await this.sendRequest(method, params, {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
  }

  private async sendRequest(
    method: string,
    params: Record<string, unknown>,
    options: HttpRequestOptions,
  ): Promise<Record<string, unknown>> {
    this.lastUsedAt = Date.now();
    const transport = this.transport;
    if (!transport) throw new Error(`MCP server ${this.server.name} is not connected`);
    try {
      if (transport.kind === "stdio") {
        return await transport.request(method, params, {
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        });
      }
      return await transport.request({ jsonrpc: "2.0", id: this.nextRequestId(), method, params }, options);
    } catch (err) {
      if (err instanceof UnauthorizedError && this.options.oauth?.interactive) {
        this.log("server rejected the token; starting interactive OAuth login");
        await this.options.oauth.login();
        const transportRetry = this.transport;
        if (!transportRetry) throw err;
        if (transportRetry.kind === "stdio") throw err;
        return await transportRetry.request({ jsonrpc: "2.0", id: this.nextRequestId(), method, params }, options);
      }
      throw err;
    }
  }

  private legacyId = 1;
  private nextRequestId(): number {
    this.legacyId += 1;
    return this.legacyId;
  }

  private async listen2026(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<void> {
    const transport = this.transport;
    if (!transport) return;
    const meta = this.requestMeta(undefined);
    const fullParams = { ...params, ...(meta ? { _meta: meta } : {}) };
    const headers = this.headersFor(method, {});
    if (transport.kind === "stdio") {
      await transport.listen(method, fullParams, { signal });
      return;
    }
    await transport.listen(
      { jsonrpc: "2.0", id: this.nextRequestId(), method, params: fullParams },
      { signal, ...(headers ? { metadataHeaders: headers } : {}) },
    );
  }

  /**
   * Request with MRTR handling. Only 2026-07-28 uses MRTR; legacy servers send
   * server-initiated requests through the transport instead.
   */
  private async requestWithInput(
    method: string,
    params: Record<string, unknown>,
    options: {
      signal?: AbortSignal | undefined;
      timeoutMs?: number | undefined;
      name?: string | undefined;
      arguments?: unknown;
      headerParams?: readonly McpHeaderParam[] | undefined;
      progressToken?: string | number | undefined;
    },
  ): Promise<Record<string, unknown>> {
    if (this.mode !== PROTOCOL_2026) {
      const legacyParams =
        options.progressToken === undefined ? params : { ...params, _meta: { progressToken: options.progressToken } };
      return await this.requestLegacy(method, legacyParams, options);
    }
    const handlers = this.inputHandlers();
    return await resolveInputRequired(
      async (extra: InputResponseParams | undefined) =>
        await this.request2026(
          method,
          { ...params, ...(extra ?? {}) },
          {
            ...options,
            timeoutMs: options.timeoutMs,
            progressToken: options.progressToken,
          },
        ),
      {
        server: this.server.name,
        method,
        maxRounds: this.settings.maxMrtrRounds,
        handlers,
        ...(options.signal ? { signal: options.signal } : {}),
        onRound: (round, input) => {
          this.log(`MRTR round ${round}: ${Object.keys(input.inputRequests).join(", ") || "state only"}`);
        },
      },
    );
  }

  private inputHandlers(): Record<string, InputHandler | undefined> {
    const elicit = this.options.elicit;
    return {
      "roots/list": (_request: unknown, _context: InputContext) =>
        Promise.resolve(this.settings.serveRoots ? this.rootsList() : undefined),
      "elicitation/create": async (request) => {
        if (!elicit) return undefined;
        const params = request.params ?? {};
        const message = typeof params["message"] === "string" ? params["message"] : "MCP server requests input";
        const schema = isRecord(params["requestedSchema"]) ? params["requestedSchema"] : {};
        return await elicit(message, schema);
      },
      // Sampling is not implemented: fail the call with a precise message
      // instead of advertising a capability this client cannot honour.
      "sampling/createMessage": undefined,
    };
  }

  // ----------------------------------------------------------- server side --

  private async handleServerRequest(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    if (method === "roots/list") {
      if (!this.settings.serveRoots) return undefined;
      return this.rootsList();
    }
    if (method === "ping") return {};
    if (method === "elicitation/create") {
      const elicit = this.options.elicit;
      if (!elicit) return undefined;
      const message = typeof params["message"] === "string" ? params["message"] : "MCP server requests input";
      const schema = isRecord(params["requestedSchema"]) ? params["requestedSchema"] : {};
      return await elicit(message, schema);
    }
    return undefined;
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    this.events.onNotification?.(method, params);
    if (method === "notifications/progress") {
      const token = params["progressToken"];
      const progress = params["progress"];
      if ((typeof token === "string" || typeof token === "number") && typeof progress === "number") {
        const update: McpProgressUpdate = {
          token,
          progress,
          total: typeof params["total"] === "number" ? params["total"] : undefined,
          message: typeof params["message"] === "string" ? params["message"] : undefined,
        };
        this.progressHandlers.get(token)?.(update);
        this.events.onProgress?.(update);
      }
      return;
    }
    if (method === "notifications/tools/list_changed") {
      this.invalidateTools();
      this.events.onToolsChanged?.();
      return;
    }
    if (method === "notifications/resources/list_changed") {
      this.invalidateResources();
      this.events.onResourcesChanged?.();
      return;
    }
    if (method === "notifications/resources/updated") {
      const uri = params["uri"];
      if (typeof uri === "string") this.readCache.delete(`${this.server.name}:${uri}`);
      this.events.onResourcesChanged?.();
      return;
    }
    if (method === "notifications/prompts/list_changed") {
      this.invalidatePrompts();
      this.events.onPromptsChanged?.();
      return;
    }
    if (method === "notifications/subscriptions/acknowledged") {
      const subscriptionId = params[META_SUBSCRIPTION_ID];
      this.log(
        `subscription acknowledged (${typeof subscriptionId === "string" || typeof subscriptionId === "number" ? String(subscriptionId) : "?"})`,
      );
      return;
    }
    if (method === "notifications/message") {
      const data = params["data"];
      this.log(`server log: ${typeof data === "string" ? data : JSON.stringify(data ?? "")}`);
    }
  }

  private invalidateTools(): void {
    this.toolCache.invalidate();
    this.toolDefinitions.clear();
    this.toolHeaderParams.clear();
  }

  private invalidateResources(): void {
    this.resourceCache.invalidate();
    this.templateCache.invalidate();
    this.readCache.clear();
  }

  private invalidatePrompts(): void {
    this.promptCache.invalidate();
  }

  /** Drop cached lists (after `/mcp refresh` or a reconnect). */
  invalidateAll(): void {
    this.invalidateTools();
    this.invalidateResources();
    this.invalidatePrompts();
  }

  // --------------------------------------------------------------- lists --

  private async collect<T>(
    method: string,
    key: string,
    parse: (item: unknown) => T | undefined,
    signal?: AbortSignal,
  ): Promise<CollectedPages<T>> {
    return await collectPages<T>(
      async (cursor) =>
        pageItems(await this.request2026OrLegacy(method, cursor === undefined ? {} : { cursor }, signal), key, parse),
      { maxPages: this.settings.maxPages },
    );
  }

  private rememberTools(tools: readonly McpToolDefinition[]): void {
    this.toolDefinitions.clear();
    this.toolHeaderParams.clear();
    for (const tool of tools) {
      this.toolDefinitions.set(tool.name, tool);
      const headerParams = collectMcpHeaderParams(tool.inputSchema);
      if (!headerParams.error) this.toolHeaderParams.set(tool.name, headerParams.params);
    }
  }

  private async request2026OrLegacy(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (this.mode === PROTOCOL_2026) {
      return await this.request2026(method, params, { signal, timeoutMs: this.server.timeoutSec * 1000 });
    }
    return await this.requestLegacy(method, params, { signal, timeoutMs: this.server.timeoutSec * 1000 });
  }

  async listTools(signal?: AbortSignal): Promise<McpToolDefinition[]> {
    await this.ensureConnected(signal);
    const load = async (): Promise<{ value: McpToolDefinition[]; hints: McpCacheHints }> => {
      const collected = await this.collect<McpToolDefinition>(
        "tools/list",
        "tools",
        (item) => {
          const tool = parseToolDefinition(item);
          if (!tool) return undefined;
          const headerParams = collectMcpHeaderParams(tool.inputSchema);
          if (headerParams.error) {
            this.log(`tool "${tool.name}" rejected: ${headerParams.error}`);
            return undefined;
          }
          return tool;
        },
        signal,
      );
      return { value: collected.items, hints: collected.hints ?? { ttlMs: 0, cacheScope: "private" } };
    };
    if (!this.settings.cache) {
      const loaded = await load();
      this.rememberTools(loaded.value);
      return loaded.value;
    }
    const tools = await this.toolCache.load(`${this.server.name}:tools`, load);
    this.rememberTools(tools);
    return tools;
  }

  async listResources(signal?: AbortSignal): Promise<McpResource[]> {
    await this.ensureConnected(signal);
    const load = async (): Promise<{ value: McpResource[]; hints: McpCacheHints }> => {
      const collected = await this.collect<McpResource>(
        "resources/list",
        "resources",
        (item) => {
          const resource = parseResource(item);
          if (!resource) return undefined;
          if (this.settings.apps.mode === "off" && isMcpAppResource(resource.uri, resource.mimeType)) return undefined;
          return resource;
        },
        signal,
      );
      return { value: collected.items, hints: collected.hints ?? { ttlMs: 0, cacheScope: "private" } };
    };
    if (!this.settings.cache) return (await load()).value;
    return await this.resourceCache.load(`${this.server.name}:resources`, load);
  }

  async listResourceTemplates(signal?: AbortSignal): Promise<McpResourceTemplate[]> {
    await this.ensureConnected(signal);
    const load = async (): Promise<{ value: McpResourceTemplate[]; hints: McpCacheHints }> => {
      const collected = await this.collect<McpResourceTemplate>(
        "resources/templates/list",
        "resourceTemplates",
        (item) => parseResourceTemplate(item),
        signal,
      );
      return { value: collected.items, hints: collected.hints ?? { ttlMs: 0, cacheScope: "private" } };
    };
    if (!this.settings.cache) return (await load()).value;
    return await this.templateCache.load(`${this.server.name}:templates`, load);
  }

  async listPrompts(signal?: AbortSignal): Promise<McpPrompt[]> {
    await this.ensureConnected(signal);
    const load = async (): Promise<{ value: McpPrompt[]; hints: McpCacheHints }> => {
      const collected = await this.collect<McpPrompt>("prompts/list", "prompts", (item) => parsePrompt(item), signal);
      return { value: collected.items, hints: collected.hints ?? { ttlMs: 0, cacheScope: "private" } };
    };
    if (!this.settings.cache) return (await load()).value;
    return await this.promptCache.load(`${this.server.name}:prompts`, load);
  }

  // ----------------------------------------------------------- resources --

  async readResource(uri: string, signal?: AbortSignal): Promise<McpResourceContents[]> {
    await this.ensureConnected(signal);
    const key = `${this.server.name}:${uri}`;
    if (this.settings.cache) {
      const cached = this.readCache.get(key);
      if (cached) return cached;
    }
    const result = await this.requestWithInput(
      "resources/read",
      { uri },
      {
        ...(signal ? { signal } : {}),
        name: uri,
        timeoutMs: this.server.timeoutSec * 1000,
      },
    );
    const contents: McpResourceContents[] = [];
    if (Array.isArray(result["contents"])) {
      for (const raw of result["contents"]) {
        const parsed = parseResourceContents(raw);
        if (parsed && (this.settings.apps.mode !== "off" || !isMcpAppResource(parsed.uri, parsed.mimeType))) {
          contents.push(parsed);
        }
      }
    }
    if (this.settings.cache) this.readCache.set(key, contents, readCacheHints(result));
    return contents;
  }

  async getPrompt(
    name: string,
    args: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<{ description: string | undefined; messages: McpContentBlock[] }> {
    await this.ensureConnected(signal);
    const prompts = await this.listPrompts(signal).catch(() => []);
    const definition = prompts.find((prompt) => prompt.name === name);
    if (definition) {
      for (const argument of definition.arguments) {
        if (argument.required === true && args[argument.name] === undefined) {
          throw new Error(`MCP prompt "${name}" requires argument "${argument.name}"`);
        }
      }
    }
    const result = await this.requestWithInput(
      "prompts/get",
      { name, arguments: args },
      { ...(signal ? { signal } : {}), name, timeoutMs: this.server.timeoutSec * 1000 },
    );
    const messages: McpContentBlock[] = [];
    if (Array.isArray(result["messages"])) {
      for (const raw of result["messages"]) {
        if (!isRecord(raw)) continue;
        const block = parseContentBlock(raw["content"]);
        if (block) messages.push(block);
      }
    }
    return {
      description: typeof result["description"] === "string" ? result["description"] : undefined,
      messages,
    };
  }

  async complete(
    ref: { type: "ref/prompt"; name: string } | { type: "ref/resource"; uri: string },
    argument: { name: string; value: string },
    signal?: AbortSignal,
  ): Promise<string[]> {
    await this.ensureConnected(signal);
    const result = await this.request2026OrLegacy("completion/complete", { ref, argument }, signal);
    const completion = result["completion"];
    if (!isRecord(completion) || !Array.isArray(completion["values"])) return [];
    return completion["values"].filter((entry): entry is string => typeof entry === "string").slice(0, 100);
  }

  // ------------------------------------------------------------- tool call --

  async callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    options: {
      signal?: AbortSignal | undefined;
      progressToken?: string | number | undefined;
      onProgress?: ((update: McpProgressUpdate) => void) | undefined;
      timeoutMs?: number | undefined;
    } = {},
  ): Promise<McpToolCallOutcome> {
    await this.ensureConnected(options.signal);
    const headerParams = this.toolHeaderParams.get(name);
    const definition = this.toolDefinitions.get(name);
    const timeoutMs = options.timeoutMs ?? this.settings.toolTimeoutSec * 1000;
    const token = this.settings.progress
      ? (options.progressToken ?? progressTokenString(this.nextProgressToken++))
      : undefined;
    if (token !== undefined && options.onProgress) this.progressHandlers.set(token, options.onProgress);
    try {
      const raw = await this.requestWithInput(
        "tools/call",
        { name, arguments: args },
        {
          ...(options.signal ? { signal: options.signal } : {}),
          name,
          arguments: args,
          headerParams,
          timeoutMs,
          ...(token !== undefined ? { progressToken: token } : {}),
        },
      );
      const handle = supportsTasks(this.capabilities) ? taskHandleFromResult(raw) : undefined;
      if (handle) {
        const final = await pollTask({
          taskId: handle.taskId,
          initialIntervalMs: handle.pollIntervalMs,
          timeoutMs,
          ...(options.signal ? { signal: options.signal } : {}),
          getTask: async (taskId) => await this.requestTaskGet(taskId, options.signal),
          onUpdate: (snapshot) => this.events.onTaskUpdate?.(snapshot),
        });
        return this.finishToolCall(final, definition);
      }
      return this.finishToolCall(raw, definition);
    } finally {
      if (token !== undefined) this.progressHandlers.delete(token);
    }
  }

  private async requestTaskGet(taskId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return await this.request2026OrLegacy("tasks/get", { taskId }, signal);
  }

  /** Send client input to a task that is waiting (`tasks/update`). */
  async updateTask(taskId: string, updates: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    await this.request2026OrLegacy("tasks/update", { taskId, ...updates }, signal);
  }

  /** Cancel a task that is still running (`tasks/cancel`). */
  async cancelTask(taskId: string, signal?: AbortSignal): Promise<void> {
    await this.request2026OrLegacy("tasks/cancel", { taskId }, signal);
  }

  private finishToolCall(raw: Record<string, unknown>, definition: McpToolDefinition | undefined): McpToolCallOutcome {
    const result = parseCallToolResult(raw);
    const issues: SchemaIssue[] = [];
    if (definition?.outputSchema !== undefined) {
      if (result.structuredContent === undefined) {
        if (!result.isError) {
          issues.push({ path: "$", message: "tool declares an outputSchema but returned no structuredContent" });
        }
      } else {
        issues.push(...validateStructuredContent(definition.outputSchema, result.structuredContent));
      }
    }
    return { result, raw, task: taskHandleFromResult(raw), issues };
  }

  toolDefinition(name: string): McpToolDefinition | undefined {
    return this.toolDefinitions.get(name);
  }

  headerParamsFor(name: string): readonly McpHeaderParam[] | undefined {
    return this.toolHeaderParams.get(name);
  }

  /** Effective exposure for a tool of this server. */
  exposureFor(tool: string): ReturnType<typeof effectiveExposure> {
    return effectiveExposure(this.server, tool);
  }

  // ----------------------------------------------------------- lifecycle --

  private async ensureConnected(signal?: AbortSignal): Promise<void> {
    if (this.status === "connected") return;
    await this.connect(signal);
  }

  /** Legacy health check; 2026-07-28 removed `ping`, so it is skipped there. */
  async healthCheck(signal?: AbortSignal): Promise<boolean> {
    if (this.mode !== PROTOCOL_LEGACY) return this.status === "connected";
    try {
      await this.requestLegacy(legacyPingMethod(), {}, { signal, timeoutMs: 5000 });
      return true;
    } catch {
      return false;
    }
  }

  private async closeTransport(): Promise<void> {
    this.subscription?.abort();
    this.subscription = undefined;
    const transport = this.transport;
    this.transport = undefined;
    if (!transport) return;
    if (transport.kind === "stdio") await transport.close(1000);
    else {
      await transport.deleteSession().catch(() => undefined);
      await transport.close();
    }
  }

  async disconnect(): Promise<void> {
    this.status = "closed";
    this.invalidateAll();
    await this.closeTransport();
  }

  /** Reconnect with a fresh negotiation (also used by `/mcp refresh`). */
  async reconnect(signal?: AbortSignal): Promise<void> {
    await this.disconnect();
    this.status = "idle";
    await this.connect(signal);
  }

  idleForMs(now = Date.now()): number {
    return Math.max(0, now - this.lastUsedAt);
  }
}

function toServerInfo(info: McpImplementation): McpServerInfo {
  return { name: info.name, version: info.version, ...(info.title ? { title: info.title } : {}) };
}

function parseServerInfo(value: unknown): McpServerInfo | undefined {
  if (!isRecord(value)) return undefined;
  const name = value["name"];
  const version = value["version"];
  if (typeof name !== "string" || typeof version !== "string") return undefined;
  return { name, version, ...(typeof value["title"] === "string" ? { title: value["title"] } : {}) };
}

function describeError(err: unknown): string {
  if (err instanceof JsonRpcError) {
    return `${err.method ? `${err.method}: ` : ""}${err.code} ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

function signalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spawnUnsandboxed(
  server: McpStdioServerConfig,
  env: Record<string, string>,
  argv: readonly string[],
): StdioProcessHandle {
  const platform = hostPlatform();
  const launch = planHostLaunch(argv);
  const child: ChildProcess = spawn(launch.file, launch.args, {
    cwd: server.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    detached: !platform.isWindows,
    windowsHide: platform.isWindows,
    windowsVerbatimArguments: launch.verbatim,
    env: { ...process.env, ...env },
  });
  const kill = (graceMs = 1000) => {
    if (!child.pid) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      return;
    }
    const pid = child.pid;
    killProcessTree(pid, platform, "SIGTERM");
    const timer = setTimeout(
      () => {
        killProcessTree(pid, platform, "SIGKILL");
      },
      Math.max(0, graceMs),
    );
    timer.unref();
  };
  return { child, kill };
}

/** Invalidate caches for a server exposed to the extension index. */
export function isConfiguredHttp(server: McpServerConfig): server is McpHttpServerConfig {
  return server.kind === "http";
}

/** Re-exported for tests that need a JSON-RPC message body. */
export type McpWireMessage = JsonRpcMessage;
