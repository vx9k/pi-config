// config.ts — verify settings.

import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface VerifyCheckConfig {
  id: string;
  command: string;
  match: string[];
  timeoutSec: number;
}

export interface VerifyConfig {
  enabled: boolean;
  /** Automatic self-correction attempts after a failed check. */
  maxAttempts: number;
  timeoutSec: number;
  maxLines: number;
  maxBytes: number;
  /** Skip repeat runs within this window (ms). */
  cooldownMs: number;
  autoDetect: boolean;
  appendSuccess: boolean;
  checks: VerifyCheckConfig[];
}

export const DEFAULT_VERIFY_CONFIG: VerifyConfig = {
  enabled: true,
  maxAttempts: 3,
  timeoutSec: 120,
  maxLines: 60,
  maxBytes: 8192,
  cooldownMs: 1500,
  autoDetect: true,
  appendSuccess: false,
  checks: [],
};

export function verifyConfigPath(agentDir: string): string {
  return join(agentDir, "verify.json");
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

function parseChecks(value: unknown): VerifyCheckConfig[] {
  if (!Array.isArray(value)) return [];
  const checks: VerifyCheckConfig[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw["command"] !== "string" || raw["command"].trim() === "") continue;
    checks.push({
      id: typeof raw["id"] === "string" && raw["id"] !== "" ? raw["id"] : `config:${checks.length + 1}`,
      command: raw["command"],
      match: stringArray(raw["match"]),
      timeoutSec: integer(raw["timeoutSec"], DEFAULT_VERIFY_CONFIG.timeoutSec, 1, 3600),
    });
  }
  return checks;
}

export function parseVerifyConfig(raw: unknown): VerifyConfig {
  const root = isRecord(raw) ? raw : {};
  const defaults = DEFAULT_VERIFY_CONFIG;
  return {
    enabled: bool(root["enabled"], defaults.enabled),
    maxAttempts: integer(root["maxAttempts"], defaults.maxAttempts, 1, 20),
    timeoutSec: integer(root["timeoutSec"], defaults.timeoutSec, 1, 3600),
    maxLines: integer(root["maxLines"], defaults.maxLines, 5, 2000),
    maxBytes: integer(root["maxBytes"], defaults.maxBytes, 512, 1024 * 1024),
    cooldownMs: integer(root["cooldownMs"], defaults.cooldownMs, 0, 60000),
    autoDetect: bool(root["autoDetect"], defaults.autoDetect),
    appendSuccess: bool(root["appendSuccess"], defaults.appendSuccess),
    checks: parseChecks(root["checks"]),
  };
}

export interface LoadedVerifyConfig {
  config: VerifyConfig;
  error: string | undefined;
}

export function loadVerifyConfig(agentDir: string): LoadedVerifyConfig {
  try {
    const text = readFileSync(verifyConfigPath(agentDir), "utf8");
    return { config: parseVerifyConfig(JSON.parse(text) as unknown), error: undefined };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { config: parseVerifyConfig(undefined), error: undefined };
    return {
      config: parseVerifyConfig(undefined),
      error: `${verifyConfigPath(agentDir)}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
