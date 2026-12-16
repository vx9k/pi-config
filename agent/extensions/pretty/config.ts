// config.ts — config loader for the pretty TUI extension.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SidePanelConfig {
  enabled: boolean;
  /** Preferred right-column width in terminal columns (drag the divider to change). */
  width: number;
  /** Don't show the side panel below this terminal width. */
  minTerminalWidth: number;
  /** Keep write/edit tool calls compact in the main chat (code goes to panel). */
  compactWriteEdit: boolean;
}

export interface PrettyConfig {
  enabled: boolean;
  /** Animated shimmer moving along the editor's top border while working. */
  shimmer: boolean;
  /** Animated braille spinner in the terminal title while working. */
  titlebarSpinner: boolean;
  /** Hide pi's footer (model/context/path move into the editor's bottom border). */
  hideFooter: boolean;
  /** Hide the built-in working row (spinner/status moves into the editor border). */
  hideWorkingRow: boolean;
  /** Turbo "LOCKED THE HELL IN" working animation (faster, flashier). */
  lockedIn: boolean;
  /** Show the last OpenRouter route (provider, fallbacks, cache) in the panel and border. */
  showRoute: boolean;
  /** Colour the working indicator by stage (thinking / writing / reading / tool). */
  phaseColors: boolean;
  sidePanel: SidePanelConfig;
}

export const DEFAULT_PRETTY_CONFIG: PrettyConfig = {
  enabled: true,
  shimmer: true,
  titlebarSpinner: true,
  hideFooter: true,
  hideWorkingRow: true,
  lockedIn: false,
  showRoute: true,
  phaseColors: true,
  sidePanel: {
    enabled: true,
    width: 52,
    minTerminalWidth: 100,
    compactWriteEdit: true,
  },
};

export function prettyConfigPath(agentDir: string): string {
  return join(agentDir, "pretty.json");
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

export function parsePrettyConfig(raw: unknown): PrettyConfig {
  const root = asRecord(raw);
  const sp = asRecord(root["sidePanel"]);
  const d = DEFAULT_PRETTY_CONFIG;
  return {
    enabled: bool(root["enabled"], d.enabled),
    shimmer: bool(root["shimmer"], d.shimmer),
    titlebarSpinner: bool(root["titlebarSpinner"], d.titlebarSpinner),
    hideFooter: bool(root["hideFooter"], d.hideFooter),
    hideWorkingRow: bool(root["hideWorkingRow"], d.hideWorkingRow),
    lockedIn: bool(root["lockedIn"], d.lockedIn),
    showRoute: bool(root["showRoute"], d.showRoute),
    phaseColors: bool(root["phaseColors"], d.phaseColors),
    sidePanel: {
      enabled: bool(sp["enabled"], d.sidePanel.enabled),
      width: integer(sp["width"], d.sidePanel.width, 24, 200),
      minTerminalWidth: integer(sp["minTerminalWidth"], d.sidePanel.minTerminalWidth, 60, 400),
      compactWriteEdit: bool(sp["compactWriteEdit"], d.sidePanel.compactWriteEdit),
    },
  };
}

export function loadPrettyConfig(agentDir: string): PrettyConfig {
  try {
    return parsePrettyConfig(JSON.parse(readFileSync(prettyConfigPath(agentDir), "utf8")));
  } catch {
    return parsePrettyConfig(undefined);
  }
}

/** Persist the config (used when dragging the sidebar divider to remember its width). */
export function savePrettyConfig(agentDir: string, config: PrettyConfig): void {
  try {
    writeFileSync(prettyConfigPath(agentDir), JSON.stringify(config, null, 2) + "\n", "utf8");
  } catch {
    // Best-effort only.
  }
}
