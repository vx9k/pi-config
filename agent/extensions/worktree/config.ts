// config.ts — worktree isolation settings.

import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface WorktreeConfig {
  enabled: boolean;
  /** Workspace-relative directory (default .pi/worktrees). */
  directory: string;
  branchPrefix: string;
  /** Remove dirty worktrees only when the command asks/force is configured. */
  forceRemoveDirty: boolean;
  maxList: number;
}

export const DEFAULT_WORKTREE_CONFIG: WorktreeConfig = {
  enabled: true,
  directory: ".pi/worktrees",
  branchPrefix: "pi/",
  forceRemoveDirty: false,
  maxList: 100,
};

export function worktreeConfigPath(agentDir: string): string {
  return join(agentDir, "worktrees.json");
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

function safeRelative(value: unknown, fallback: string): string {
  if (typeof value !== "string" || value.trim() === "") return fallback;
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalized.startsWith("/") || normalized.includes("..") || /^[A-Za-z]:\//.test(normalized)) return fallback;
  return normalized;
}

export function parseWorktreeConfig(raw: unknown): WorktreeConfig {
  const root = isRecord(raw) ? raw : {};
  const defaults = DEFAULT_WORKTREE_CONFIG;
  return {
    enabled: bool(root["enabled"], defaults.enabled),
    directory: safeRelative(root["directory"], defaults.directory),
    branchPrefix: typeof root["branchPrefix"] === "string" ? root["branchPrefix"] : defaults.branchPrefix,
    forceRemoveDirty: bool(root["forceRemoveDirty"], defaults.forceRemoveDirty),
    maxList: integer(root["maxList"], defaults.maxList, 1, 1000),
  };
}

export interface LoadedWorktreeConfig {
  config: WorktreeConfig;
  error: string | undefined;
}

export function loadWorktreeConfig(agentDir: string): LoadedWorktreeConfig {
  try {
    const text = readFileSync(worktreeConfigPath(agentDir), "utf8");
    return { config: parseWorktreeConfig(JSON.parse(text) as unknown), error: undefined };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { config: parseWorktreeConfig(undefined), error: undefined };
    return {
      config: parseWorktreeConfig(undefined),
      error: `${worktreeConfigPath(agentDir)}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
