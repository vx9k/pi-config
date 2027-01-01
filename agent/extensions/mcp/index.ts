// index.ts — Dual-mode MCP client extension for pi.
//
// Mode "2026-07-28": stateless, per-request `_meta`, Streamable HTTP request
// metadata headers, MRTR, subscriptions/listen, cache hints, pagination,
// structured output, tasks extension.
// Mode "2025-11-25": isolated legacy adapter (initialize/session/ping/GET SSE).
//
// Registering `/mcp` replaces pi's built-in MCP support for sessions: this
// extension reads `agent/mcp.json` and connects those servers itself.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type McpServerConfig as PiMcpServerConfig,
  type RegisteredMcpServer,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { LineRingBuffer } from "../shared/ringbuffer.ts";
import { findExecutable } from "../shared/sandbox.ts";
import { resolveGhAuthToken } from "../shared/gh.ts";
import { emitTelemetry } from "../shared/telemetry.ts";
import { hostPlatform } from "../shared/runtime.ts";
import {
  DEFAULT_MCP_SETTINGS,
  loadMcpConfig,
  mcpStateDir,
  type LoadedMcpConfig,
  type McpClientSettings,
  type McpExposure,
  type McpHttpServerConfig,
  type McpServerConfig,
} from "./config.ts";
import { McpConnection } from "./client.ts";
import {
  formatCapabilities,
  formatProgress,
  formatPromptRows,
  formatResourceRows,
  formatStatus,
  formatTemplateRows,
  formatToolRows,
  truncate,
  type ServerStatus,
} from "./format.ts";
import { isRecord } from "./jsonrpc.ts";
import { OAuthClient, TokenStore, defaultOAuthDirectory } from "./oauth.ts";
import { orchestratorsToActivate } from "./orchestrators.ts";
import { classifyMcpError, effectiveMcpState, formatMcpStatus, type McpStatusEntry } from "./status.ts";
import { createGhAuthHooks } from "./gh-auth.ts";
import { decidePolicy, describePolicy, type McpPolicy } from "./policy.ts";
import { isMcpAppResource, type McpPrompt, type McpResource, type McpToolDefinition } from "./protocol.ts";
import { expandUriTemplate } from "./uritemplate.ts";
import { inlineOrSpill, mcpNamespace, piToolName, toPiTool, type McpToolOptions } from "./tools.ts";
import { appSummary, saveAppFiles } from "./apps.ts";
import { formatReport, type SelftestReport } from "./integration/selftest.ts";

interface ToolOwner {
  server: string;
  tool: string;
  mgr: ManagedServer;
}

interface ManagedServer {
  config: McpServerConfig;
  connection: McpConnection;
  definitions: Map<string, ToolDefinition>;
  visible: Set<string>;
  oauth: OAuthClient | undefined;
  connectPromise: Promise<void> | undefined;
  lastNotify: string | undefined;
  /** Connection state for the footer indicator. */
  state: McpServerState;
  /** When the current connecting phase began (grace period for the footer). */
  connectingSince: number | undefined;
  /** Short failure reason shown next to a red glyph. */
  error: string | undefined;
  /** Namespace declared pending while deferred/codemode tools connect. */
  pending: PendingNamespaceHandle | undefined;
}

type McpServerState = McpStatusEntry["state"];

interface PendingNamespaceHandle {
  promise: Promise<void>;
  resolve: () => void;
  reject: (reason: Error) => void;
}

/** A promise whose settle functions are exposed to the pending namespace. */
function pendingNamespaceHandle(): PendingNamespaceHandle {
  let resolvePending: (() => void) | undefined;
  let rejectPending: ((reason: Error) => void) | undefined;
  const promise = new Promise<void>((resolve, reject) => {
    resolvePending = resolve;
    rejectPending = reject;
  });
  return {
    promise,
    resolve: () => {
      resolvePending?.();
    },
    reject: (reason) => {
      rejectPending?.(reason);
    },
  };
}

function isHttp(server: McpServerConfig): server is McpHttpServerConfig {
  return server.kind === "http";
}

function mergePolicy(base: McpPolicy, override: McpPolicy | undefined): McpPolicy {
  if (!override) return base;
  return {
    ...((base.default ?? override.default) ? { default: override.default ?? base.default } : {}),
    ...(base.allow || override.allow ? { allow: [...(base.allow ?? []), ...(override.allow ?? [])] } : {}),
    ...(base.ask || override.ask ? { ask: [...(base.ask ?? []), ...(override.ask ?? [])] } : {}),
    ...(base.deny || override.deny ? { deny: [...(base.deny ?? []), ...(override.deny ?? [])] } : {}),
  };
}

function openExternal(url: string): Promise<void> {
  return new Promise((resolve) => {
    let command: string;
    let args: string[];
    const platform = hostPlatform();
    if (platform.isWindows) {
      command = "cmd";
      args = ["/c", "start", "", url];
    } else if (platform.isMacOS) {
      command = "open";
      args = [url];
    } else {
      command = "xdg-open";
      args = [url];
    }
    try {
      const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
      child.once("error", () => {
        resolve();
      });
      child.unref();
      resolve();
    } catch {
      resolve();
    }
  });
}

function normalizeServerName(name: string): string {
  return name.replace(/[^A-Za-z0-9_]+/g, "_").toLowerCase();
}

/** Convert a server registered by another extension into this client's config. */
function fromRegistered(entry: RegisteredMcpServer, settings: McpClientSettings): McpServerConfig | undefined {
  const config: PiMcpServerConfig = entry.config;
  const common = {
    name: entry.name,
    enabled: config.enabled !== false,
    exposure: (config.exposure === "direct" ||
    config.exposure === "deferred" ||
    config.exposure === "codemode" ||
    config.exposure === "hidden"
      ? config.exposure
      : "deferred") satisfies McpExposure,
    toolExposure: {},
    timeoutSec: settings.requestTimeoutSec,
    protocol: "auto" as const,
    keepAlive: false,
    source: "extension" as const,
    ...(config.description !== undefined ? { description: config.description } : {}),
  };
  if ("url" in config) {
    return {
      ...common,
      kind: "http",
      url: config.url,
      headers: config.headers ?? {},
      ...(config.oauth ? { oauth: config.oauth } : {}),
    };
  }
  if ("command" in config) {
    return {
      ...common,
      kind: "stdio",
      command: config.command,
      args: config.args ?? [],
      env: config.env ?? {},
      ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
      network: false,
      sandbox: true,
      extraReadOnly: [],
      extraWritable: [],
    };
  }
  return undefined;
}

