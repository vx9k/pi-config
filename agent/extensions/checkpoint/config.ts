// config.ts — checkpoint settings.

import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface CheckpointConfig {
  enabled: boolean;
  /** Snapshot before the first edit of each agent turn. */
  auto: boolean;
  /** Remove untracked files created after the checkpoint on rollback. */
  removeUntrackedOnRollback: boolean;
  /** Ask before rollback when a UI exists. */
  confirmRollback: boolean;
  maxList: number;
}

export const DEFAULT_CHECKPOINT_CONFIG: CheckpointConfig = {
  enabled: true,
  auto: true,
  removeUntrackedOnRollback: true,
  confirmRollback: true,
  maxList: 30,
};

export function checkpointConfigPath(agentDir: string): string {
  return join(agentDir, "checkpoints.json");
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

export function parseCheckpointConfig(raw: unknown): CheckpointConfig {
  const root = isRecord(raw) ? raw : {};
  const defaults = DEFAULT_CHECKPOINT_CONFIG;
  return {
    enabled: bool(root["enabled"], defaults.enabled),
    auto: bool(root["auto"], defaults.auto),
    removeUntrackedOnRollback: bool(root["removeUntrackedOnRollback"], defaults.removeUntrackedOnRollback),
    confirmRollback: bool(root["confirmRollback"], defaults.confirmRollback),
    maxList: integer(root["maxList"], defaults.maxList, 1, 200),
  };
}

export interface LoadedCheckpointConfig {
  config: CheckpointConfig;
  error: string | undefined;
}

export function loadCheckpointConfig(agentDir: string): LoadedCheckpointConfig {
  try {
    const text = readFileSync(checkpointConfigPath(agentDir), "utf8");
    return { config: parseCheckpointConfig(JSON.parse(text) as unknown), error: undefined };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { config: parseCheckpointConfig(undefined), error: undefined };
    return {
      config: parseCheckpointConfig(undefined),
      error: `${checkpointConfigPath(agentDir)}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
