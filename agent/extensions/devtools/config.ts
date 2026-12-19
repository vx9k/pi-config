// config.ts — devtools config loader (pure Node).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DiagnosticPattern, DiagnosticSeverity } from "./parsers.ts";

export type CheckKind = "typecheck" | "lint" | "test" | "build" | "check" | "custom";

export interface CommandCheckConfig {
  command: string;
  description?: string;
  kind?: CheckKind;
  timeoutSec?: number;
  network?: boolean;
  enabled?: boolean;
  diagnostic?: boolean;
  cwd?: string;
  env?: Record<string, string>;
}

export interface GitToolConfig {
  enabled: boolean;
  network: boolean;
  timeoutSec: number;
  extraReadOnly: string[];
  extraWritable: string[];
  env: Record<string, string>;
}

export interface GhToolConfig {
  enabled: boolean;
  network: boolean;
  timeoutSec: number;
  /** Host gh config dir mounted read-only (expands ~/$VAR). */
  configDir: string;
  /** Resolve host token via GH_TOKEN/GITHUB_TOKEN or `gh auth token` and pass as GH_TOKEN. */
  tokenFromHost: boolean;
  extraReadOnly: string[];
  extraWritable: string[];
  env: Record<string, string>;
}

export interface ChecksConfig {
  enabled: boolean;
  auto: boolean;
  network: boolean;
  timeoutSec: number;
  extraReadOnly: string[];
  extraWritable: string[];
  env: Record<string, string>;
  commands: Record<string, CommandCheckConfig>;
}

export interface DiagnosticsConfig {
  enabled: boolean;
  includeLsp: boolean;
  includeChecks: boolean;
  maxItems: number;
  /** Extra line-based regex parsers for tools without a built-in format. */
  patterns: DiagnosticPattern[];
}

export interface ReviewConfig {
  enabled: boolean;
  maxDiffBytes: number;
}

export interface DevtoolsConfig {
  enabled: boolean;
  git: GitToolConfig;
  gh: GhToolConfig;
  checks: ChecksConfig;
  diagnostics: DiagnosticsConfig;
  review: ReviewConfig;
}

export const DEFAULT_DEVTOOLS_CONFIG: DevtoolsConfig = {
  enabled: true,
  git: {
    enabled: true,
    network: false,
    timeoutSec: 60,
    extraReadOnly: [],
    extraWritable: [],
    env: {},
  },
  gh: {
    enabled: true,
    network: false,
    timeoutSec: 60,
    configDir: "~/.config/gh",
    tokenFromHost: true,
    extraReadOnly: [],
    extraWritable: [],
    env: {},
  },
  checks: {
    enabled: true,
    auto: true,
    network: false,
    timeoutSec: 180,
    extraReadOnly: [],
    extraWritable: [],
    env: {},
    commands: {},
  },
  diagnostics: {
    enabled: true,
    includeLsp: true,
    includeChecks: true,
    maxItems: 250,
    patterns: [],
  },
  review: {
    enabled: true,
    maxDiffBytes: 40 * 1024,
  },
};

export function devtoolsConfigPath(agentDir: string): string {
  return join(agentDir, "devtools.json");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function numberInRange(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function stringArray(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((x): x is string => typeof x === "string" && x.trim() !== "");
}

function stringRecord(value: unknown, fallback: Record<string, string>): Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { ...fallback };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === "string") out[k] = v;
  }
  return out;
}

const CHECK_KINDS: ReadonlySet<string> = new Set(["typecheck", "lint", "test", "build", "check", "custom"]);
const DIAGNOSTIC_SEVERITIES: ReadonlySet<string> = new Set(["error", "warning", "info", "hint"]);

function parseCommandEntry(raw: unknown): CommandCheckConfig | undefined {
  const r = asRecord(raw);
  if (typeof r["command"] !== "string" || r["command"].trim() === "") return undefined;
  const kind = typeof r["kind"] === "string" && CHECK_KINDS.has(r["kind"]) ? (r["kind"] as CheckKind) : undefined;
  return {
    command: r["command"],
    ...(typeof r["description"] === "string" ? { description: r["description"] } : {}),
    ...(kind ? { kind } : {}),
    ...(typeof r["timeoutSec"] === "number" && Number.isFinite(r["timeoutSec"])
      ? { timeoutSec: Math.min(3600, Math.max(1, r["timeoutSec"])) }
      : {}),
    ...(typeof r["network"] === "boolean" ? { network: r["network"] } : {}),
    ...(typeof r["enabled"] === "boolean" ? { enabled: r["enabled"] } : {}),
    ...(typeof r["diagnostic"] === "boolean" ? { diagnostic: r["diagnostic"] } : {}),
    ...(typeof r["cwd"] === "string" && r["cwd"].trim() !== "" ? { cwd: r["cwd"] } : {}),
    ...(r["env"] && typeof r["env"] === "object" ? { env: stringRecord(r["env"], {}) } : {}),
  };
}

