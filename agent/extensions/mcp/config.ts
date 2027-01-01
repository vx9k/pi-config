// config.ts — MCP server configuration and client settings (pure Node).
//
// Servers come from `mcp.json` in the agent directory (the same `mcpServers`
// shape other MCP clients use) plus `.pi/mcp.json` in a trusted project.
// Client behaviour lives in a separate `mcp-client.json` so pi's published
// `mcp.json` schema never sees unknown fields.

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isRecord } from "./jsonrpc.ts";
import type { PolicyDecision, McpPolicy } from "./policy.ts";

export type McpExposure = "direct" | "deferred" | "codemode" | "hidden";
export type McpProtocolPreference = "auto" | "2026-07-28" | "2025-11-25";

export interface McpOAuthConfig {
  /** Pre-registered client id (skips dynamic registration). */
  clientId?: string | undefined;
  clientSecret?: string | undefined;
  scope?: string | undefined;
  callbackPort?: number | undefined;
  /** Client ID Metadata Document URL; used instead of DCR when set. */
  clientMetadataUrl?: string | undefined;
  /** Metadata document of the authorization server, when discovery is wrong. */
  authServerMetadataUrl?: string | undefined;
  clientName?: string | undefined;
}

interface ServerCommon {
  name: string;
  enabled: boolean;
  exposure: McpExposure;
  toolExposure: Record<string, McpExposure>;
  description?: string | undefined;
  timeoutSec: number;
  protocol: McpProtocolPreference;
  keepAlive: boolean;
  idleTtlMs?: number | undefined;
  source: "global" | "project" | "extension";
  policy?: McpPolicy | undefined;
}

export interface McpStdioServerConfig extends ServerCommon {
  kind: "stdio";
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string | undefined;
  network: boolean;
  sandbox: boolean;
  extraReadOnly: string[];
  extraWritable: string[];
}

export interface McpHttpServerConfig extends ServerCommon {
  kind: "http";
  url: string;
  headers: Record<string, string>;
  oauth?: McpOAuthConfig | undefined;
  /** Non-OAuth credentials resolved on the host per request. */
  hostAuth?: McpHttpAuth | undefined;
}

/**
 * `"gh-cli"` takes the bearer token from the same host-side discovery as the
 * `gh` tool (`GH_TOKEN`/`GITHUB_TOKEN`, otherwise `gh auth token`), which is the
 * only supported auth for the hosted GitHub MCP server: it publishes no OAuth
 * authorization-server metadata, so the generic OAuth flow cannot complete.
 *
 * Deliberately not called `auth`: pi's built-in MCP client validates that key as
 * `{ provider: <model provider> }` for its own `pi mcp` commands, which share
 * this file, so a string there is a config error in those commands.
 */
export type McpHttpAuth = "gh-cli";

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export type McpAppsMode = "off" | "save" | "open";

export interface McpAppsSettings {
  /** `off` filters `ui://` resources; `save` writes them; `open` also opens. */
  mode: McpAppsMode;
  /** Ask before opening an app in the host browser (`open` mode). */
  confirm: boolean;
}

export interface McpOAuthSettings {
  /** Where tokens are stored. "auto" prefers the OS keychain. */
  store: "auto" | "keychain" | "file";
  /** Allow the encrypted-at-rest file fallback when no keychain is available. */
  allowFileStore: boolean;
  callbackPort: number;
  clientName: string;
}

export interface McpClientSettings {
  /** Connect enabled servers in the background at session start. */
  autoConnect: boolean;
  /** Maximum concurrent connection attempts. */
  maxConcurrentConnects: number;
  /** Idle TTL before a non-keepAlive server is reaped (default 10 min). */
  idleTtlMs: number;
  /** Per-request timeout (list/discovery/health). */
  requestTimeoutSec: number;
  /** Model-facing tool-call timeout. */
  toolTimeoutSec: number;
  /** MRTR round-trip cap (default 8). */
  maxMrtrRounds: number;
  /** Pagination page cap (default 50). */
  maxPages: number;
  /** In-memory TTL caching of cacheable results. */
  cache: boolean;
  /** Open a `subscriptions/listen` stream for servers that support it. */
  subscriptions: boolean;
  /** Forward `notifications/progress` to the pi status line. */
  progress: boolean;
  /** Spill tool payloads above this many bytes to disk (0 disables). */
  spillThresholdBytes: number;
  /** Inline preview size for spilled payloads. */
  spillPreviewBytes: number;
  /** Host environment variables forwarded to sandboxed stdio servers. */
  envAllowlist: string[];
  /** Default policy; per-server policies merge over it. */
  policy: McpPolicy;
  /** MCP Apps handling (default: save, never render inline). */
  apps: McpAppsSettings;
  oauth: McpOAuthSettings;
  /** Answer `roots/list` MRTR requests with the workspace root. */
  serveRoots: boolean;
}

