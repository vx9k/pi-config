// config.ts — config loader for the tools extension. Config lives at
// <agentDir>/tools.json (optional).
//
// Every tool has an `implementation` mode:
//   auto     → use the external binary when it is installed, else pi's built-in
//   external → only use the external binary; fall back at run time if it breaks
//   builtin  → never override, keep pi's built-in definition
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Implementation = "auto" | "external" | "builtin";

export interface GrepToolConfig {
  enabled: boolean;
  implementation: Implementation;
  /** Stop after this many matching lines. */
  maxResults: number;
  /** Cap on the bytes of output handed to the model. */
  maxOutputKb: number;
  /** Default context lines around each match (0-10). */
  contextLines: number;
  /** Respect .gitignore/.ignore (rg default). */
  respectGitignore: boolean;
  timeoutSec: number;
}

export interface FindToolConfig {
  enabled: boolean;
  implementation: Implementation;
  /** Stop after this many paths. */
  maxResults: number;
  /** Fuzzy path filter engine when `query` is given. */
  fuzzyEngine: "auto" | "fzf" | "internal";
  respectGitignore: boolean;
  timeoutSec: number;
}

export interface LsToolConfig {
  enabled: boolean;
  implementation: Implementation;
  /** Stop after this many entries. */
  maxEntries: number;
  /** Default tree depth when tree:true. */
  treeLevel: number;
  respectGitignore: boolean;
  timeoutSec: number;
}

export interface ToolsConfig {
  enabled: boolean;
  grep: GrepToolConfig;
  find: FindToolConfig;
  ls: LsToolConfig;
}

export const DEFAULT_TOOLS_CONFIG: ToolsConfig = {
  enabled: true,
  grep: {
    enabled: true,
    implementation: "auto",
    maxResults: 200,
    maxOutputKb: 64,
    contextLines: 0,
    respectGitignore: true,
    timeoutSec: 60,
  },
  find: {
    enabled: true,
    implementation: "auto",
    maxResults: 500,
    fuzzyEngine: "auto",
    respectGitignore: true,
    timeoutSec: 60,
  },
  ls: {
    enabled: true,
    implementation: "auto",
    maxEntries: 200,
    treeLevel: 2,
    respectGitignore: true,
    timeoutSec: 30,
  },
};

export function toolsConfigPath(agentDir: string): string {
  return join(agentDir, "tools.json");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function int(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function implementation(value: unknown, fallback: Implementation): Implementation {
  return value === "auto" || value === "external" || value === "builtin" ? value : fallback;
}

function fuzzyEngine(value: unknown, fallback: FindToolConfig["fuzzyEngine"]): FindToolConfig["fuzzyEngine"] {
  return value === "auto" || value === "fzf" || value === "internal" ? value : fallback;
}

export function parseToolsConfig(value: unknown): ToolsConfig {
  const raw = asRecord(value);
  const grep = asRecord(raw["grep"]);
  const find = asRecord(raw["find"]);
  const ls = asRecord(raw["ls"]);
  const d = DEFAULT_TOOLS_CONFIG;
  return {
    enabled: bool(raw["enabled"], d.enabled),
    grep: {
      enabled: bool(grep["enabled"], d.grep.enabled),
      implementation: implementation(grep["implementation"], d.grep.implementation),
      maxResults: int(grep["maxResults"], d.grep.maxResults, 1, 10_000),
      maxOutputKb: int(grep["maxOutputKb"], d.grep.maxOutputKb, 4, 1024),
      contextLines: int(grep["contextLines"], d.grep.contextLines, 0, 10),
      respectGitignore: bool(grep["respectGitignore"], d.grep.respectGitignore),
      timeoutSec: int(grep["timeoutSec"], d.grep.timeoutSec, 5, 600),
    },
    ls: {
      enabled: bool(ls["enabled"], d.ls.enabled),
      implementation: implementation(ls["implementation"], d.ls.implementation),
      maxEntries: int(ls["maxEntries"], d.ls.maxEntries, 1, 10_000),
      treeLevel: int(ls["treeLevel"], d.ls.treeLevel, 1, 10),
      respectGitignore: bool(ls["respectGitignore"], d.ls.respectGitignore),
      timeoutSec: int(ls["timeoutSec"], d.ls.timeoutSec, 5, 600),
    },
    find: {
      enabled: bool(find["enabled"], d.find.enabled),
      implementation: implementation(find["implementation"], d.find.implementation),
      maxResults: int(find["maxResults"], d.find.maxResults, 1, 10_000),
      fuzzyEngine: fuzzyEngine(find["fuzzyEngine"], d.find.fuzzyEngine),
      respectGitignore: bool(find["respectGitignore"], d.find.respectGitignore),
      timeoutSec: int(find["timeoutSec"], d.find.timeoutSec, 5, 600),
    },
  };
}

export function loadToolsConfig(agentDir: string): ToolsConfig {
  try {
    return parseToolsConfig(JSON.parse(readFileSync(toolsConfigPath(agentDir), "utf8")));
  } catch {
    return parseToolsConfig(undefined);
  }
}
