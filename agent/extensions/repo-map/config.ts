// config.ts — repo-map settings.

import { readFileSync } from "node:fs";
import { join } from "node:path";

export type RepoMapInject = "turn1" | "always" | "off";

export interface RepoMapConfig {
  enabled: boolean;
  inject: RepoMapInject;
  tokenBudget: number;
  maxFiles: number;
  maxFileBytes: number;
  parser: string;
  cache: boolean;
  /** Workspace-relative prefixes/globs to skip in addition to gitignore. */
  exclude: string[];
}

export const DEFAULT_REPO_MAP_CONFIG: RepoMapConfig = {
  enabled: true,
  inject: "turn1",
  tokenBudget: 1500,
  maxFiles: 2000,
  maxFileBytes: 256 * 1024,
  parser: "auto",
  cache: true,
  exclude: [".git/", "node_modules/", "target/", "dist/", "build/", "vendor/", ".venv/", "__pycache__/", ".pi/"],
};

export function repoMapConfigPath(agentDir: string): string {
  return join(agentDir, "repo-map.json");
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

export function parseRepoMapConfig(raw: unknown): RepoMapConfig {
  const root = isRecord(raw) ? raw : {};
  const defaults = DEFAULT_REPO_MAP_CONFIG;
  const inject = root["inject"];
  const exclude = stringArray(root["exclude"]);
  return {
    enabled: bool(root["enabled"], defaults.enabled),
    inject: inject === "always" || inject === "off" ? inject : "turn1",
    tokenBudget: integer(root["tokenBudget"], defaults.tokenBudget, 100, 20000),
    maxFiles: integer(root["maxFiles"], defaults.maxFiles, 1, 50000),
    maxFileBytes: integer(root["maxFileBytes"], defaults.maxFileBytes, 1024, 4 * 1024 * 1024),
    parser: typeof root["parser"] === "string" && root["parser"] !== "" ? root["parser"] : "auto",
    cache: bool(root["cache"], defaults.cache),
    exclude: exclude.length > 0 ? exclude : [...defaults.exclude],
  };
}

export interface LoadedRepoMapConfig {
  config: RepoMapConfig;
  error: string | undefined;
}

export function loadRepoMapConfig(agentDir: string): LoadedRepoMapConfig {
  try {
    const text = readFileSync(repoMapConfigPath(agentDir), "utf8");
    return { config: parseRepoMapConfig(JSON.parse(text) as unknown), error: undefined };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { config: parseRepoMapConfig(undefined), error: undefined };
    return {
      config: parseRepoMapConfig(undefined),
      error: `${repoMapConfigPath(agentDir)}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