export interface LoadedMcpConfig {
  servers: McpServerConfig[];
  settings: McpClientSettings;
  errors: string[];
  /** Project `.pi/mcp.json` path when it was read. */
  projectConfig: string | undefined;
}

export const DEFAULT_MCP_SETTINGS: McpClientSettings = {
  autoConnect: true,
  maxConcurrentConnects: 3,
  idleTtlMs: 10 * 60 * 1000,
  requestTimeoutSec: 30,
  toolTimeoutSec: 120,
  maxMrtrRounds: 8,
  maxPages: 50,
  cache: true,
  subscriptions: true,
  progress: true,
  spillThresholdBytes: 16 * 1024,
  spillPreviewBytes: 2048,
  envAllowlist: ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TMPDIR", "USER", "LOGNAME", "SHELL"],
  policy: { default: "allow" },
  apps: { mode: "save", confirm: true },
  oauth: { store: "auto", allowFileStore: false, callbackPort: 0, clientName: "pi" },
  serveRoots: true,
};

export function mcpConfigPath(agentDir: string): string {
  return join(agentDir, "mcp.json");
}

export function mcpSettingsPath(agentDir: string): string {
  return join(agentDir, "mcp-client.json");
}

export function projectMcpConfigPath(cwd: string): string {
  return join(resolve(cwd), ".pi", "mcp.json");
}

/** Runtime state (tokens, spill files, locks) lives under the ignored `agent/mcp/`. */
export function mcpStateDir(agentDir: string): string {
  return join(agentDir, "mcp");
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function stringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(value)) return out;
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
}

function boolValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function parseExposure(value: unknown, fallback: McpExposure): McpExposure {
  if (value === "direct" || value === "deferred" || value === "codemode" || value === "hidden") return value;
  // `codemode-deferred` was the pre-1.11 spelling for "reachable from scripts
  // only"; pi now has a first-class `codemode` exposure for it.
  if (value === "codemode-deferred") return "codemode";
  return fallback;
}

export function parseExposureMap(value: unknown): Record<string, McpExposure> {
  const out: Record<string, McpExposure> = {};
  if (!isRecord(value)) return out;
  for (const [pattern, entry] of Object.entries(value)) {
    if (entry === "direct" || entry === "deferred" || entry === "codemode" || entry === "hidden") out[pattern] = entry;
    else if (entry === "codemode-deferred") out[pattern] = "codemode";
  }
  return out;
}

function parseProtocol(value: unknown): McpProtocolPreference {
  if (value === "2026-07-28" || value === "2025-11-25") return value;
  return "auto";
}

function parsePolicyDecision(value: unknown): PolicyDecision | undefined {
  return value === "allow" || value === "ask" || value === "deny" ? value : undefined;
}

export function parsePolicy(value: unknown): McpPolicy | undefined {
  if (!isRecord(value)) return undefined;
  const policy: McpPolicy = {};
  const fallback = parsePolicyDecision(value["default"]);
  if (fallback) policy.default = fallback;
  const allow = stringArray(value["allow"]);
  const ask = stringArray(value["ask"]);
  const deny = stringArray(value["deny"]);
  if (allow.length > 0) policy.allow = allow;
  if (ask.length > 0) policy.ask = ask;
  if (deny.length > 0) policy.deny = deny;
  return policy;
}

