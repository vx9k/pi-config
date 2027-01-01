import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_MCP_SETTINGS,
  effectiveExposure,
  effectiveIdleTtlMs,
  expandEnvTemplate,
  parseMcpConfig,
  parseServerConfig,
  serverEnvironment,
  type McpServerConfig,
} from "../config.ts";

const env = { PATH: "/bin", HOME: "/home/user", SECRET: "s3cret", TERM: "xterm" } as NodeJS.ProcessEnv;

function parse(global: unknown, options: { project?: unknown; trusted?: boolean; settings?: unknown } = {}) {
  return parseMcpConfig({
    global,
    env,
    ...(options.project !== undefined ? { project: options.project } : {}),
    ...(options.trusted !== undefined ? { projectTrusted: options.trusted } : {}),
    ...(options.settings !== undefined ? { settings: options.settings } : {}),
    projectPath: "/work/.pi/mcp.json",
  });
}

test("stdio servers default to sandboxed, network-isolated and env-allowlisted", () => {
  const loaded = parse({
    mcpServers: {
      files: { command: "npx", args: ["-y", "server"], env: { TOKEN: "${SECRET}" } },
    },
  });
  assert.deepEqual(loaded.errors, []);
  const server = loaded.servers[0];
  assert.ok(server);
  assert.equal(server.kind, "stdio");
  assert.equal(server.sandbox, true);
  assert.equal(server.network, false);
  assert.equal(server.env["TOKEN"], "s3cret");
  const envForServer = serverEnvironment(server, DEFAULT_MCP_SETTINGS, env);
  assert.equal(envForServer["PATH"], "/bin");
  assert.equal(envForServer["TOKEN"], "s3cret");
  assert.equal(envForServer["HOME"], undefined, "HOME is not forwarded by default");
  assert.equal(expandEnvTemplate("${SECRET}-${MISSING}", env), "s3cret-${MISSING}");
});

test("HTTP servers reject plain http except on loopback and keep expanded headers", () => {
  const loaded = parse({
    mcpServers: {
      remote: { url: "http://example.com/mcp" },
      local: { url: "http://127.0.0.1:9000/mcp", headers: { Authorization: "Bearer ${SECRET}" } },
    },
  });
  assert.equal(loaded.servers.length, 1);
  assert.match(loaded.errors.join("\n"), /plain http is only allowed for loopback/);
  const local = loaded.servers[0];
  assert.ok(local);
  assert.equal(local.kind, "http");
  assert.equal(local.headers["Authorization"], "Bearer s3cret");
});

test("the hosted GitHub server can take a host token and GitHub toolset headers", () => {
  const loaded = parse({
    mcpServers: {
      github: {
        url: "https://api.githubcopilot.com/mcp/",
        hostAuth: "gh-cli",
        headers: { "X-MCP-Toolsets": "repos,issues", "X-MCP-Readonly": "true" },
        exposure: "deferred",
      },
    },
  });
  assert.deepEqual(loaded.errors, []);
  const github = loaded.servers[0];
  assert.ok(github);
  assert.equal(github.kind, "http");
  assert.equal(github.hostAuth, "gh-cli");
  assert.equal(github.headers["X-MCP-Toolsets"], "repos,issues");
  assert.equal(github.headers["X-MCP-Readonly"], "true");
  assert.equal(github.exposure, "deferred");
});

test("an unknown auth value is rejected instead of silently sending anonymous requests", () => {
  const loaded = parse({
    mcpServers: { github: { url: "https://api.githubcopilot.com/mcp/", hostAuth: "oauth-ish" } },
  });
  assert.equal(loaded.servers.length, 0);
  assert.match(loaded.errors.join("\n"), /"hostAuth" must be "gh-cli"/);
});

test("auth and an Authorization header are mutually exclusive", () => {
  const loaded = parse({
    mcpServers: {
      github: {
        url: "https://api.githubcopilot.com/mcp/",
        hostAuth: "gh-cli",
        headers: { Authorization: "Bearer ${SECRET}" },
      },
    },
  });
  assert.equal(loaded.servers.length, 0);
  assert.match(loaded.errors.join("\n"), /either "hostAuth": "gh-cli" or an Authorization header/);
});

