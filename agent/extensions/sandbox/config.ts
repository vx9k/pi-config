// config.ts — config loader for the sandbox extension.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface BashSandboxConfig {
  enabled: boolean;
  /** Share the host network namespace (default false: bash has no network). */
  network: boolean;
  extraReadOnly: string[];
  extraWritable: string[];
}

export interface FileGuardConfig {
  enabled: boolean;
  /** Extra roots that file tools may read (workspace is always readable). */
  extraReadable: string[];
  /** Extra roots that file tools may write (workspace is always writable). */
  extraWritable: string[];
  /** Paths that are always denied to file tools and masked in bash sandboxes. */
  denyPaths: string[];
}

export interface SandboxConfig {
  enabled: boolean;
  /** Optional explicit bubblewrap binary path; otherwise PATH / Nix store fallback. */
  bwrapPath?: string;
  bash: BashSandboxConfig;
  files: FileGuardConfig;
}

export const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
  enabled: true,
  bash: {
    enabled: true,
    network: false,
    extraReadOnly: [],
    extraWritable: [],
  },
  files: {
    enabled: true,
    extraReadable: ["/nix/store"],
    extraWritable: [],
    denyPaths: [
      "~/.pi/agent/auth.json",
      "~/.pi/agent/models-store.json",
      "~/.pi/agent/trust.json",
      "~/.pi/agent/sessions",
    ],
  },
};

export function sandboxConfigPath(agentDir: string): string {
  return join(agentDir, "sandbox.json");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function stringArray(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
}

export function parseSandboxConfig(raw: unknown): SandboxConfig {
  const root = asRecord(raw);
  const bash = asRecord(root.bash);
  const files = asRecord(root.files);
  const d = DEFAULT_SANDBOX_CONFIG;
  const bwrapPath = typeof root.bwrapPath === "string" && root.bwrapPath.trim() !== "" ? root.bwrapPath.trim() : undefined;
  return {
    enabled: bool(root.enabled, d.enabled),
    ...(bwrapPath ? { bwrapPath } : {}),
    bash: {
      enabled: bool(bash.enabled, d.bash.enabled),
      network: bool(bash.network, d.bash.network),
      extraReadOnly: stringArray(bash.extraReadOnly, d.bash.extraReadOnly),
      extraWritable: stringArray(bash.extraWritable, d.bash.extraWritable),
    },
    files: {
      enabled: bool(files.enabled, d.files.enabled),
      extraReadable: stringArray(files.extraReadable, d.files.extraReadable),
      extraWritable: stringArray(files.extraWritable, d.files.extraWritable),
      denyPaths: stringArray(files.denyPaths, d.files.denyPaths),
    },
  };
}

export function loadSandboxConfig(agentDir: string): SandboxConfig {
  try {
    return parseSandboxConfig(JSON.parse(readFileSync(sandboxConfigPath(agentDir), "utf8")));
  } catch {
    return parseSandboxConfig(undefined);
  }
}
