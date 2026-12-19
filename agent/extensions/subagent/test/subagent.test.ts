import assert from "node:assert/strict";
import { test } from "node:test";
import { formatSubagentResult, parseSubagentResult } from "../contract.ts";
import { sanitizeTools, subagentToolList } from "../policy.ts";
import { buildSubagentArgs, parseJsonlOutput, runSubagentProcess } from "../runner.ts";

test("read-only firewall drops mutating, MCP and unknown tools", () => {
  const tools = sanitizeTools([
    "read",
    "grep",
    "write",
    "edit",
    "bash",
    "memory_write",
    "mcp__github__create_issue",
    "git_read",
    "lsp_read",
    "repo_map",
    "made_up",
    "read",
  ]);
  assert.deepEqual(tools, ["git_read", "grep", "lsp_read", "read", "repo_map"]);
  assert.deepEqual(subagentToolList([]), ["read"]);
  assert.equal(subagentToolList(["write", "bash"]).includes("write"), false);
});

test("sub-agent args are isolated and omit the parent session", () => {
  const args = buildSubagentArgs({
    prompt: "find the bug",
    tools: ["read", "grep"],
    model: "openrouter/cheap",
    thinking: "low",
  });
  assert.deepEqual(args.slice(0, 6), ["--mode", "json", "-p", "--no-session", "--tools", "read,grep"]);
  assert.ok(args.includes("--model"));
  assert.ok(args.includes("openrouter/cheap"));
  assert.equal(args.at(-1), "find the bug");
});

test("findings contract parses JSON, fenced JSON and falls back cleanly", () => {
  const parsed = parseSubagentResult(
    JSON.stringify({
      findings: [
        { claim: "Null deref on empty input", path: "src/a.ts", line: 12, evidence: "input.length" },
        { claim: "missing type guard", path: "src/b.ts" },
      ],
      uncertainties: ["could not run tests"],
      files: ["src/a.ts", "src/b.ts"],
    }),
  );
  assert.equal(parsed.structured, true);
  assert.equal(parsed.findings.length, 2);
  assert.equal(parsed.findings[0]?.line, 12);
  const fenced = parseSubagentResult('Here you go:\n```json\n{"findings":[],"uncertainties":[],"files":[]}\n```');
  assert.equal(fenced.structured, true);
  const text = formatSubagentResult("review", parsed, 2000);
  assert.match(text, /src\/a\.ts:12/);
  assert.match(text, /could not run tests/);
  const fallback = parseSubagentResult("I found something but returned prose");
  assert.equal(fallback.structured, false);
  assert.match(formatSubagentResult("explore", fallback), /no structured findings/);
  assert.ok(formatSubagentResult("review", parsed, 80).length <= 80);
});

test("JSONL parsing sums assistant usage and keeps the last text", () => {
  const lines = [
    {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "first" }],
        usage: { input: 10, output: 5, cost: { total: 0.01 }, totalTokens: 100 },
        model: "m",
      },
    },
    {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "final" }],
        usage: { input: 20, output: 7, cacheRead: 3, cacheWrite: 1, cost: { total: 0.02 }, totalTokens: 200 },
      },
    },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n");
  const parsed = parseJsonlOutput(lines);
  assert.equal(parsed.text, "final");
  assert.equal(parsed.usage.turns, 2);
  assert.equal(parsed.usage.input, 30);
  assert.equal(parsed.usage.output, 12);
  assert.ok(Math.abs(parsed.usage.cost - 0.03) < 1e-9);
  assert.equal(parsed.usage.contextTokens, 200);
  assert.equal(parsed.model, "m");
});

test("child process runner returns text/usage and enforces a timeout", async () => {
  const script = [
    "process.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'{\"findings\":[],\"uncertainties\":[],\"files\":[]}'}],usage:{input:1,output:2,totalTokens:3}}})+'\\n')",
  ].join(";");
  const result = await runSubagentProcess({
    command: process.execPath,
    args: ["-e", script],
    cwd: process.cwd(),
    timeoutMs: 5000,
    maxTurns: 3,
    maxOutputBytes: 10000,
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.text, /findings/);
  assert.equal(result.usage.input, 1);
  assert.equal(result.timedOut, false);

  const timedOut = await runSubagentProcess({
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 60000)"],
    cwd: process.cwd(),
    timeoutMs: 300,
    maxTurns: 3,
    maxOutputBytes: 10000,
  });
  assert.equal(timedOut.timedOut, true);
  assert.notEqual(timedOut.signal, null);
});