function parseOAuth(value: unknown): McpOAuthConfig | undefined {
  if (!isRecord(value)) return undefined;
  const clientId = stringValue(value["clientId"]);
  const clientSecret = stringValue(value["clientSecret"]);
  const scope = stringValue(value["scope"]);
  const callbackPort = typeof value["callbackPort"] === "number" ? value["callbackPort"] : undefined;
  const clientMetadataUrl = stringValue(value["clientMetadataUrl"]);
  const authServerMetadataUrl = stringValue(value["authServerMetadataUrl"]);
  const clientName = stringValue(value["clientName"]);
  const out: McpOAuthConfig = {
    ...(clientId !== undefined ? { clientId } : {}),
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(callbackPort !== undefined ? { callbackPort } : {}),
    ...(clientMetadataUrl !== undefined ? { clientMetadataUrl } : {}),
    ...(authServerMetadataUrl !== undefined ? { authServerMetadataUrl } : {}),
    ...(clientName !== undefined ? { clientName } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Parse the `auth` key of an HTTP server entry; "invalid" marks a bad value. */
function parseHttpAuth(value: unknown): McpHttpAuth | "invalid" | undefined {
  if (value === undefined) return undefined;
  if (value === "gh-cli") return value;
  return "invalid";
}

/** Expand `${VAR}` references from the host environment. */
export function expandEnvTemplate(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name: string) => env[name] ?? whole);
}

function expandRecord(record: Record<string, string>, env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) out[key] = expandEnvTemplate(value, env);
  return out;
}

export interface ParseServerContext {
  source: "global" | "project" | "extension";
  settings: McpClientSettings;
  env: NodeJS.ProcessEnv;
}

function baseCommon(name: string, raw: Record<string, unknown>, context: ParseServerContext): ServerCommon {
  const idleTtlRaw = raw["idleTtlMs"];
  const description = stringValue(raw["description"]);
  const policy = parsePolicy(raw["policy"]);
  return {
    name,
    enabled: boolValue(raw["enabled"], true),
    exposure: parseExposure(raw["exposure"], "direct"),
    toolExposure: parseExposureMap(raw["toolExposure"]),
    ...(description !== undefined ? { description } : {}),
    timeoutSec: clampNumber(raw["timeout"], context.settings.requestTimeoutSec, 1, 3600),
    protocol: parseProtocol(raw["protocol"]),
    keepAlive: boolValue(raw["keepAlive"], false),
    ...(typeof idleTtlRaw === "number" && Number.isFinite(idleTtlRaw)
      ? { idleTtlMs: clampNumber(idleTtlRaw, context.settings.idleTtlMs, 0, 24 * 60 * 60 * 1000) }
      : {}),
    source: context.source,
    ...(policy ? { policy } : {}),
  };
}

/** Parse one `mcpServers` entry; returns an error string when it is invalid. */
export function parseServerConfig(name: string, raw: unknown, context: ParseServerContext): McpServerConfig | string {
  return parseServerEntry(name, raw, context);
}

function parseServerEntry(name: string, raw: unknown, context: ParseServerContext): McpServerConfig | string {
  if (!isRecord(raw)) return `${name}: server entry must be an object`;
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return `${name}: server names may use letters, digits, "_" and "-" only`;
  const common = baseCommon(name, raw, context);
  const url = stringValue(raw["url"]);
  const command = stringValue(raw["command"]);
  if (url !== undefined && command !== undefined) {
    return `${name}: define either "command" (stdio) or "url" (HTTP), not both`;
  }
  if (url !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return `${name}: invalid url "${url}"`;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return `${name}: url must use http(s)`;
    }
    if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
      return `${name}: plain http is only allowed for loopback servers`;
    }
    const oauth = parseOAuth(raw["oauth"]);
    const hostAuth = parseHttpAuth(raw["hostAuth"]);
    if (hostAuth === "invalid") {
      return `${name}: "hostAuth" must be "gh-cli"`;
    }
    const headers = expandRecord(stringRecord(raw["headers"]), context.env);
    const hasAuthorization = Object.keys(headers).some((key) => key.toLowerCase() === "authorization");
    if (hostAuth === "gh-cli" && hasAuthorization) {
      return `${name}: define either "hostAuth": "gh-cli" or an Authorization header, not both`;
    }
    return {
      ...common,
      kind: "http",
      url: parsed.toString(),
      headers,
      ...(oauth ? { oauth } : {}),
      ...(hostAuth === "gh-cli" ? { hostAuth } : {}),
    };
  }
  if (command !== undefined) {
    const cwd = stringValue(raw["cwd"]);
    return {
      ...common,
      kind: "stdio",
      command,
      args: stringArray(raw["args"]),
      env: expandRecord(stringRecord(raw["env"]), context.env),
      ...(cwd !== undefined ? { cwd } : {}),
      network: boolValue(raw["network"], false),
      sandbox: boolValue(raw["sandbox"], true),
      extraReadOnly: stringArray(raw["extraReadOnly"]),
      extraWritable: stringArray(raw["extraWritable"]),
    };
  }
  // An override-only project entry: handled by the caller before this point.
  return `${name}: server needs "command" (stdio) or "url" (HTTP)`;
}

