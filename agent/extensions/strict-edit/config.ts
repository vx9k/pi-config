// config.ts — strict-edit toggles.

import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface StrictEditConfig {
  enabled: boolean;
  /** Reject fuzzy matches (always true today; kept for forward compatibility). */
  strict: boolean;
  /** Use temp-file + atomic rename for the final write. */
  atomic: boolean;
  maxHunks: number;
}

export const DEFAULT_STRICT_EDIT_CONFIG: StrictEditConfig = {
  enabled: true,
  strict: true,
  atomic: true,
  maxHunks: 64,
};

export function strictEditConfigPath(agentDir: string): string {
  return join(agentDir, "strict-edit.json");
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

export function parseStrictEditConfig(raw: unknown): StrictEditConfig {
  const root = isRecord(raw) ? raw : {};
  const defaults = DEFAULT_STRICT_EDIT_CONFIG;
  return {
    enabled: bool(root["enabled"], defaults.enabled),
    strict: bool(root["strict"], defaults.strict),
    atomic: bool(root["atomic"], defaults.atomic),
    maxHunks: integer(root["maxHunks"], defaults.maxHunks, 1, 500),
  };
}

export interface LoadedStrictEditConfig {
  config: StrictEditConfig;
  error: string | undefined;
}

export function loadStrictEditConfig(agentDir: string): LoadedStrictEditConfig {
  try {
    const text = readFileSync(strictEditConfigPath(agentDir), "utf8");
    return { config: parseStrictEditConfig(JSON.parse(text) as unknown), error: undefined };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { config: parseStrictEditConfig(undefined), error: undefined };
    return {
      config: parseStrictEditConfig(undefined),
      error: `${strictEditConfigPath(agentDir)}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
