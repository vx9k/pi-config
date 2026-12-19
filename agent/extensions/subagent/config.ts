// config.ts — sub-agent isolation settings.

import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface SubagentConfig {
  enabled: boolean;
  /** Cheap/fast model for exploration; empty inherits the parent model. */
  model: string | undefined;
  thinking: string | undefined;
  timeoutSec: number;
  maxTurns: number;
  maxParallel: number;
  maxOutputBytes: number;
  /** Tool names requested from the child; policy filters to read-only tools. */
  allowedTools: string[];
}

export const DEFAULT_SUBAGENT_CONFIG: SubagentConfig = {
  enabled: true,
  model: undefined,
  thinking: undefined,
  timeoutSec: 300,
  maxTurns: 12,
  maxParallel: 3,
  maxOutputBytes: 512 * 1024,
  allowedTools: [
    "read",
    "grep",
    "find",
    "ls",
    "repo_map",
    "lsp_read",
    "git_read",
    "gh_read",
    "memory_query",
  ],
};

export function subagentConfigPath(agentDir: string): string {
  return join(agentDir, "subagent.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
}

export function parseSubagentConfig(raw: unknown): SubagentConfig {
  const root = isRecord(raw) ? raw : {};
  const defaults = DEFAULT_SUBAGENT_CONFIG;
  const allowed = stringArray(root["allowedTools"]);
  return {
    enabled: bool(root["enabled"], defaults.enabled),
    model: typeof root["model"] === "string" && root["model"] !== "" ? root["model"] : undefined,
    thinking: typeof root["thinking"] === "string" && root["thinking"] !== "" ? root["thinking"] : undefined,
    timeoutSec: integer(root["timeoutSec"], defaults.timeoutSec, 10, 3600),
    maxTurns: integer(root["maxTurns"], defaults.maxTurns, 1, 100),
    maxParallel: integer(root["maxParallel"], defaults.maxParallel, 1, 8),
    maxOutputBytes: integer(root["maxOutputBytes"], defaults.maxOutputBytes, 16 * 1024, 8 * 1024 * 1024),
    allowedTools: allowed.length > 0 ? allowed : [...defaults.allowedTools],
  };
}

export interface LoadedSubagentConfig {
  config: SubagentConfig;
  error: string | undefined;
}

export function loadSubagentConfig(agentDir: string): LoadedSubagentConfig {
  try {
    const text = readFileSync(subagentConfigPath(agentDir), "utf8");
    return { config: parseSubagentConfig(JSON.parse(text) as unknown), error: undefined };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { config: parseSubagentConfig(undefined), error: undefined };
    return {
      config: parseSubagentConfig(undefined),
      error: `${subagentConfigPath(agentDir)}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