export function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

const OVERRIDE_KEYS = ["enabled", "exposure", "toolExposure"] as const;

function isOverrideOnly(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  if (raw["command"] !== undefined || raw["url"] !== undefined) return false;
  return OVERRIDE_KEYS.some((key) => raw[key] !== undefined);
}

function applyOverride(base: McpServerConfig, raw: Record<string, unknown>): McpServerConfig {
  return {
    ...base,
    ...(typeof raw["enabled"] === "boolean" ? { enabled: raw["enabled"] } : {}),
    ...(raw["exposure"] !== undefined ? { exposure: parseExposure(raw["exposure"], base.exposure) } : {}),
    ...(raw["toolExposure"] !== undefined ? { toolExposure: parseExposureMap(raw["toolExposure"]) } : {}),
    source: "project",
  };
}

function parseServers(
  document: unknown,
  source: "global" | "project",
  settings: McpClientSettings,
  env: NodeJS.ProcessEnv,
  errors: string[],
): McpServerConfig[] {
  if (!isRecord(document)) {
    if (document !== undefined) errors.push(`${source} mcp.json: top-level value must be an object`);
    return [];
  }
  const servers = document["mcpServers"];
  if (servers === undefined) return [];
  if (!isRecord(servers)) {
    errors.push(`${source} mcp.json: "mcpServers" must be an object`);
    return [];
  }
  const parsed: McpServerConfig[] = [];
  for (const [name, raw] of Object.entries(servers)) {
    if (isOverrideOnly(raw)) continue;
    const server = parseServerEntry(name, raw, { source, settings, env });
    if (typeof server === "string") errors.push(`${source} mcp.json: ${server}`);
    else parsed.push(server);
  }
  return parsed;
}

function parseAppsSettings(value: unknown): McpAppsSettings {
  const fallback = { mode: "save", confirm: true } as const;
  if (value === "off" || value === "save" || value === "open") return { ...fallback, mode: value };
  if (!isRecord(value)) return { ...fallback };
  const mode = value["mode"];
  return {
    mode: mode === "off" || mode === "save" || mode === "open" ? mode : fallback.mode,
    confirm: boolValue(value["confirm"], fallback.confirm),
  };
}

function parseSettingsDocument(document: unknown, errors: string[]): McpClientSettings {
  if (document === undefined) return { ...DEFAULT_MCP_SETTINGS };
  if (!isRecord(document)) {
    errors.push("mcp-client.json: top-level value must be an object");
    return { ...DEFAULT_MCP_SETTINGS };
  }
  const d = DEFAULT_MCP_SETTINGS;
  const oauthRaw = isRecord(document["oauth"]) ? document["oauth"] : {};
  const store = oauthRaw["store"];
  const policy = parsePolicy(document["policy"]);
  const apps = parseAppsSettings(document["apps"]);
  const envAllowlist = stringArray(document["envAllowlist"]);
  return {
    autoConnect: boolValue(document["autoConnect"], d.autoConnect),
    maxConcurrentConnects: clampNumber(document["maxConcurrentConnects"], d.maxConcurrentConnects, 1, 16),
    idleTtlMs: clampNumber(document["idleTtlMs"], d.idleTtlMs, 0, 24 * 60 * 60 * 1000),
    requestTimeoutSec: clampNumber(document["requestTimeoutSec"], d.requestTimeoutSec, 1, 300),
    toolTimeoutSec: clampNumber(document["toolTimeoutSec"], d.toolTimeoutSec, 1, 3600),
    maxMrtrRounds: clampNumber(document["maxMrtrRounds"], d.maxMrtrRounds, 1, 32),
    maxPages: clampNumber(document["maxPages"], d.maxPages, 1, 500),
    cache: boolValue(document["cache"], d.cache),
    subscriptions: boolValue(document["subscriptions"], d.subscriptions),
    progress: boolValue(document["progress"], d.progress),
    spillThresholdBytes: clampNumber(document["spillThresholdBytes"], d.spillThresholdBytes, 0, 32 * 1024 * 1024),
    spillPreviewBytes: clampNumber(document["spillPreviewBytes"], d.spillPreviewBytes, 256, 64 * 1024),
    envAllowlist: envAllowlist.length > 0 ? envAllowlist : [...d.envAllowlist],
    policy: policy ?? { ...d.policy },
    apps,
    oauth: {
      store: store === "keychain" || store === "file" ? store : "auto",
      allowFileStore: boolValue(oauthRaw["allowFileStore"], d.oauth.allowFileStore),
      callbackPort: clampNumber(oauthRaw["callbackPort"], d.oauth.callbackPort, 0, 65535),
      clientName: stringValue(oauthRaw["clientName"]) ?? d.oauth.clientName,
    },
    serveRoots: boolValue(document["serveRoots"], d.serveRoots),
  };
}

