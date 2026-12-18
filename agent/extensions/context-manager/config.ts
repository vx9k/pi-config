// config.ts — small, dependency-free config loader for the context-manager
// extension. Config lives at <agentDir>/context-manager.json (optional).
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface MemoryConfig {
  enabled: boolean;
  maxNoteChars: number;
  maxNotesPerScope: number;
  maxInjectedChars: number;
}

export interface PruneConfig {
  enabled: boolean;
  /** Start pruning stale tool results when context usage reaches this percent. */
  atPercent: number;
  /** Always keep this many most-recent tool results untouched. */
  keepRecentToolResults: number;
  /** Only prune tool results at least this many characters long. */
  minChars: number;
  /** Upper bound for a pruned result placeholder. */
  maxPrunedChars: number;
  /** Maximum number of context_edit entries appended per turn. */
  maxPerTurn: number;
}

export interface ContextManagerConfig {
  memory: MemoryConfig;
  prune: PruneConfig;
}

export const DEFAULT_CONFIG: ContextManagerConfig = {
  memory: {
    enabled: true,
    maxNoteChars: 1200,
    maxNotesPerScope: 50,
    maxInjectedChars: 3500,
  },
  prune: {
    enabled: true,
    atPercent: 60,
    keepRecentToolResults: 6,
    minChars: 1200,
    maxPrunedChars: 320,
    maxPerTurn: 6,
  },
};

export function configPath(agentDir: string): string {
  return join(agentDir, "context-manager.json");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const n = Math.trunc(value);
  if (n < min || n > max) return fallback;
  return n;
}

/** Parse a user config object, falling back field-by-field on invalid values. */
export function parseConfig(raw: unknown): ContextManagerConfig {
  const root = asRecord(raw);
  const mem = asRecord(root["memory"]);
  const pr = asRecord(root["prune"]);
  const d = DEFAULT_CONFIG;

  return {
    memory: {
      enabled: bool(mem["enabled"], d.memory.enabled),
      maxNoteChars: integer(mem["maxNoteChars"], d.memory.maxNoteChars, 40, 10_000),
      maxNotesPerScope: integer(mem["maxNotesPerScope"], d.memory.maxNotesPerScope, 1, 1_000),
      maxInjectedChars: integer(mem["maxInjectedChars"], d.memory.maxInjectedChars, 100, 50_000),
    },
    prune: {
      enabled: bool(pr["enabled"], d.prune.enabled),
      atPercent: integer(pr["atPercent"], d.prune.atPercent, 1, 99),
      keepRecentToolResults: integer(pr["keepRecentToolResults"], d.prune.keepRecentToolResults, 0, 1_000),
      minChars: integer(pr["minChars"], d.prune.minChars, 100, 10_000_000),
      maxPrunedChars: integer(pr["maxPrunedChars"], d.prune.maxPrunedChars, 80, 10_000),
      maxPerTurn: integer(pr["maxPerTurn"], d.prune.maxPerTurn, 1, 100),
    },
  };
}

/** Load config from disk; missing or malformed files yield defaults. */
export function loadConfig(agentDir: string): ContextManagerConfig {
  try {
    const text = readFileSync(configPath(agentDir), "utf8");
    return parseConfig(JSON.parse(text));
  } catch {
    return parseConfig(undefined);
  }
}
