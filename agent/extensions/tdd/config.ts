// config.ts — TDD workflow settings (agent/tdd.json).

import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface TddConfig {
  enabled: boolean;
  /** Green-phase failed-verification cap. */
  maxAttempts: number;
  /** Fast model for the four red test authors; omit for the default model. */
  redModel: string | undefined;
  redThinking: "off" | "low" | "medium" | "high" | undefined;
  redTimeoutSec: number;
  redMaxTurns: number;
  /** Explicit commands; otherwise auto-detected. */
  testCommand: string | undefined;
  typecheckCommand: string | undefined;
  lintCommand: string | undefined;
  formatCommand: string | undefined;
  /** Human-only config override stays armed for this many seconds. */
  overrideSeconds: number;
  maxOutputLines: number;
  maxOutputBytes: number;
}

export const DEFAULT_TDD_CONFIG: TddConfig = {
  enabled: true,
  maxAttempts: 4,
  redModel: undefined,
  redThinking: "low",
  redTimeoutSec: 300,
  redMaxTurns: 20,
  testCommand: undefined,
  typecheckCommand: undefined,
  lintCommand: undefined,
  formatCommand: undefined,
  overrideSeconds: 300,
  maxOutputLines: 120,
  maxOutputBytes: 12_000,
};

export function tddConfigPath(agentDir: string): string {
  return join(agentDir, "tdd.json");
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
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export function parseTddConfig(raw: unknown): TddConfig {
  const root = asRecord(raw);
  const d = DEFAULT_TDD_CONFIG;
  const thinking = root["redThinking"];
  return {
    enabled: bool(root["enabled"], d.enabled),
    maxAttempts: integer(root["maxAttempts"], d.maxAttempts, 1, 10),
    redModel: optionalString(root["redModel"]),
    redThinking:
      thinking === "off" || thinking === "low" || thinking === "medium" || thinking === "high"
        ? thinking
        : d.redThinking,
    redTimeoutSec: integer(root["redTimeoutSec"], d.redTimeoutSec, 30, 3600),
    redMaxTurns: integer(root["redMaxTurns"], d.redMaxTurns, 1, 100),
    testCommand: optionalString(root["testCommand"]),
    typecheckCommand: optionalString(root["typecheckCommand"]),
    lintCommand: optionalString(root["lintCommand"]),
    formatCommand: optionalString(root["formatCommand"]),
    overrideSeconds: integer(root["overrideSeconds"], d.overrideSeconds, 5, 86_400),
    maxOutputLines: integer(root["maxOutputLines"], d.maxOutputLines, 10, 2000),
    maxOutputBytes: integer(root["maxOutputBytes"], d.maxOutputBytes, 1_000, 200_000),
  };
}

export function loadTddConfig(agentDir: string): TddConfig {
  try {
    return parseTddConfig(JSON.parse(readFileSync(tddConfigPath(agentDir), "utf8")) as unknown);
  } catch {
    return parseTddConfig(undefined);
  }
}
