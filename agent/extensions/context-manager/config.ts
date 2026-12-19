// config.ts — small, dependency-free config loader for the context-manager
// extension. Config lives at <agentDir>/context-manager.json (optional).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isAutoCompactMode, type AutoCompactMode } from "./compaction.ts";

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

export interface MaskConfig {
  enabled: boolean;
  keepRecentToolResults: number;
  minChars: number;
  maxPerTurn: number;
  maxTombstoneChars: number;
}

export interface EpistemicConfig {
  enabled: boolean;
  recordVerification: boolean;
  queryLimit: number;
  queryChars: number;
  halfLifeDays: number;
}

export interface ContextManagerConfig {
  /** Single user-facing compaction mode. All token thresholds are derived. */
  autoCompact: AutoCompactMode;
  /** Deprecation/migration notes shown in /stats; never secrets. */
  warnings: string[];
  memory: MemoryConfig;
  prune: PruneConfig;
  mask: MaskConfig;
  epistemic: EpistemicConfig;
}

export const DEFAULT_CONFIG: ContextManagerConfig = {
  autoCompact: "auto",
  warnings: [],
  epistemic: {
    enabled: true,
    recordVerification: true,
    queryLimit: 12,
    queryChars: 3000,
    halfLifeDays: 30,
  },
  mask: {
    enabled: true,
    keepRecentToolResults: 6,
    minChars: 400,
    maxPerTurn: 6,
    maxTombstoneChars: 240,
  },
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
  const mask = asRecord(root["mask"]);
  const epistemic = asRecord(root["epistemic"]);
  const d = DEFAULT_CONFIG;
  const warnings: string[] = [];
  const legacyPrune = ["enabled", "atPercent", "keepRecentToolResults", "minChars", "maxPrunedChars", "maxPerTurn"];
  const presentLegacy = legacyPrune.filter((key) => key in pr);
  if (!("autoCompact" in root) && presentLegacy.length > 0) {
    warnings.push(
      `prune.${presentLegacy.join(", prune.")} is legacy; autoCompact=${isAutoCompactMode(root["autoCompact"]) ? root["autoCompact"] : d.autoCompact} now derives all thresholds. Legacy keys are still honored for masking caps.`,
    );
  }
  if ("autoCompact" in root && !isAutoCompactMode(root["autoCompact"])) {
    warnings.push(
      `autoCompact must be one of off|auto|aggressive|conservative; using "${d.autoCompact}".`,
    );
  }

  return {
    autoCompact: isAutoCompactMode(root["autoCompact"]) ? root["autoCompact"] : d.autoCompact,
    warnings,
    memory: {
      enabled: bool(mem["enabled"], d.memory.enabled),
      maxNoteChars: integer(mem["maxNoteChars"], d.memory.maxNoteChars, 40, 10_000),
      maxNotesPerScope: integer(mem["maxNotesPerScope"], d.memory.maxNotesPerScope, 1, 1_000),
      maxInjectedChars: integer(mem["maxInjectedChars"], d.memory.maxInjectedChars, 100, 50_000),
    },
    epistemic: {
      enabled: bool(epistemic["enabled"], d.epistemic.enabled),
      recordVerification: bool(epistemic["recordVerification"], d.epistemic.recordVerification),
      queryLimit: integer(epistemic["queryLimit"], d.epistemic.queryLimit, 1, 100),
      queryChars: integer(epistemic["queryChars"], d.epistemic.queryChars, 200, 50_000),
      halfLifeDays: integer(epistemic["halfLifeDays"], d.epistemic.halfLifeDays, 1, 3650),
    },
    mask: {
      enabled: bool(mask["enabled"], d.mask.enabled),
      keepRecentToolResults: integer(
        mask["keepRecentToolResults"],
        d.mask.keepRecentToolResults,
        0,
        1000,
      ),
      minChars: integer(mask["minChars"], d.mask.minChars, 40, 10_000_000),
      maxPerTurn: integer(mask["maxPerTurn"], d.mask.maxPerTurn, 1, 100),
      maxTombstoneChars: integer(mask["maxTombstoneChars"], d.mask.maxTombstoneChars, 80, 2000),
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
export interface LoadedContextManagerConfig {
  config: ContextManagerConfig;
  error: string | undefined;
}

export function loadConfigResult(agentDir: string): LoadedContextManagerConfig {
  try {
    const text = readFileSync(configPath(agentDir), "utf8");
    return { config: parseConfig(JSON.parse(text)), error: undefined };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return {
      config: parseConfig(undefined),
      error: code === "ENOENT" ? undefined : `${configPath(agentDir)}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function loadConfig(agentDir: string): ContextManagerConfig {
  return loadConfigResult(agentDir).config;
}