export function parseDevtoolsConfig(raw: unknown): DevtoolsConfig {
  const root = asRecord(raw);
  const git = asRecord(root["git"]);
  const gh = asRecord(root["gh"]);
  const checks = asRecord(root["checks"]);
  const diagnostics = asRecord(root["diagnostics"]);
  const review = asRecord(root["review"]);
  const d = DEFAULT_DEVTOOLS_CONFIG;
  const ghConfigDir =
    typeof gh["configDir"] === "string" && gh["configDir"].trim() !== "" ? gh["configDir"].trim() : d.gh.configDir;
  const commandsRaw = asRecord(checks["commands"]);
  const commands: Record<string, CommandCheckConfig> = {};
  for (const [id, entry] of Object.entries(commandsRaw)) {
    if (!/^[A-Za-z0-9_.:-]+$/.test(id)) continue;
    const parsed = parseCommandEntry(entry);
    if (parsed) commands[id] = parsed;
  }
  const patterns: DiagnosticPattern[] = [];
  for (const entry of Array.isArray(diagnostics["patterns"]) ? diagnostics["patterns"] : []) {
    const r = asRecord(entry);
    const pattern = typeof r["pattern"] === "string" ? r["pattern"] : "";
    if (!pattern) continue;
    const name = typeof r["name"] === "string" && r["name"].trim() !== "" ? r["name"].trim() : "custom";
    const severityRaw = typeof r["severity"] === "string" ? r["severity"].toLowerCase() : undefined;
    const severity =
      severityRaw !== undefined && DIAGNOSTIC_SEVERITIES.has(severityRaw)
        ? (severityRaw as DiagnosticSeverity)
        : undefined;
    patterns.push({ name, pattern, ...(severity ? { severity } : {}) });
  }
  return {
    enabled: bool(root["enabled"], d.enabled),
    git: {
      enabled: bool(git["enabled"], d.git.enabled),
      network: bool(git["network"], d.git.network),
      timeoutSec: numberInRange(git["timeoutSec"], d.git.timeoutSec, 1, 3600),
      extraReadOnly: stringArray(git["extraReadOnly"], d.git.extraReadOnly),
      extraWritable: stringArray(git["extraWritable"], d.git.extraWritable),
      env: stringRecord(git["env"], d.git.env),
    },
    gh: {
      enabled: bool(gh["enabled"], d.gh.enabled),
      network: bool(gh["network"], d.gh.network),
      timeoutSec: numberInRange(gh["timeoutSec"], d.gh.timeoutSec, 1, 3600),
      configDir: ghConfigDir,
      tokenFromHost: bool(gh["tokenFromHost"], d.gh.tokenFromHost),
      extraReadOnly: stringArray(gh["extraReadOnly"], d.gh.extraReadOnly),
      extraWritable: stringArray(gh["extraWritable"], d.gh.extraWritable),
      env: stringRecord(gh["env"], d.gh.env),
    },
    checks: {
      enabled: bool(checks["enabled"], d.checks.enabled),
      auto: bool(checks["auto"], d.checks.auto),
      network: bool(checks["network"], d.checks.network),
      timeoutSec: numberInRange(checks["timeoutSec"], d.checks.timeoutSec, 1, 3600),
      extraReadOnly: stringArray(checks["extraReadOnly"], d.checks.extraReadOnly),
      extraWritable: stringArray(checks["extraWritable"], d.checks.extraWritable),
      env: stringRecord(checks["env"], d.checks.env),
      commands,
    },
    diagnostics: {
      enabled: bool(diagnostics["enabled"], d.diagnostics.enabled),
      includeLsp: bool(diagnostics["includeLsp"], d.diagnostics.includeLsp),
      includeChecks: bool(diagnostics["includeChecks"], d.diagnostics.includeChecks),
      maxItems: numberInRange(diagnostics["maxItems"], d.diagnostics.maxItems, 1, 2000),
      patterns,
    },
    review: {
      enabled: bool(review["enabled"], d.review.enabled),
      maxDiffBytes: numberInRange(review["maxDiffBytes"], d.review.maxDiffBytes, 1024, 1024 * 1024),
    },
  };
}

export interface DevtoolsConfigLoad {
  config: DevtoolsConfig;
  error?: string;
}

export function loadDevtoolsConfig(agentDir: string): DevtoolsConfig {
  return loadDevtoolsConfigResult(agentDir).config;
}

export function loadDevtoolsConfigResult(agentDir: string): DevtoolsConfigLoad {
  const path = devtoolsConfigPath(agentDir);
  try {
    return { config: parseDevtoolsConfig(JSON.parse(readFileSync(path, "utf8"))) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { config: parseDevtoolsConfig(undefined) };
    }
    return {
      config: parseDevtoolsConfig(undefined),
      error: `${path}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
