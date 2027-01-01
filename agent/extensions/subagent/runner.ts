// runner.ts — spawn an isolated `pi` process for a read-only sub-agent.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { LineRingBuffer } from "../shared/ringbuffer.ts";

export interface SubagentArgsOptions {
  prompt: string;
  tools: readonly string[];
  model?: string | undefined;
  thinking?: string | undefined;
}

export function buildSubagentArgs(options: SubagentArgsOptions): string[] {
  const args: string[] = ["--mode", "json", "-p", "--no-session", "--tools", options.tools.join(",")];
  if (options.model !== undefined) args.push("--model", options.model);
  if (options.thinking !== undefined) args.push("--thinking", options.thinking);
  args.push(options.prompt);
  return args;
}

export interface PiInvocation {
  command: string;
  args: string[];
}

/** Resolve how to start another pi process (managed CLI, node script, or bun). */
export function piInvocation(args: readonly string[]): PiInvocation {
  const currentScript = process.argv[1];
  const bunVirtual =
    currentScript !== undefined &&
    (currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
  if (currentScript !== undefined && !bunVirtual && existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }
  const execName = basename(process.execPath).toLowerCase();
  if (/^(node|bun)(\.exe)?$/.test(execName)) return { command: "pi", args: [...args] };
  return { command: process.execPath, args: [...args] };
}

export interface SubagentUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  turns: number;
  contextTokens: number;
}

export interface ParsedSubagentOutput {
  text: string;
  usage: SubagentUsage;
  model: string | undefined;
}

function emptyUsage(): SubagentUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, contextTokens: 0 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block["type"] === "text" && typeof block["text"] === "string") {
      parts.push(block["text"]);
    }
  }
  return parts.join("\n");
}

/** Parse `--mode json` JSONL: last assistant text + summed usage. */
export function parseJsonlOutput(output: string): ParsedSubagentOutput {
  const usage = emptyUsage();
  let text = "";
  let model: string | undefined;
  for (const line of output.split("\n")) {
    if (line.trim() === "") continue;
    let event: unknown;
    try {
      event = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    if (!isRecord(event) || event["type"] !== "message_end" || !isRecord(event["message"])) continue;
    const message = event["message"];
    if (message["role"] !== "assistant") continue;
    const assistantText = textOf(message["content"]);
    if (assistantText !== "") text = assistantText;
    usage.turns += 1;
    if (typeof message["model"] === "string") model = message["model"];
    const usageRecord = isRecord(message["usage"]) ? message["usage"] : undefined;
    if (usageRecord) {
      usage.input += typeof usageRecord["input"] === "number" ? usageRecord["input"] : 0;
      usage.output += typeof usageRecord["output"] === "number" ? usageRecord["output"] : 0;
      usage.cacheRead += typeof usageRecord["cacheRead"] === "number" ? usageRecord["cacheRead"] : 0;
      usage.cacheWrite += typeof usageRecord["cacheWrite"] === "number" ? usageRecord["cacheWrite"] : 0;
      usage.contextTokens =
        typeof usageRecord["totalTokens"] === "number" ? usageRecord["totalTokens"] : usage.contextTokens;
      if (isRecord(usageRecord["cost"]) && typeof usageRecord["cost"]["total"] === "number") {
        usage.cost += usageRecord["cost"]["total"];
      }
    }
  }
  return { text, usage, model };
}

export interface SubagentProcessOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
  maxTurns: number;
  maxOutputBytes: number;
  signal?: AbortSignal | undefined;
}

export interface SubagentProcessResult {
  text: string;
  usage: SubagentUsage;
  model: string | undefined;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  overTurnLimit: boolean;
  stderr: string;
}

/**
 * Run a child pi process with a timeout, turn cap and output cap. SIGTERM is
 * sent first, SIGKILL after a short grace period.
 */
export async function runSubagentProcess(options: SubagentProcessOptions): Promise<SubagentProcessResult> {
  return await new Promise<SubagentProcessResult>((resolvePromise) => {
    const stderr = new LineRingBuffer(200, 64 * 1024);
    let stdout = "";
    let assistantTurns = 0;
    let timedOut = false;
    let aborted = false;
    let overTurnLimit = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let child: ChildProcess;

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      const parsed = parseJsonlOutput(stdout);
      resolvePromise({
        text: parsed.text,
        usage: parsed.usage,
        model: parsed.model,
        exitCode: code,
        signal,
        timedOut,
        aborted,
        overTurnLimit,
        stderr: stderr.tail(20),
      });
    };

    const stop = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        return;
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }, 3000);
    };

    const onAbort = (): void => {
      aborted = true;
      stop();
    };

    const timeout = setTimeout(
      () => {
        timedOut = true;
        stop();
      },
      Math.max(1000, options.timeoutMs),
    );

    try {
      child = spawn(options.command, options.args, {
        cwd: options.cwd,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      stderr.push(err instanceof Error ? err.message : String(err));
      finish(null, null);
      return;
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length >= options.maxOutputBytes) {
        overTurnLimit = true;
        stop();
        return;
      }
      const text = chunk.toString("utf8");
      stdout += text;
      assistantTurns += (text.match(/"type":"message_end"/g) ?? []).length;
      if (assistantTurns > options.maxTurns) {
        overTurnLimit = true;
        stop();
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr.push(chunk.toString("utf8"));
    });
    child.once("error", (err) => {
      stderr.push(`spawn error: ${err.message}`);
      finish(null, null);
    });
    child.once("close", (code, signal) => {
      finish(code, signal);
    });
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/** Convenience: build args and run a sub-agent with the current pi runtime. */
export async function runSubagent(options: {
  prompt: string;
  tools: readonly string[];
  cwd: string;
  model?: string | undefined;
  thinking?: string | undefined;
  timeoutMs: number;
  maxTurns: number;
  maxOutputBytes: number;
  signal?: AbortSignal | undefined;
}): Promise<SubagentProcessResult> {
  const args = buildSubagentArgs({
    prompt: options.prompt,
    tools: options.tools,
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.thinking !== undefined ? { thinking: options.thinking } : {}),
  });
  const invocation = piInvocation(args);
  return await runSubagentProcess({
    command: invocation.command,
    args: invocation.args,
    cwd: resolve(options.cwd),
    timeoutMs: options.timeoutMs,
    maxTurns: options.maxTurns,
    maxOutputBytes: options.maxOutputBytes,
    ...(options.signal ? { signal: options.signal } : {}),
  });
}