test("project entries replace servers; override-only entries patch exposure/enabled", () => {
  const loaded = parse(
    {
      mcpServers: {
        github: { url: "https://api.githubcopilot.com/mcp/", exposure: "deferred", keepAlive: true },
        docs: { command: "docs-server" },
      },
    },
    {
      trusted: true,
      project: {
        mcpServers: {
          github: { exposure: "direct", enabled: false },
          docs: { command: "docs-server-dev", env: { DEV: "1" } },
        },
      },
    },
  );
  assert.deepEqual(loaded.errors, []);
  const github = loaded.servers.find((server) => server.name === "github");
  assert.ok(github);
  assert.equal(github.enabled, false);
  assert.equal(github.exposure, "direct");
  assert.equal(github.source, "project");
  assert.equal(github.keepAlive, true, "override keeps the global entry fields");
  const docs = loaded.servers.find((server) => server.name === "docs");
  assert.ok(docs);
  assert.equal(docs.kind, "stdio");
  assert.equal(docs.env["DEV"], "1");
  assert.equal(loaded.projectConfig, "/work/.pi/mcp.json");
});

test("project config is ignored when the project is not trusted", () => {
  const loaded = parse(
    { mcpServers: { docs: { command: "docs-server" } } },
    { trusted: false, project: { mcpServers: { docs: { enabled: false } } } },
  );
  assert.equal(loaded.servers[0]?.enabled, true);
  assert.equal(loaded.projectConfig, undefined);
});

test("settings validation clamps values and keeps security defaults", () => {
  const loaded = parse(
    { mcpServers: {} },
    {
      settings: {
        maxMrtrRounds: 999,
        maxPages: 0,
        spillThresholdBytes: 1,
        envAllowlist: [],
        policy: { default: "deny", ask: ["github:delete_*"] },
        oauth: { store: "file", allowFileStore: true, callbackPort: 7777 },
      },
    },
  );
  assert.equal(loaded.settings.maxMrtrRounds, 32);
  assert.equal(loaded.settings.maxPages, 1);
  assert.equal(loaded.settings.spillThresholdBytes, 1);
  assert.deepEqual(loaded.settings.envAllowlist, DEFAULT_MCP_SETTINGS.envAllowlist);
  assert.deepEqual(loaded.settings.policy, { default: "deny", ask: ["github:delete_*"] });
  assert.equal(loaded.settings.oauth.store, "file");
  assert.equal(loaded.settings.oauth.allowFileStore, true);
  assert.equal(loaded.settings.oauth.callbackPort, 7777);
});

test("MCP Apps default to save mode and can be dismissed or opened", () => {
  assert.deepEqual(parse({ mcpServers: {} }).settings.apps, { mode: "save", confirm: true });
  assert.deepEqual(parse({ mcpServers: {} }, { settings: { apps: "off" } }).settings.apps, {
    mode: "off",
    confirm: true,
  });
  assert.deepEqual(parse({ mcpServers: {} }, { settings: { apps: { mode: "open", confirm: false } } }).settings.apps, {
    mode: "open",
    confirm: false,
  });
  assert.deepEqual(parse({ mcpServers: {} }, { settings: { apps: { mode: "bogus" } } }).settings.apps, {
    mode: "save",
    confirm: true,
  });
});

test("server validation reports names, transports and invalid configs", () => {
  const context = { source: "global" as const, settings: DEFAULT_MCP_SETTINGS, env };
  const badName = parseServerConfig("bad name!", { command: "x" }, context);
  assert.equal(typeof badName, "string");
  const both = parseServerConfig("both", { command: "x", url: "https://example.com" }, context);
  assert.ok(typeof both === "string");
  assert.match(both, /not both/);
  const none = parseServerConfig("none", {}, context);
  assert.ok(typeof none === "string");
  assert.match(none, /needs "command"/);
  const overridden = parse({ mcpServers: { a: { command: "x", exposure: "codemode" } } });
  const server = overridden.servers[0];
  assert.ok(server);
  assert.equal(server.exposure, "codemode");
  assert.equal(effectiveExposure(server, "any"), "codemode");
  const legacyAlias = parse({ mcpServers: { a: { command: "x", exposure: "codemode-deferred" } } });
  assert.equal(legacyAlias.servers[0]?.exposure, "codemode");
  const withTools: McpServerConfig = { ...server, toolExposure: { "get_*": "hidden", get_me: "direct" } };
  assert.equal(effectiveExposure(withTools, "get_me"), "direct");
  assert.equal(effectiveExposure(withTools, "get_other"), "hidden");
  const keepAlive: McpServerConfig = { ...server, keepAlive: true };
  assert.equal(effectiveIdleTtlMs(keepAlive, DEFAULT_MCP_SETTINGS), 0);
  assert.equal(effectiveIdleTtlMs(server, DEFAULT_MCP_SETTINGS), DEFAULT_MCP_SETTINGS.idleTtlMs);
});
