// selftest.ts — live MCP integration harness.
//
// Connects to a real server and reports the negotiated protocol, capabilities
// and list endpoints. It is intentionally outside `test/`: CI stays hermetic.
// Run it on demand with `npm run test:integration -- --server docs` or point it
// at an arbitrary URL/command. `MCP_INTEGRATION` values are accepted by
// pi-extensions-ci; see the MCP README.

import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpConnection } from "../client.ts";
import {
  loadMcpConfig,
  type McpClientSettings,
  type McpHttpServerConfig,
  type McpServerConfig,
  type McpStdioServerConfig,
} from "../config.ts";
import type { McpProtocolVersion } from "../protocol.ts";

interface Options {
  server: string | undefined;
  url: string | undefined;
  stdio: string[] | undefined;
  headers: Record<string, string>;
  host: boolean;
  network: boolean;
  json: boolean;
  trustedProject: boolean;
  timeoutSec: number;
  protocol: McpProtocolVersion | undefined;
}

export interface SelftestReport {
  name: string;
  ok: boolean;
  mode: string | undefined;
  serverName: string | undefined;
  serverVersion: string | undefined;
  capabilities: string;
  tools: string[];
  resources: number;
  resourceTemplates: number;
  prompts: number;
  error: string | undefined;
  durationMs: number;
}

function usage(): string {
  return [
    "Usage: node integration/selftest.ts [options]",
    "",
    "  --server NAME          test a server from agent/mcp.json (default: first enabled)",
    "  --url URL              test an arbitrary Streamable HTTP endpoint",
    "  --stdio CMD [ARGS...]  test an arbitrary stdio command (ends at the next --flag)",
    "  --header K=V           extra HTTP header (repeatable)",
    "  --bearer TOKEN         Authorization: Bearer TOKEN",
    "  --host                 run a --stdio command unsandboxed (default: sandboxed)",
    "  --network              allow network for a --stdio command",
    "  --protocol VERSION     force 2026-07-28 or 2025-11-25",
    "  --trusted-project      read .pi/mcp.json from the current project",
    "  --timeout SEC          overall timeout (default 60)",
    "  --json                 machine-readable output",
    "",
    "Examples:",
    "  node integration/selftest.ts --server docs",
    "  node integration/selftest.ts --url https://example.com/mcp",
    "  node integration/selftest.ts --stdio npx -y @modelcontextprotocol/server-everything --host --network",
  ].join("\n");
}

function parseArgs(argv: readonly string[]): Options | string {
  const options: Options = {
    server: undefined,
    url: undefined,
    stdio: undefined,
    headers: {},
    host: false,
    network: false,
    json: false,
    trustedProject: false,
    timeoutSec: 60,
    protocol: undefined,
  };
  let index = 0;
  while (index < argv.length) {
    const arg = argv[index];
    index += 1;
    if (arg === undefined) break;
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--server") {
      options.server = argv[index];
      index += 1;
      continue;
    }
    if (arg === "--url") {
      options.url = argv[index];
      index += 1;
      continue;
    }
    if (arg === "--header") {
      const raw = argv[index];
      index += 1;
      if (!raw?.includes("=")) return "invalid --header (expected K=V)";
      const [key, ...rest] = raw.split("=");
      if (key) options.headers[key] = rest.join("=");
      continue;
    }
    if (arg === "--bearer") {
      const token = argv[index];
      index += 1;
      if (!token) return "invalid --bearer";
      options.headers["Authorization"] = `Bearer ${token}`;
      continue;
    }
    if (arg === "--stdio") {
      const command: string[] = [];
      while (index < argv.length && !(argv[index] ?? "").startsWith("--")) {
        const value = argv[index];
        if (value !== undefined) command.push(value);
        index += 1;
      }
      if (command.length === 0) return "invalid --stdio (expected a command)";
      options.stdio = command;
      continue;
    }
    if (arg === "--protocol") {
      const version = argv[index];
      index += 1;
      if (version !== "2026-07-28" && version !== "2025-11-25") return "invalid --protocol";
      options.protocol = version;
      continue;
    }
    if (arg === "--timeout") {
      const raw = argv[index];
      index += 1;
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed <= 0) return "invalid --timeout";
      options.timeoutSec = parsed;
      continue;
    }
    if (arg === "--host") {
      options.host = true;
      continue;
    }
    if (arg === "--network") {
      options.network = true;
      continue;
    }
    if (arg === "--trusted-project") {
      options.trustedProject = true;
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  return options;
}

function agentDir(): string {
  return process.env["PI_CODING_AGENT_DIR"] ?? join(homedir(), ".pi", "agent");
}

function customHeaderMap(options: Options): Record<string, string> {
  return options.headers;
}

function customServer(options: Options, settings: McpClientSettings): McpServerConfig {
  const common = {
    enabled: true,
    exposure: "direct" as const,
    toolExposure: {},
    timeoutSec: settings.requestTimeoutSec,
    protocol: options.protocol ?? ("auto" as const),
    keepAlive: false,
    source: "global" as const,
  };
  if (options.url) {
    const server: McpHttpServerConfig = {
      ...common,
      kind: "http",
      name: "selftest",
      url: options.url,
      headers: customHeaderMap(options),
    };
    return server;
  }
  if (options.stdio) {
    const [command, ...args] = options.stdio;
    if (!command) throw new Error("--stdio requires a command");
    const server: McpStdioServerConfig = {
      ...common,
      kind: "stdio",
      name: "selftest",
      command,
      args,
      env: {},
      network: options.network,
      sandbox: !options.host,
      extraReadOnly: [],
      extraWritable: [],
    };
    return server;
  }
  throw new Error("selftest needs --server, --url or --stdio");
}