export default function (pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  const logBuffer = new LineRingBuffer(400);
  const managed = new Map<string, ManagedServer>();
  const toolOwners = new Map<string, ToolOwner>();
  /** Hide "connecting" this long so the startup footer does not flash yellow. */
  const CONNECTING_GRACE_MS = 1_500;

  /**
   * Footer indicator: one glyph per enabled server so it is obvious at a glance
   * whether the configured MCP servers actually work. `ctx.ui.setStatus` renders
   * plain text, so the colour comes from the emoji itself.
   */
  const footerEntries = (): McpStatusEntry[] =>
    [...managed.values()].map((mgr) => {
      const state = effectiveMcpState(mgr.state, mgr.connection.isConnected);
      // Reserve the footer slot with a neutral glyph while the TUI is still
      // starting, so the indicator neither flashes yellow nor disappears and
      // reappears: a fast connect goes ◌ → 🟢, a slow one ◌ → 🟡 → 🟢.
      const starting = state === "connecting" && Date.now() - (mgr.connectingSince ?? 0) < CONNECTING_GRACE_MS;
      return {
        name: mgr.config.name,
        state: starting ? "starting" : state,
        error: mgr.error,
        tools: starting ? undefined : [...mgr.definitions.keys()].filter((name) => mgr.visible.has(name)).length,
      };
    });

  /** Repaint once the grace period elapses so a slow connect is not hidden. */
  const scheduleFooterReveal = (): void => {
    const timer = setTimeout(() => {
      publishMcpStatus();
    }, CONNECTING_GRACE_MS);
    timer.unref();
  };

  const footerText = (): string | undefined => (managed.size === 0 ? undefined : formatMcpStatus(footerEntries()));

  /** Last per-server footer state, logged on change for `/mcp logs <server>`. */
  const lastFooterStates = new Map<string, string>();

  const publishMcpStatus = (): void => {
    const ui = activeContext?.ui;
    if (ui === undefined) return;
    for (const entry of footerEntries()) {
      const line = `${entry.state}${entry.error !== undefined ? `(${entry.error})` : ""} · ${String(entry.tools ?? 0)} tool(s)`;
      if (lastFooterStates.get(entry.name) !== line) {
        lastFooterStates.set(entry.name, line);
        logBuffer.push(`[${entry.name}] footer: ${line}`);
      }
    }
    if (managed.size === 0) lastFooterStates.clear();
    ui.setStatus("mcp", footerText());
  };
  let settings: McpClientSettings = { ...DEFAULT_MCP_SETTINGS };
  let loaded: LoadedMcpConfig = {
    servers: [],
    settings,
    errors: [],
    projectConfig: undefined,
  };
  let activeContext: ExtensionContext | undefined;
  let reaper: ReturnType<typeof setInterval> | undefined;
  let lastErrorNotice = "";

  const log = (line: string): void => {
    logBuffer.push(line);
  };

  const notifyError = (ctx: ExtensionContext, message: string): void => {
    if (lastErrorNotice === message) return;
    lastErrorNotice = message;
    ctx.ui.notify(message, "error");
  };

  /**
   * Keep deferred/codemode servers reachable even when their orchestrator is
   * not in `defaultTools`: pi's built-in MCP support activates it on connect,
   * and this extension registers tools itself. A missing or disabled built-in
   * extension is skipped rather than added to the active set.
   */
  const ensureExposureOrchestrators = (exposures: Iterable<string | undefined>): void => {
    try {
      const active = pi.getActiveTools();
      const toActivate = orchestratorsToActivate(
        exposures,
        pi.getAllTools().map((tool) => tool.name),
        active,
      );
      if (toActivate.length === 0) return;
      pi.setActiveTools([...active, ...toActivate]);
      log(`activated ${toActivate.join(", ")} for MCP tool exposure`);
    } catch (err) {
      log(`orchestrator activation failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const spillDirectory = join(mcpStateDir(agentDir), "spill");
  const appsDirectory = join(mcpStateDir(agentDir), "apps");
  const oauthStore = (config: McpClientSettings): TokenStore =>
    new TokenStore({
      directory: defaultOAuthDirectory(agentDir),
      // "keychain" never falls back; "file" forces the encrypted file backend.
      allowFileStore: config.oauth.store !== "keychain" && config.oauth.allowFileStore,
      keychain: config.oauth.store === "file" ? null : undefined,
    });

  const oauthFor = (server: McpServerConfig, config: McpClientSettings): OAuthClient | undefined => {
    if (!isHttp(server)) return undefined;
    // `hostAuth: "gh-cli"` is a host token, not an OAuth flow: never start one.
    if (server.hostAuth === "gh-cli") return undefined;
    // Only HTTP servers without an explicit Authorization header may use OAuth.
    const hasAuthorization = Object.keys(server.headers).some((key) => key.toLowerCase() === "authorization");
    if (server.oauth === undefined && hasAuthorization) return undefined;
    const configured = {
      ...(server.oauth ?? {}),
      ...(server.oauth?.callbackPort === undefined ? { callbackPort: config.oauth.callbackPort } : {}),
      ...(server.oauth?.clientName === undefined ? { clientName: config.oauth.clientName } : {}),
    };
    return new OAuthClient({
      server: server.name,
      url: server.url,
      store: oauthStore(config),
      clientName: config.oauth.clientName,
      configured,
      openUrl: async (url) => {
        log(`opening authorization page for ${server.name}`);
        await openExternal(url);
      },
    });
  };

  const toolOptions = (mgr: ManagedServer): McpToolOptions => ({
    backend: {
      server: mgr.config,
      callTool: (name, args, options) => mgr.connection.callTool(name, args, options),
      exposureFor: (tool) => mgr.connection.exposureFor(tool),
    },
    spillDirectory,
    spillThresholdBytes: settings.spillThresholdBytes,
    spillPreviewBytes: settings.spillPreviewBytes,
    ...(mgr.connection.instructionsText ? { instructions: mgr.connection.instructionsText } : {}),
    onProgress: (tool, progress, total) => {
      activeContext?.ui.setStatus("mcp-activity", formatProgress(mgr.config.name, tool, progress, total));
    },
  });

  const elicit = async (
    message: string,
    schema: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> => {
    const ctx = activeContext;
    if (!ctx?.hasUI) return undefined;
    const properties = isRecord(schema["properties"]) ? schema["properties"] : {};
    const required = Array.isArray(schema["required"])
      ? schema["required"].filter((entry): entry is string => typeof entry === "string")
      : Object.keys(properties);
    const content: Record<string, string | number | boolean> = {};
    for (const name of required) {
      const definition = isRecord(properties[name]) ? properties[name] : {};
      const type = definition["type"];
      if (type !== "string" && type !== "number" && type !== "integer" && type !== "boolean") continue;
      const title = typeof definition["title"] === "string" ? definition["title"] : name;
      const description = typeof definition["description"] === "string" ? definition["description"] : undefined;
      const answer = await ctx.ui.input(`${message}\n${title}`, description ?? "");
      if (answer === undefined) return { action: "cancel" };
      if (type === "number" || type === "integer") {
        const parsed = Number(answer);
        if (!Number.isFinite(parsed)) return { action: "cancel" };
        content[name] = type === "integer" ? Math.round(parsed) : parsed;
      } else if (type === "boolean") {
        content[name] = /^(y|yes|true|1)$/i.test(answer.trim());
      } else {
        content[name] = answer;
      }
    }
    return { action: "accept", content };
  };

  const uniqueToolName = (base: string, server: string, tool: string, _mgr: ManagedServer): string => {
    const owner = toolOwners.get(base);
    if (!owner || (owner.server === server && owner.tool === tool)) return base;
    const suffix = createHash("sha256").update(`${server}:${tool}`).digest("hex").slice(0, 6);
    return `${base}_${suffix}`;
  };

  const registerToolDefinition = (mgr: ManagedServer, definition: ToolDefinition, mcpTool: string): void => {
    try {
      pi.registerTool(definition);
    } catch (err) {
      log(`tool registration failed for ${definition.name}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    toolOwners.set(definition.name, { server: mgr.config.name, tool: mcpTool, mgr });
    mgr.visible.add(definition.name);
  };

  const ensureTools = async (mgr: ManagedServer, signal?: AbortSignal): Promise<boolean> => {
    let tools: McpToolDefinition[];
    try {
      tools = await mgr.connection.listTools(signal);
    } catch (err) {
      log(`${mgr.config.name}: tools/list failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    const next = new Map<string, ToolDefinition>();
    const used = new Set<string>();
    for (const tool of tools) {
      let definition: ToolDefinition;
      try {
        definition = toPiTool(tool, toolOptions(mgr));
      } catch (err) {
        log(`${mgr.config.name}: tool "${tool.name}" dropped: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      let name = uniqueToolName(definition.name, mgr.config.name, tool.name, mgr);
      if (used.has(name)) {
        name = `${name}_${createHash("sha256").update(`${mgr.config.name}:${tool.name}`).digest("hex").slice(0, 6)}`;
      }
      used.add(name);
      definition.name = name;
      next.set(name, definition);
    }
    for (const [name, definition] of next) {
      const original = tools.find(
        (tool) => uniqueToolName(piToolName(mgr.config.name, tool.name), mgr.config.name, tool.name, mgr) === name,
      );
      registerToolDefinition(mgr, definition, original?.name ?? definition.name);
      mgr.definitions.set(name, definition);
    }
    ensureExposureOrchestrators([...next.values()].map((definition) => definition.exposure));
    // Tools cannot be unregistered: hide the ones the server withdrew.
    for (const [name, definition] of mgr.definitions) {
      if (!next.has(name)) {
        try {
          pi.registerTool({ ...definition, exposure: "hidden", defaultActive: false });
        } catch {
          // A hidden re-registration is best effort.
        }
        mgr.visible.delete(name);
      }
    }
    if (next.size > 0) activeContext?.ui.setStatus("mcp-activity", undefined);
    // The namespace stops being pending once its tools are registered (also
    // when the server legitimately exposes none).
    mgr.pending?.resolve();
    mgr.pending = undefined;
    return true;
  };

  const ensureConnection = (server: McpServerConfig): ManagedServer => {
    const existing = managed.get(server.name);
    if (existing) return existing;
    const oauth = oauthFor(server, settings);
    // The hosted GitHub MCP server has no OAuth metadata; take its bearer token
    // from the same host discovery the `gh` tool uses.
    const ghAuth =
      isHttp(server) && server.hostAuth === "gh-cli"
        ? createGhAuthHooks({
            resolveToken: () =>
              resolveGhAuthToken({
                env: process.env,
                findExecutable: (name) => findExecutable(name, undefined, agentDir),
              }),
          })
        : undefined;
    let oauthUnavailableUntil = 0;
    const connection = new McpConnection({
      server,
      settings,
      agentDir,
      workspace: activeContext?.cwd ?? process.cwd(),
      events: {
        onLog: (line) => {
          log(line);
        },
        onToolsChanged: () => {
          const mgr = managed.get(server.name);
          if (!mgr) return;
          void ensureTools(mgr)
            .then((toolsOk) => {
              if (!mgr.connection.isConnected) return;
              mgr.state = toolsOk ? "ready" : "error";
              mgr.connectingSince = undefined;
              mgr.error = toolsOk ? undefined : "tools";
              publishMcpStatus();
            })
            .catch(() => undefined);
        },
        onProgress: (update) => {
          activeContext?.ui.setStatus(
            "mcp-activity",
            `MCP ${server.name}: ${update.progress}${update.total ? `/${update.total}` : ""}${update.message ? ` ${update.message}` : ""}`,
          );
        },
        onTaskUpdate: (snapshot) => {
          activeContext?.ui.setStatus("mcp-activity", `MCP task ${snapshot.taskId}: ${snapshot.status}`);
        },
        onNotification: () => undefined,
      },
      ...(oauth
        ? {
            oauth: {
              authHeaders: async () => {
                if (oauthUnavailableUntil > Date.now()) return undefined;
                try {
                  const token = await oauth.accessToken(false);
                  return token ? { Authorization: `Bearer ${token}` } : undefined;
                } catch {
                  // Anonymous first: a server that needs OAuth answers 401,
                  // which triggers the interactive login below.
                  oauthUnavailableUntil = Date.now() + 60_000;
                  return undefined;
                }
              },
              login: async () => {
                oauthUnavailableUntil = 0;
                await oauth.login();
              },
              interactive: activeContext?.hasUI === true,
            },
          }
        : ghAuth !== undefined
          ? { oauth: ghAuth }
          : {}),
      elicit: async (message, schema) => await elicit(message, schema),
    });
    const mgr: ManagedServer = {
      config: server,
      connection,
      definitions: new Map(),
      visible: new Set(),
      oauth,
      connectPromise: undefined,
      lastNotify: undefined,
      state: "connecting",
      connectingSince: Date.now(),
      error: undefined,
      pending: undefined,
    };
    managed.set(server.name, mgr);
    scheduleFooterReveal();
    if (server.enabled && settings.autoConnect && (server.exposure === "deferred" || server.exposure === "codemode")) {
      // pi 1.11: declare the namespace while its tools are still connecting so
      // tool search / codemode list it as connecting instead of missing.
      const pending = pendingNamespaceHandle();
      mgr.pending = pending;
      pi.registerPendingNamespace(mcpNamespace(server), pending.promise);
      // pi awaits the promise; this keeps a rejection handled even if the
      // registration is discarded (e.g. reload between declare and settle).
      void pending.promise.catch(() => undefined);
    }
    return mgr;
  };

  const connectServer = async (mgr: ManagedServer, ctx: ExtensionContext | undefined): Promise<void> => {
    if (mgr.connection.isConnected) {
      // A fast path (tool call, /mcp refresh, tools/list_changed) can connect
      // without a connect run; keep the tracked state and footer in sync.
      const toolsOk = await ensureTools(mgr);
      mgr.state = toolsOk ? "ready" : "error";
      mgr.connectingSince = undefined;
      mgr.error = toolsOk ? undefined : "tools";
      publishMcpStatus();
      return;
    }
    if (mgr.connectPromise) {
      await mgr.connectPromise;
      return;
    }
    const run = (async () => {
      mgr.state = "connecting";
      mgr.connectingSince = Date.now();
      mgr.error = undefined;
      publishMcpStatus();
      scheduleFooterReveal();
      try {
        await mgr.connection.connect();
        // `connect()` lists tools once; a failure there is swallowed so the
        // connection can still serve resources/prompts. Retry here and report
        // `(tools)` instead of a misleading green·0 when the list keeps failing.
        const toolsOk = await ensureTools(mgr);
        mgr.state = toolsOk ? "ready" : "error";
        mgr.connectingSince = undefined;
        if (toolsOk) {
          mgr.error = undefined;
          if (ctx) ctx.ui.setStatus("mcp-activity", undefined);
        } else {
          mgr.error = "tools";
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        mgr.state = "error";
        mgr.connectingSince = undefined;
        mgr.error = classifyMcpError(detail);
        mgr.pending?.reject(new Error(detail));
        mgr.pending = undefined;
        log(`${mgr.config.name}: connect failed: ${detail}`);
        if (ctx) notifyError(ctx, `MCP ${mgr.config.name}: ${truncate(detail, 300)}`);
        throw err;
      } finally {
        publishMcpStatus();
      }
    })();
    mgr.connectPromise = run;
    // A connect run can stall in a late step (e.g. a server holding the
    // tools/list stream open) after the socket is already `connected`. Refresh
    // the footer from the live connection so it cannot sit on 🟡 forever.
    const watchdog = setTimeout(() => {
      if (mgr.state !== "connecting" || !mgr.connection.isConnected) return;
      mgr.state = "ready";
      mgr.connectingSince = undefined;
      mgr.error = undefined;
      publishMcpStatus();
    }, 10_000);
    watchdog.unref();
    try {
      await run;
    } finally {
      clearTimeout(watchdog);
      mgr.connectPromise = undefined;
    }
  };

  const connectAll = async (ctx: ExtensionContext): Promise<void> => {
    const queue = [...managed.values()].filter((mgr) => mgr.config.enabled);
    const limit = Math.max(1, settings.maxConcurrentConnects);
    const workers: Promise<void>[] = [];
    for (let index = 0; index < Math.min(limit, queue.length); index += 1) {
      workers.push(
        (async () => {
          while (queue.length > 0) {
            const mgr = queue.shift();
            if (!mgr) return;
            await connectServer(mgr, ctx).catch(() => undefined);
          }
        })(),
      );
    }
    await Promise.all(workers);
    publishMcpStatus();
  };

  const disposeServer = async (mgr: ManagedServer): Promise<void> => {
    mgr.pending?.reject(new Error("server removed"));
    mgr.pending = undefined;
    await mgr.connection.disconnect().catch(() => undefined);
    managed.delete(mgr.config.name);
    publishMcpStatus();
  };

  const rebuild = async (ctx: ExtensionContext): Promise<void> => {
    for (const mgr of [...managed.values()]) await disposeServer(mgr);
    toolOwners.clear();
    loaded = loadMcpConfig({
      agentDir,
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted(),
    });
    settings = loaded.settings;
    const seen = new Map<string, string>();
    for (const server of loaded.servers) {
      const key = normalizeServerName(server.name);
      const other = seen.get(key);
      if (other !== undefined) {
        loaded.errors.push(
          `servers "${other}" and "${server.name}" map to the same tool namespace; skipping "${server.name}"`,
        );
        continue;
      }
      seen.set(key, server.name);
      ensureConnection(server);
    }
    for (const entry of pi.getMcpServers()) {
      if (managed.has(entry.name)) continue;
      const converted = fromRegistered(entry, settings);
      if (converted) ensureConnection(converted);
    }
    if (loaded.errors.length > 0) {
      notifyError(ctx, `MCP config: ${loaded.errors.slice(0, 3).join("; ")}`);
    }
    publishMcpStatus();
  };

  const statusRows = (): ServerStatus[] =>
    [...managed.values()].map((mgr) => {
      const stats = mgr.connection.cacheStats;
      return {
        name: mgr.config.name,
        transport: mgr.config.kind,
        source: mgr.config.source,
        configuredProtocol: mgr.config.protocol,
        status: mgr.connection.statusValue,
        mode: mgr.connection.isConnected ? mgr.connection.protocolMode : undefined,
        serverName: mgr.connection.info?.name,
        serverVersion: mgr.connection.info?.version,
        toolCount: [...mgr.definitions.keys()].filter((name) => mgr.visible.has(name)).length,
        cacheHits: stats.tools.hits,
        cacheMisses: stats.tools.misses,
        error: mgr.connection.errorText,
        exposure: mgr.config.exposure,
      };
    });

  const requireServer = (name: string): ManagedServer => {
    const mgr = managed.get(name);
    if (!mgr) {
      const known = [...managed.keys()].join(", ") || "none";
      throw new Error(`Unknown MCP server "${name}" (configured: ${known})`);
    }
    return mgr;
  };

  // ------------------------------------------------------------- resources --

  const connectedOrAll = async (server: string | undefined, ctx: ExtensionContext): Promise<ManagedServer[]> => {
    if (server) {
      const mgr = requireServer(server);
      await connectServer(mgr, ctx);
      return [mgr];
    }
    const all = [...managed.values()].filter((mgr) => mgr.config.enabled);
    await Promise.all(all.map((mgr) => connectServer(mgr, ctx).catch(() => undefined)));
    return all.filter((mgr) => mgr.connection.isConnected);
  };

  const listResourcesTool = async (
    params: { server?: string | undefined },
    ctx: ExtensionContext,
  ): Promise<{ text: string; count: number }> => {
    const targets = await connectedOrAll(params.server, ctx);
    const lines: string[] = [];
    let count = 0;
    for (const mgr of targets) {
      try {
        const resources = await mgr.connection.listResources();
        count += resources.length;
        lines.push(
          `[${mgr.config.name}] ${resources.length} resource(s)\n${formatResourceRows(
            resources.map((resource: McpResource) => ({
              uri: resource.uri,
              name: resource.name,
              mimeType: resource.mimeType,
              app: isMcpAppResource(resource.uri, resource.mimeType),
            })),
          )}`,
        );
      } catch (err) {
        lines.push(`[${mgr.config.name}] error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { text: lines.join("\n\n") || "No MCP servers connected.", count };
  };

  const listTemplatesTool = async (
    params: { server?: string | undefined },
    ctx: ExtensionContext,
  ): Promise<{ text: string; count: number }> => {
    const targets = await connectedOrAll(params.server, ctx);
    const lines: string[] = [];
    let count = 0;
    for (const mgr of targets) {
      try {
        const templates = await mgr.connection.listResourceTemplates();
        count += templates.length;
        lines.push(`[${mgr.config.name}]\n${formatTemplateRows(templates)}`);
      } catch (err) {
        lines.push(`[${mgr.config.name}] error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { text: lines.join("\n\n") || "No MCP servers connected.", count };
  };

  const readResourceTool = async (
    params: { server?: string | undefined; uri: string },
    ctx: ExtensionContext,
  ): Promise<{ content: { type: "text"; text: string }[]; details: Record<string, unknown> }> => {
    let targets = await connectedOrAll(params.server, ctx);
    if (targets.length === 0) throw new Error("No MCP server is connected.");
    if (!params.server) {
      const withResource = await Promise.all(
        targets.map(async (mgr) => {
          const resources = await mgr.connection.listResources().catch(() => []);
          return resources.some((resource) => resource.uri === params.uri) ? mgr : undefined;
        }),
      );
      const match = withResource.find((mgr): mgr is ManagedServer => mgr !== undefined);
      if (match) targets = [match];
    }
    const errors: string[] = [];
    for (const mgr of targets) {
      try {
        const contents = await mgr.connection.readResource(params.uri);
        if (contents.length === 0) continue;
        const isApp =
          isMcpAppResource(params.uri, contents[0]?.mimeType) ||
          contents.some((entry) => isMcpAppResource(entry.uri, entry.mimeType));
        if (isApp) {
          const files = await saveAppFiles(appsDirectory, mgr.config.name, contents);
          let opened = false;
          const first = files[0];
          if (settings.apps.mode === "open" && first) {
            const proceed = settings.apps.confirm
              ? ctx.hasUI &&
                (await ctx.ui.confirm(
                  "Open MCP App?",
                  `This runs server-provided HTML/JS in your browser, outside the agent sandbox:\n${first.path}`,
                ))
              : true;
            if (proceed) {
              await openExternal(first.path);
              opened = true;
            }
          }
          return {
            content: [{ type: "text" as const, text: appSummary(mgr.config.name, files, opened) }],
            details: { server: mgr.config.name, uri: params.uri, app: true, files, opened },
          };
        }
        const blocks: { type: "text"; text: string }[] = [];
        for (const entry of contents) {
          if (entry.text !== undefined) {
            blocks.push(await inlineOrSpill(entry.text, toolOptions(mgr), mgr.config.name, "resource"));
          } else if (entry.blob !== undefined) {
            blocks.push({
              type: "text",
              text: `[binary resource ${entry.uri} (${entry.mimeType ?? "unknown"}, ${Math.round((entry.blob.length * 3) / 4)} bytes) — use a tool that can decode it or the server's viewer]`,
            });
          }
        }
        return { content: blocks, details: { server: mgr.config.name, uri: params.uri } };
      } catch (err) {
        errors.push(`${mgr.config.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    throw new Error(`Could not read ${params.uri}${errors.length > 0 ? ` (${errors.join("; ")})` : ""}`);
  };

  const promptTool = async (
    params: {
      action: "list" | "get" | "complete";
      server?: string | undefined;
      name?: string | undefined;
      uri?: string | undefined;
      argument?: string | undefined;
      value?: string | undefined;
      arguments?: Record<string, string> | undefined;
    },
    ctx: ExtensionContext,
  ): Promise<{ content: { type: "text"; text: string }[]; details: Record<string, unknown> }> => {
    const targets = await connectedOrAll(params.server, ctx);
    if (params.action === "complete") {
      if (!params.argument) throw new Error("mcp_prompt complete requires an argument name");
      if (!params.uri && !params.name) throw new Error("mcp_prompt complete requires a prompt name or resource uri");
      const ref = params.uri
        ? ({ type: "ref/resource", uri: params.uri } as const)
        : ({ type: "ref/prompt", name: params.name ?? "" } as const);
      const values: string[] = [];
      for (const mgr of targets) {
        try {
          values.push(...(await mgr.connection.complete(ref, { name: params.argument, value: params.value ?? "" })));
        } catch {
          // A server without completion support simply contributes nothing.
        }
      }
      return {
        content: [{ type: "text", text: [...new Set(values)].join("\n") || "No completions." }],
        details: { action: "complete", values },
      };
    }
    if (params.action === "list") {
      const lines: string[] = [];
      for (const mgr of targets) {
        const prompts = await mgr.connection.listPrompts().catch(() => [] as McpPrompt[]);
        lines.push(`[${mgr.config.name}]\n${formatPromptRows(prompts)}`);
      }
      return { content: [{ type: "text", text: lines.join("\n\n") }], details: { action: "list" } };
    }
    if (!params.name) throw new Error("mcp_prompt get requires a prompt name");
    const errors: string[] = [];
    for (const mgr of targets) {
      try {
        const result = await mgr.connection.getPrompt(params.name, params.arguments ?? {});
        const blocks = result.messages.flatMap((block) => {
          if (block.type === "text") return [{ type: "text" as const, text: block.text }];
          if (block.type === "image") return [{ type: "text" as const, text: `[image: ${block.mimeType}]` }];
          return [];
        });
        return {
          content:
            blocks.length > 0 ? blocks : [{ type: "text", text: `Prompt ${params.name} returned no text content.` }],
          details: { action: "get", server: mgr.config.name, prompt: params.name },
        };
      } catch (err) {
        errors.push(`${mgr.config.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    throw new Error(`Prompt ${params.name} not found${errors.length > 0 ? ` (${errors.join("; ")})` : ""}`);
  };

  // -------------------------------------------------------------- pi tools --

  pi.registerTool({
    name: "list_mcp_resources",
    label: "MCP resources",
    description: "List resources exposed by connected MCP servers. MCP Apps (ui://) are omitted.",
    promptSnippet: "List MCP resources",
    parameters: Type.Object({
      server: Type.Optional(Type.String({ description: "Only list this MCP server" })),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    executionMode: "parallel",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const server = typeof params.server === "string" ? params.server : undefined;
      const result = await listResourcesTool({ ...(server !== undefined ? { server } : {}) }, ctx);
      return {
        content: [{ type: "text", text: result.text }],
        details: { count: result.count },
      };
    },
  });

  pi.registerTool({
    name: "list_mcp_resource_templates",
    label: "MCP resource templates",
    description: "List RFC 6570 URI templates exposed by connected MCP servers.",
    promptSnippet: "List MCP resource templates",
    parameters: Type.Object({
      server: Type.Optional(Type.String({ description: "Only list this MCP server" })),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    executionMode: "parallel",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const server = typeof params.server === "string" ? params.server : undefined;
      const result = await listTemplatesTool({ ...(server !== undefined ? { server } : {}) }, ctx);
      return { content: [{ type: "text", text: result.text }], details: { count: result.count } };
    },
  });

  pi.registerTool({
    name: "read_mcp_resource",
    label: "Read MCP resource",
    description:
      "Read an MCP resource by URI. Text is returned inline (large text is spilled to a file); binary resources are reported, not inlined.",
    promptSnippet: "Read an MCP resource by URI",
    parameters: Type.Object({
      uri: Type.String({ description: "Resource URI, or an RFC 6570 template with `variables`" }),
      server: Type.Optional(
        Type.String({ description: "MCP server name (resolved automatically by URI when omitted)" }),
      ),
      variables: Type.Optional(
        Type.Record(Type.String(), Type.String(), {
          description: "Values for an RFC 6570 URI template in `uri`",
        }),
      ),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const server = typeof params.server === "string" ? params.server : undefined;
      const variables = isRecord(params.variables)
        ? Object.fromEntries(Object.entries(params.variables).map(([key, value]) => [key, value]))
        : undefined;
      const uri = variables ? expandUriTemplate(params.uri, variables) : params.uri;
      const result = await readResourceTool({ uri, ...(server !== undefined ? { server } : {}) }, ctx);
      return { content: result.content, details: result.details };
    },
  });

  pi.registerTool({
    name: "mcp_prompt",
    label: "MCP prompt",
    description: "List MCP prompt templates or render one with arguments.",
    promptSnippet: "List or render MCP prompts",
    parameters: Type.Object({
      action: StringEnum(["list", "get", "complete"] as const),
      server: Type.Optional(Type.String({ description: "MCP server name" })),
      name: Type.Optional(Type.String({ description: "Prompt name (action=get/complete)" })),
      uri: Type.Optional(Type.String({ description: "Resource URI or template (action=complete)" })),
      argument: Type.Optional(Type.String({ description: "Argument name (action=complete)" })),
      value: Type.Optional(Type.String({ description: "Partial argument value (action=complete)" })),
      arguments: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Prompt arguments" })),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const action = params.action as string;
      if (action !== "list" && action !== "get" && action !== "complete") {
        throw new Error(`Unsupported mcp_prompt action: ${action}`);
      }
      const server = typeof params.server === "string" ? params.server : undefined;
      const name = typeof params.name === "string" ? params.name : undefined;
      const uri = typeof params.uri === "string" ? params.uri : undefined;
      const argument = typeof params.argument === "string" ? params.argument : undefined;
      const value = typeof params.value === "string" ? params.value : undefined;
      const args = isRecord(params.arguments)
        ? Object.fromEntries(Object.entries(params.arguments).map(([key, value]) => [key, value]))
        : undefined;
      const result = await promptTool(
        {
          action,
          ...(server !== undefined ? { server } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(uri !== undefined ? { uri } : {}),
          ...(argument !== undefined ? { argument } : {}),
          ...(value !== undefined ? { value } : {}),
          ...(args !== undefined ? { arguments: args } : {}),
        },
        ctx,
      );
      return { content: result.content, details: result.details };
    },
  });

  // -------------------------------------------------------------- policies --

  pi.on("tool_call", async (event, ctx) => {
    const owner = toolOwners.get(event.toolName);
    if (!owner) return undefined;
    const policy = mergePolicy(settings.policy, owner.mgr.config.policy);
    const decision = decidePolicy(policy, owner.server, owner.tool);
    if (decision === "deny") {
      return { block: true, reason: `MCP policy denies ${owner.server}:${owner.tool}` };
    }
    if (decision === "ask") {
      if (!ctx.hasUI) {
        return { block: true, reason: `MCP policy requires confirmation for ${owner.server}:${owner.tool}` };
      }
      const summary = truncate(JSON.stringify(event.input), 400);
      const ok = await ctx.ui.confirm("MCP tool call", `${owner.server}:${owner.tool}\n${summary}`);
      if (!ok) return { block: true, reason: "MCP tool call denied by the user" };
    }
    return undefined;
  });

  pi.on("tool_execution_end", (event) => {
    const resourceTool =
      event.toolName === "list_mcp_resources" ||
      event.toolName === "list_mcp_resource_templates" ||
      event.toolName === "read_mcp_resource" ||
      event.toolName === "mcp_prompt";
    if (!resourceTool && !toolOwners.has(event.toolName)) return;
    emitTelemetry({
      name: "tool.call",
      attributes: { tool: event.toolName },
      outcome: event.isError ? "error" : "ok",
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
    });
  });

  // -------------------------------------------------------------- lifecycle --

  pi.on("session_start", async (_event, ctx) => {
    activeContext = ctx;
    await rebuild(ctx);
    if (settings.autoConnect) {
      // Bound startup so a hanging server cannot stall the session forever.
      await Promise.race([connectAll(ctx), new Promise<void>((resolve) => setTimeout(resolve, 8000))]);
    }
    if (!reaper) {
      reaper = setInterval(() => {
        for (const mgr of managed.values()) {
          const ttl = mgr.config.keepAlive ? 0 : (mgr.config.idleTtlMs ?? settings.idleTtlMs);
          if (ttl <= 0 || !mgr.connection.isConnected) continue;
          if (mgr.connection.idleForMs() < ttl) continue;
          log(`${mgr.config.name}: reaping idle connection after ${Math.round(ttl / 1000)}s`);
          mgr.state = "idle";
          mgr.connectingSince = undefined;
          publishMcpStatus();
          void mgr.connection.disconnect().catch(() => undefined);
        }
        // Self-heal the footer if a connect completed on a path that missed its
        // publish (the derived state then flips 🟡 → 🟢 without a reconnect).
        publishMcpStatus();
      }, 60_000);
      reaper.unref();
    }
  });

  pi.on("session_shutdown", async () => {
    if (reaper) {
      clearInterval(reaper);
      reaper = undefined;
    }
    activeContext?.ui.setStatus("mcp", undefined);
    activeContext?.ui.setStatus("mcp-activity", undefined);
    activeContext = undefined;
    for (const mgr of [...managed.values()]) {
      await mgr.connection.disconnect().catch(() => undefined);
    }
    managed.clear();
  });

  pi.on("mcp_servers_change", (event, ctx) => {
    activeContext = ctx;
    const registered = event.servers;
    const names = new Set<string>();
    for (const entry of registered) {
      names.add(entry.name);
      if (managed.has(entry.name)) continue;
      const converted = fromRegistered(entry, settings);
      if (!converted) {
        log(`registered MCP server ${entry.name} has an unsupported config`);
        continue;
      }
      const mgr = ensureConnection(converted);
      void connectServer(mgr, ctx).catch(() => undefined);
    }
    for (const [name, mgr] of [...managed]) {
      if (mgr.config.source === "extension" && !names.has(name)) {
        void disposeServer(mgr);
      }
    }
  });

  // ---------------------------------------------------------------- command --

  const usage =
    "Usage: /mcp [status|connect <server>|disconnect <server>|refresh [server]|tools [server]|resources [server]|apps [server]|prompts [server]|logs [server]|selftest [server]|auth <server> [logout]]";

  const statusText = (): string => {
    const lines = [
      formatStatus(statusRows(), {
        maxMrtrRounds: settings.maxMrtrRounds,
        maxPages: settings.maxPages,
        idleTtlMs: settings.idleTtlMs,
        spillThresholdBytes: settings.spillThresholdBytes,
        cache: settings.cache,
      }),
    ];
    if (loaded.errors.length > 0) lines.push(`config: ${loaded.errors.slice(0, 3).join("; ")}`);
    lines.push(`policy: ${describePolicy(settings.policy)}`);
    lines.push(
      `mcp apps: ${settings.apps.mode}${settings.apps.confirm ? " (confirm)" : ""} · saved under ${appsDirectory}`,
    );
    lines.push("selftest: /mcp selftest [server] · npm run test:integration (live harness)");
    const authServers = [...managed.values()].filter((mgr) => mgr.oauth !== undefined).map((mgr) => mgr.config.name);
    // Only report the OAuth store when a server actually uses OAuth; a tokenless
    // setup has no store worth warning about.
    if (authServers.length > 0) {
      lines.push(`oauth token store: ${oauthStore(settings).describeBackend()}`);
      lines.push(`oauth: ${authServers.join(", ")}`);
    }
    const ghTokenServers = [...managed.values()]
      .filter((mgr) => mgr.config.kind === "http" && mgr.config.hostAuth === "gh-cli")
      .map((mgr) => mgr.config.name);
    if (ghTokenServers.length > 0) lines.push(`gh token (hostAuth: "gh-cli"): ${ghTokenServers.join(", ")}`);
    lines.push(`footer: ${footerText() ?? "(none)"}`);
    if (loaded.projectConfig) lines.push(`project config: ${loaded.projectConfig}`);
    return lines.join("\n");
  };

  const connectAndReport = async (name: string, ctx: ExtensionCommandContext): Promise<void> => {
    const mgr = requireServer(name);
    await connectServer(mgr, ctx);
    const info = mgr.connection.info;
    ctx.ui.notify(
      `MCP ${name}: connected via ${mgr.connection.protocolMode}` +
        (info ? ` (${info.name} ${info.version})` : "") +
        ` · capabilities: ${formatCapabilities(mgr.connection.capabilitiesValue)}`,
      "info",
    );
  };

  const toolListText = async (mgr: ManagedServer, ctx: ExtensionContext): Promise<string> => {
    await connectServer(mgr, ctx);
    const tools = await mgr.connection.listTools();
    const rows = tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      readOnly: tool.annotations?.readOnlyHint === true,
    }));
    const header = `[${mgr.config.name}] ${mgr.connection.protocolMode} · ${formatCapabilities(
      mgr.connection.capabilitiesValue,
    )}`;
    return `${header}\n${formatToolRows(rows)}`;
  };

  pi.registerCommand("mcp", {
    description:
      "MCP servers: status, connect, disconnect, refresh, tools, resources, apps, prompts, logs, selftest, auth",
    handler: async (args, ctx) => {
      activeContext = ctx;
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "status").toLowerCase();
      const target = parts[1];
      try {
        if (sub === "status") {
          // Force a repaint: if the connection is live but the footer lagged, the
          // derived state turns it green here instead of waiting for the next
          // publish.
          publishMcpStatus();
          ctx.ui.notify(statusText(), "info");
          return;
        }
        if (sub === "connect") {
          if (!target) throw new Error(usage);
          await connectAndReport(target, ctx);
          return;
        }
        if (sub === "disconnect") {
          if (!target) throw new Error(usage);
          const mgr = requireServer(target);
          await mgr.connection.disconnect();
          mgr.state = "idle";
          mgr.connectingSince = undefined;
          mgr.error = undefined;
          mgr.pending?.reject(new Error("disconnected"));
          mgr.pending = undefined;
          publishMcpStatus();
          ctx.ui.notify(`MCP ${target}: disconnected (tools reconnect on next call).`, "info");
          return;
        }
        if (sub === "refresh") {
          if (target) {
            const mgr = requireServer(target);
            await mgr.connection.reconnect();
            const toolsOk = await ensureTools(mgr, ctx.signal);
            mgr.state = toolsOk ? "ready" : "error";
            mgr.connectingSince = undefined;
            mgr.error = toolsOk ? undefined : "tools";
            publishMcpStatus();
            ctx.ui.notify(`MCP ${target}: reconnected via ${mgr.connection.protocolMode}.`, "info");
            return;
          }
          await rebuild(ctx);
          await connectAll(ctx);
          ctx.ui.notify(`MCP: reloaded configuration (${managed.size} server(s)).`, "info");
          return;
        }
        if (sub === "tools") {
          await rebuildIfEmpty(ctx);
          const targets = target ? [requireServer(target)] : [...managed.values()];
          const sections: string[] = [];
          for (const mgr of targets) sections.push(await toolListText(mgr, ctx));
          ctx.ui.notify(sections.join("\n\n") || "No MCP servers configured.", "info");
          return;
        }
        if (sub === "resources") {
          await rebuildIfEmpty(ctx);
          const result = await listResourcesTool({ ...(target !== undefined ? { server: target } : {}) }, ctx);
          ctx.ui.notify(result.text, "info");
          return;
        }
        if (sub === "prompts") {
          await rebuildIfEmpty(ctx);
          const result = await promptTool({ action: "list", ...(target !== undefined ? { server: target } : {}) }, ctx);
          ctx.ui.notify(result.content.map((block) => block.text).join("\n\n"), "info");
          return;
        }
        if (sub === "apps") {
          await rebuildIfEmpty(ctx);
          const targets = target ? [requireServer(target)] : [...managed.values()];
          const lines: string[] = [];
          let total = 0;
          for (const mgr of targets) {
            await connectServer(mgr, ctx).catch(() => undefined);
            const resources = await mgr.connection.listResources().catch(() => [] as McpResource[]);
            const apps = resources.filter((resource) => isMcpAppResource(resource.uri, resource.mimeType));
            total += apps.length;
            lines.push(
              `[${mgr.config.name}] ${apps.length} app resource(s)` +
                (apps.length > 0
                  ? `\n${formatResourceRows(
                      apps.map((resource) => ({
                        uri: resource.uri,
                        name: resource.name,
                        mimeType: resource.mimeType,
                        app: true,
                      })),
                    )}`
                  : ""),
            );
          }
          lines.push(
            `mode: ${settings.apps.mode} · ${total} app resource(s) · use read_mcp_resource with an app URI to save ` +
              `(and optionally open) it`,
          );
          ctx.ui.notify(lines.join("\n\n") || "No MCP Apps.", "info");
          return;
        }
        if (sub === "selftest") {
          await rebuildIfEmpty(ctx);
          const targets = target ? [requireServer(target)] : [...managed.values()].filter((mgr) => mgr.config.enabled);
          if (targets.length === 0) throw new Error("No enabled MCP servers to test.");
          const reports: SelftestReport[] = [];
          for (const mgr of targets) {
            const started = Date.now();
            try {
              await connectServer(mgr, ctx);
              const tools = await mgr.connection.listTools().catch(() => []);
              const resources = await mgr.connection.listResources().catch(() => []);
              const templates = await mgr.connection.listResourceTemplates().catch(() => []);
              const prompts = await mgr.connection.listPrompts().catch(() => []);
              reports.push({
                name: mgr.config.name,
                ok: true,
                mode: mgr.connection.protocolMode,
                serverName: mgr.connection.info?.name,
                serverVersion: mgr.connection.info?.version,
                capabilities: formatCapabilities(mgr.connection.capabilitiesValue),
                tools: tools.map((tool) => tool.name),
                resources: resources.length,
                resourceTemplates: templates.length,
                prompts: prompts.length,
                error: undefined,
                durationMs: Date.now() - started,
              });
            } catch (err) {
              reports.push({
                name: mgr.config.name,
                ok: false,
                mode: mgr.connection.protocolMode,
                serverName: mgr.connection.info?.name,
                serverVersion: mgr.connection.info?.version,
                capabilities: formatCapabilities(mgr.connection.capabilitiesValue),
                tools: [],
                resources: 0,
                resourceTemplates: 0,
                prompts: 0,
                error: err instanceof Error ? err.message : String(err),
                durationMs: Date.now() - started,
              });
            }
          }
          ctx.ui.notify(
            reports.map((report) => formatReport(report)).join("\n\n"),
            reports.every((report) => report.ok) ? "info" : "warning",
          );
          return;
        }
        if (sub === "logs") {
          const lines = logBuffer.toLines();
          const filtered = target ? lines.filter((line) => line.includes(`[${target}]`)) : lines;
          ctx.ui.notify(filtered.slice(-80).join("\n") || "No MCP logs yet.", "info");
          return;
        }
        if (sub === "auth") {
          if (!target) throw new Error("Usage: /mcp auth <server> [logout]");
          const mgr = requireServer(target);
          if (!mgr.oauth) {
            const usesGhToken = mgr.config.kind === "http" && mgr.config.hostAuth === "gh-cli";
            throw new Error(
              usesGhToken
                ? `MCP ${target} uses the host gh token ("hostAuth": "gh-cli"); run \`gh auth login\` on the host instead.`
                : `MCP ${target} does not use OAuth (check its headers/oauth config).`,
            );
          }
          if (parts[2] === "logout") {
            await mgr.oauth.logout();
            ctx.ui.notify(`MCP ${target}: OAuth credentials removed.`, "info");
            return;
          }
          await mgr.oauth.login();
          await mgr.connection.disconnect();
          await connectServer(mgr, ctx);
          ctx.ui.notify(`MCP ${target}: signed in.`, "info");
          return;
        }
        ctx.ui.notify(usage, "warning");
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
      }
    },
  });

  const rebuildIfEmpty = async (ctx: ExtensionContext): Promise<void> => {
    if (managed.size === 0) await rebuild(ctx);
  };
}