export interface ParseMcpConfigOptions {
  global: unknown;
  project?: unknown;
  projectTrusted?: boolean;
  settings?: unknown;
  env?: NodeJS.ProcessEnv;
  /** Path of the project config, for diagnostics. */
  projectPath?: string;
}

/**
 * Merge global and project configuration. Project entries replace global
 * entries with the same name; an entry with only `enabled`/`exposure`/
 * `toolExposure` overrides those fields of the global server.
 */
export function parseMcpConfig(options: ParseMcpConfigOptions): LoadedMcpConfig {
  const errors: string[] = [];
  const env = options.env ?? process.env;
  const settings = parseSettingsDocument(options.settings, errors);
  const merged = new Map<string, McpServerConfig>();
  for (const server of parseServers(options.global, "global", settings, env, errors)) {
    merged.set(server.name, server);
  }
  const project = options.projectTrusted === true ? options.project : undefined;
  if (isRecord(project) && isRecord(project["mcpServers"])) {
    for (const [name, raw] of Object.entries(project["mcpServers"])) {
      const existing = merged.get(name);
      if (existing && isOverrideOnly(raw) && isRecord(raw)) {
        merged.set(name, applyOverride(existing, raw));
        continue;
      }
      if (!isOverrideOnly(raw)) {
        const server = parseServerEntry(name, raw, { source: "project", settings, env });
        if (typeof server === "string") errors.push(`project mcp.json: ${server}`);
        else merged.set(name, server);
        continue;
      }
      errors.push(`project mcp.json: override for unknown server "${name}"`);
    }
  }
  return {
    servers: [...merged.values()].sort((a, b) => a.name.localeCompare(b.name)),
    settings,
    errors,
    projectConfig: project !== undefined ? options.projectPath : undefined,
  };
}

function readJson(path: string, errors: string[]): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    errors.push(`${path}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

/** Load `mcp.json` + `mcp-client.json` (and the trusted project file). */
export function loadMcpConfig(options: {
  agentDir: string;
  cwd: string;
  projectTrusted: boolean;
  env?: NodeJS.ProcessEnv;
}): LoadedMcpConfig {
  const errors: string[] = [];
  const global = readJson(mcpConfigPath(options.agentDir), errors);
  const settings = readJson(mcpSettingsPath(options.agentDir), errors);
  const projectPath = projectMcpConfigPath(options.cwd);
  const project = options.projectTrusted ? readJson(projectPath, errors) : undefined;
  const loaded = parseMcpConfig({
    global,
    ...(project !== undefined ? { project } : {}),
    projectTrusted: options.projectTrusted,
    ...(settings !== undefined ? { settings } : {}),
    ...(options.env ? { env: options.env } : {}),
    projectPath,
  });
  return { ...loaded, errors: [...errors, ...loaded.errors] };
}

/** Effective exposure of one tool: exact name, then first matching pattern. */
export function effectiveExposure(server: McpServerConfig, tool: string): McpExposure {
  const exact = server.toolExposure[tool];
  if (exact) return exact;
  for (const [pattern, exposure] of Object.entries(server.toolExposure)) {
    if (pattern.includes("*") && matchPattern(pattern, tool)) return exposure;
  }
  return server.exposure;
}

function matchPattern(pattern: string, value: string): boolean {
  const regex = new RegExp(
    `^${pattern
      .split("*")
      .map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
    "s",
  );
  return regex.test(value);
}

/** Effective idle TTL for one server (keepAlive disables reaping). */
export function effectiveIdleTtlMs(server: McpServerConfig, settings: McpClientSettings): number {
  if (server.keepAlive) return 0;
  return server.idleTtlMs ?? settings.idleTtlMs;
}

/** Environment for a sandboxed stdio server: allowlisted host vars + config env. */
export function serverEnvironment(
  server: McpStdioServerConfig,
  settings: McpClientSettings,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of settings.envAllowlist) {
    const value = env[name];
    if (value !== undefined) out[name] = value;
  }
  return { ...out, ...server.env };
}
