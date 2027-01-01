import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatCapabilities,
  formatPromptRows,
  formatResourceRows,
  formatStatus,
  formatStatusLine,
  formatToolRows,
  truncate,
  type ServerStatus,
} from "../format.ts";

const status: ServerStatus = {
  name: "docs",
  transport: "http",
  source: "global",
  configuredProtocol: "auto",
  status: "connected",
  mode: "2026-07-28",
  serverName: "docs-server",
  serverVersion: "1.2.3",
  toolCount: 7,
  cacheHits: 2,
  cacheMisses: 1,
  error: undefined,
  exposure: "direct",
};

test("status lines show the negotiated mode, identity and cache", () => {
  const line = formatStatusLine(status);
  assert.match(
    line,
    /^- docs \[http\/global\] connected · 2026-07-28 · docs-server 1\.2\.3 · 7 tool\(s\) · cache 2\/3 · direct$/,
  );
  assert.match(formatStatusLine({ ...status, status: "failed", error: "boom\nstack" }), /error: boom stack/);
  const text = formatStatus(
    [status, { ...status, name: "local", transport: "stdio", status: "idle", mode: undefined }],
    {
      maxMrtrRounds: 8,
      maxPages: 50,
      idleTtlMs: 600000,
      spillThresholdBytes: 16384,
      cache: true,
    },
  );
  assert.match(text, /mrtr≤8 · pages≤50 · idle 600s · spill>16384B · cache on/);
  assert.equal(
    formatStatus([], { maxMrtrRounds: 1, maxPages: 1, idleTtlMs: 1, spillThresholdBytes: 1, cache: false }),
    "MCP: no servers configured (agent/mcp.json).",
  );
});

test("capabilities, tools and resources render compactly", () => {
  assert.equal(
    formatCapabilities({
      tools: { listChanged: true },
      resources: { subscribe: true, listChanged: true },
      prompts: {},
      extensions: { "io.modelcontextprotocol/tasks": {} },
    }),
    "tools+listChanged, resources+subscribe+listChanged, prompts, tasks",
  );
  assert.equal(formatCapabilities({}), "none");
  assert.match(
    formatToolRows([
      { name: "echo", description: "Echo text", readOnly: true },
      { name: "write", description: undefined, readOnly: false },
    ]),
    /- echo \[read-only\] — Echo text\n- write/,
  );
  const appRows = formatResourceRows([
    { uri: "ui://widget/index.html", name: "widget", mimeType: "text/html", app: true },
    { uri: "file:///a.txt", name: "a", mimeType: "text/plain" },
  ]);
  assert.match(appRows, /^- \[app\] ui:\/\/widget\/index\.html \(text\/html\) — widget/m);
  assert.match(appRows, /^- file:\/\/\/a\.txt \(text\/plain\) — a$/m);
  assert.match(formatPromptRows([{ name: "review", description: "Review code" }]), /review — Review code/);
  assert.equal(truncate("a  b\nc", 10), "a b c");
  assert.equal(truncate("abcdef", 4), "abc…");
});
