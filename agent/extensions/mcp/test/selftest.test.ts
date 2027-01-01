import assert from "node:assert/strict";
import { test } from "node:test";
import { formatReport, type SelftestReport } from "../integration/selftest.ts";

const report: SelftestReport = {
  name: "docs",
  ok: true,
  mode: "2026-07-28",
  serverName: "docs-server",
  serverVersion: "1.0.0",
  capabilities: "tools,resources,prompts,tasks",
  tools: ["search", "fetch"],
  resources: 2,
  resourceTemplates: 1,
  prompts: 3,
  error: undefined,
  durationMs: 42,
};

test("selftest reports render text and JSON", () => {
  const text = formatReport(report);
  assert.match(text, /^PASS docs via 2026-07-28 \(42ms\)/);
  assert.match(text, /server: docs-server 1\.0\.0/);
  assert.match(text, /capabilities: tools,resources,prompts,tasks/);
  assert.match(text, /tools: 2 \(search, fetch\)/);
  assert.match(text, /resources: 2 · templates: 1 · prompts: 3/);
  const failed = formatReport({ ...report, ok: false, error: "connection refused" });
  assert.match(failed, /^FAIL docs/);
  assert.match(failed, /error: connection refused/);
  const parsed = JSON.parse(formatReport(report, true)) as SelftestReport;
  assert.equal(parsed.tools.length, 2);
  assert.equal(parsed.mode, "2026-07-28");
});
