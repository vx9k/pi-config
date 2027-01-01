// config.ts — config loader for the pretty TUI extension.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { VtFeature, VtOverrides } from "../shared/vt.ts";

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
  /** Animated braille spinner in the terminal title while working. */
  titlebarSpinner: boolean;
  /** Hide pi's footer (model/context/path move into the editor's bottom border). */
  hideFooter: boolean;
  /** Hide the built-in working row (spinner/status moves into the editor border). */
  hideWorkingRow: boolean;
  /** Show the last OpenRouter route (provider, fallbacks, cache) in the panel and border. */
  showRoute: boolean;
  /** Colour the working indicator by stage (thinking / writing / reading / tool). */
  phaseColors: boolean;
  sidePanel: SidePanelConfig;
  /** Terminal-protocol overrides; see `shared/vt.ts` for the detection order. */
  terminal: TerminalConfig;
}

export interface TerminalConfig {
  /** `auto` probes, `off` silences every optional sequence, a map forces features. */
  vt: VtOverrides;
}

export const DEFAULT_PRETTY_CONFIG: PrettyConfig = {
  enabled: true,
  titlebarSpinner: true,
  hideFooter: true,
  hideWorkingRow: true,
  showRoute: true,
  phaseColors: true,
  sidePanel: {
    enabled: true,
    width: 52,
    minTerminalWidth: 100,
    compactWriteEdit: true,
  },
  terminal: { vt: "auto" },
};

const VT_FEATURES: readonly VtFeature[] = ["osc133", "osc9_4", "osc7", "dec1004", "kittyGraphics", "title"];

function parseVtOverrides(value: unknown, fallback: VtOverrides): VtOverrides {
  if (value === "auto" || value === "off") return value;
  const record = asRecord(value);
  const overrides: Partial<Record<VtFeature, boolean>> = {};
  let seen = false;
  for (const feature of VT_FEATURES) {
    const forced = record[feature];
    if (typeof forced === "boolean") {
      overrides[feature] = forced;
      seen = true;
    }
  }
  return seen ? overrides : fallback;
}

export function prettyConfigPath(agentDir: string): string {
  return join(agentDir, "pretty.json");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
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
    titlebarSpinner: bool(root["titlebarSpinner"], d.titlebarSpinner),
    hideFooter: bool(root["hideFooter"], d.hideFooter),
    hideWorkingRow: bool(root["hideWorkingRow"], d.hideWorkingRow),
    showRoute: bool(root["showRoute"], d.showRoute),
    phaseColors: bool(root["phaseColors"], d.phaseColors),
    sidePanel: {
      enabled: bool(sp["enabled"], d.sidePanel.enabled),
      width: integer(sp["width"], d.sidePanel.width, 24, 200),
      minTerminalWidth: integer(sp["minTerminalWidth"], d.sidePanel.minTerminalWidth, 60, 400),
      compactWriteEdit: bool(sp["compactWriteEdit"], d.sidePanel.compactWriteEdit),
    },
    terminal: { vt: parseVtOverrides(asRecord(root["terminal"])["vt"], d.terminal.vt) },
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