function spawnHostChild(argv: readonly string[]): Promise<{ child: ChildProcess; kill: () => void }> {
  const [command, ...args] = argv;
  if (!command) return Promise.reject(new Error("empty command"));
  const child = spawn(command, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env,
    detached: process.platform !== "win32",
    windowsHide: process.platform === "win32",
  });
  return Promise.resolve({
    child,
    kill: () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    },
  });
}

/** Human-readable report shared by the CLI and the `/mcp selftest` command. */
export function formatReport(report: SelftestReport, json = false): string {
  if (json) return JSON.stringify(report, null, 2);
  const lines = [
    `${report.ok ? "PASS" : "FAIL"} ${report.name}${report.ok ? ` via ${report.mode ?? "?"}` : ""} (${String(report.durationMs)}ms)`,
  ];
  if (report.serverName) {
    lines.push(`  server: ${report.serverName} ${report.serverVersion ?? ""}`.trimEnd());
  }
  lines.push(`  capabilities: ${report.capabilities}`);
  lines.push(`  tools: ${String(report.tools.length)}${report.tools.length > 0 ? ` (${report.tools.slice(0, 8).join(", ")}${report.tools.length > 8 ? ", …" : ""})` : ""}`);
  lines.push(
    `  resources: ${String(report.resources)} · templates: ${String(report.resourceTemplates)} · prompts: ${String(report.prompts)}`,
  );
  if (report.error) lines.push(`  error: ${report.error}`);
  return lines.join("\n");
}

async function runOne(
  server: McpServerConfig,
  settings: McpClientSettings,
  options: Options,
): Promise<SelftestReport> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error("selftest timed out"));
  }, options.timeoutSec * 1000);
  const logs: string[] = [];
  const connection = new McpConnection({
    server,
    settings,
    agentDir: agentDir(),
    workspace: process.cwd(),
    events: {
      onLog: (line) => {
        logs.push(line);
      },
    },
    ...(options.host && options.stdio
      ? {
          spawnProcess: () => spawnHostChild(options.stdio ?? []),
        }
      : {}),
  });
  try {
    await connection.connect(controller.signal);
    const tools = await connection.listTools(controller.signal).catch(() => []);
    const resources = await connection.listResources(controller.signal).catch(() => []);
    const templates = await connection.listResourceTemplates(controller.signal).catch(() => []);
    const prompts = await connection.listPrompts(controller.signal).catch(() => []);
    return {
      name: server.name,
      ok: true,
      mode: connection.protocolMode,
      serverName: connection.info?.name,
      serverVersion: connection.info?.version,
      capabilities: summarize(connection.capabilitiesValue),
      tools: tools.map((tool) => tool.name),
      resources: resources.length,
      resourceTemplates: templates.length,
      prompts: prompts.length,
      error: undefined,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const lastLog = logs.at(-1);
    return {
      name: server.name,
      ok: false,
      mode: connection.protocolMode,
      serverName: connection.info?.name,
      serverVersion: connection.info?.version,
      capabilities: summarize(connection.capabilitiesValue),
      tools: [],
      resources: 0,
      resourceTemplates: 0,
      prompts: 0,
      error: lastLog ? ` (last log: )` : detail,
      durationMs: Date.now() - started,
    };
  } finally {
    clearTimeout(timer);
    await connection.disconnect().catch(() => undefined);
  }
}

function summarize(capabilities: {
  tools?: { listChanged?: boolean };
  resources?: { subscribe?: boolean; listChanged?: boolean };
  prompts?: { listChanged?: boolean };
  completions?: Record<string, unknown>;
  extensions?: Record<string, Record<string, unknown>>;
}): string {
  const parts: string[] = [];
  if (capabilities.tools) parts.push("tools");
  if (capabilities.resources) parts.push("resources");
  if (capabilities.prompts) parts.push("prompts");
  if (capabilities.completions) parts.push("completions");
  if (capabilities.extensions?.["io.modelcontextprotocol/tasks"]) parts.push("tasks");
  return parts.length > 0 ? parts.join(",") : "none";
}

async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed === "help") {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (typeof parsed === "string") {
    process.stderr.write(`${parsed}\n\n${usage()}\n`);
    return 2;
  }
  const loaded = loadMcpConfig({
    agentDir: agentDir(),
    cwd: process.cwd(),
    projectTrusted: parsed.trustedProject,
  });
  const settings: McpClientSettings = {
    ...loaded.settings,
    autoConnect: false,
    subscriptions: false,
  };
  let servers: McpServerConfig[];
  if (parsed.server !== undefined || (!parsed.url && !parsed.stdio)) {
    const enabled = loaded.servers.filter((server) => server.enabled);
    if (parsed.server !== undefined) {
      const found = loaded.servers.find((server) => server.name === parsed.server);
      if (!found) {
        process.stderr.write(`Unknown MCP server: ${parsed.server}\n`);
        return 2;
      }
      servers = [found];
    } else if (enabled.length > 0) {
      servers = enabled;
    } else {
      process.stderr.write("No enabled MCP server in agent/mcp.json; pass --server, --url or --stdio.\n");
      return 2;
    }
  } else {
    servers = [customServer(parsed, settings)];
  }
  const reports: SelftestReport[] = [];
  for (const server of servers) reports.push(await runOne(server, settings, parsed));
  const output = parsed.json
    ? JSON.stringify(reports, null, 2)
    : reports.map((report) => formatReport(report)).join("\n\n");
  process.stdout.write(`${output}\n`);
  return reports.every((report) => report.ok) ? 0 : 1;
}

const invoked = process.argv[1];
if (invoked !== undefined && resolve(invoked) === resolve(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
