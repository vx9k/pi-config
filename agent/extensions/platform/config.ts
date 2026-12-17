// config.ts — config loader for the platform tool.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface PlatformToolConfig {
  enabled: boolean;
  /** Allow reading/writing the system clipboard. */
  clipboard: boolean;
  /** Allow opening URLs/paths with the default handler. */
  open: boolean;
  /** Allow revealing paths in the file manager. */
  reveal: boolean;
  /** Allow listing drives/filesystems. */
  drives: boolean;
  /** Allow listing WSL distributions (Windows). */
  wsl: boolean;
  /** Timeout for one platform command. */
  timeoutMs: number;
}

export const DEFAULT_PLATFORM_CONFIG: PlatformToolConfig = {
  enabled: true,
  clipboard: true,
  open: true,
  reveal: true,
  drives: true,
  wsl: true,
  timeoutMs: 15_000,
};

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export function parsePlatformConfig(raw: unknown): PlatformToolConfig {
  const root = asRecord(raw);
  const d = DEFAULT_PLATFORM_CONFIG;
  const timeout = root["timeoutMs"];
  return {
    enabled: bool(root["enabled"], d.enabled),
    clipboard: bool(root["clipboard"], d.clipboard),
    open: bool(root["open"], d.open),
    reveal: bool(root["reveal"], d.reveal),
    drives: bool(root["drives"], d.drives),
    wsl: bool(root["wsl"], d.wsl),
    timeoutMs:
      typeof timeout === "number" && Number.isFinite(timeout)
        ? Math.max(500, Math.min(120_000, Math.round(timeout)))
        : d.timeoutMs,
  };
}

export function platformConfigPath(agentDir: string): string {
  return join(agentDir, "platform.json");
}

export function loadPlatformConfig(agentDir: string): PlatformToolConfig {
  try {
    return parsePlatformConfig(JSON.parse(readFileSync(platformConfigPath(agentDir), "utf8")));
  } catch {
    return parsePlatformConfig(undefined);
  }
}
