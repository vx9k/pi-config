import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyMcpError, effectiveMcpState, formatMcpStatus } from "../status.ts";

test("no configured servers clears the footer slot", () => {
  assert.equal(formatMcpStatus([]), undefined);
});

test("working servers show one green glyph each, sorted by name", () => {
  assert.equal(
    formatMcpStatus([
      { name: "github", state: "ready", tools: 118 },
      { name: "context7", state: "ready", tools: 2 },
    ]),
    "MCP 🟢 context7·2 · 🟢 github·118",
  );
});

test("a green server with zero tools is visibly wrong", () => {
  // Connected but nothing registered is the failure that used to look healthy.
  assert.equal(formatMcpStatus([{ name: "github", state: "ready", tools: 0 }]), "MCP 🟢 github·0");
});

test("connecting, failed and idle servers are distinguishable at a glance", () => {
  assert.equal(
    formatMcpStatus([
      { name: "github", state: "error", error: "auth" },
      { name: "context7", state: "connecting" },
      { name: "docs", state: "idle", tools: 4 },
    ]),
    "MCP 🟡 context7 · ⚪ docs·4 · 🔴 github (auth)",
  );
});

test("an error without a reason still shows the red glyph", () => {
  assert.equal(formatMcpStatus([{ name: "github", state: "error" }]), "MCP 🔴 github");
});

test("connection errors are classified into footer-sized reasons", () => {
  assert.equal(classifyMcpError("request failed: 401 Unauthorized"), "auth");
  assert.equal(classifyMcpError("Access forbidden"), "auth");
  assert.equal(classifyMcpError("operation timed out"), "timeout");
  assert.equal(classifyMcpError("fetch failed: getaddrinfo ENOTFOUND mcp.example.com"), "network");
  assert.equal(classifyMcpError("ECONNREFUSED 127.0.0.1:9"), "network");
  assert.equal(classifyMcpError("tools/list returned garbage"), "error");
});

test("a live connection wins over a lagging connecting marker", () => {
  assert.equal(effectiveMcpState("connecting", true), "ready");
  assert.equal(effectiveMcpState("connecting", false), "connecting");
  // Explicit failures and idle reaps are never masked by a live socket.
  assert.equal(effectiveMcpState("error", true), "error");
  assert.equal(effectiveMcpState("idle", false), "idle");
});

test("a starting server keeps its footer slot without a yellow flash or count", () => {
  assert.equal(
    formatMcpStatus([
      { name: "context7", state: "ready", tools: 9 },
      { name: "github", state: "starting" },
    ]),
    "MCP 🟢 context7·9 · ◌ github",
  );
});
