// config.ts — config loader for the sandbox extension.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_PROCESS_CONFIG,
  parseProcessConfig,
  type ProcessConfig,
} from "../shared/process.ts";
import {
  DEFAULT_ALLOW_DOMAINS,
  DEFAULT_DENY_DOMAINS,
  NETWORK_MODES,
  isValidDomainPattern,
  type NetworkMode,
} from "./network-policy.ts";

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

export interface NetworkConfig {
  /** "host" preserves legacy --share-net when a tool requests network; "allowlist" uses an isolated netns + allowlist proxy; "isolated" blocks even requested network. */
  mode: NetworkMode;
  allowDomains: string[];
  denyDomains: string[];
  /** Loopback port of the per-sandbox proxy bridge. */
  proxyPort: number;
}

export interface SshSandboxConfig {
  /** Expose the host SSH key dir and (optionally) forwarded SSH agent inside sandboxes. */
  enabled: boolean;
  /** Host SSH key directory; mounted read-only at the same path (expands ~/$VAR). */
  keyDir: string;
  /** Bind the host SSH agent socket and set SSH_AUTH_SOCK in the sandbox. */
  forwardAgent: boolean;
  /** Optional explicit agent socket path; otherwise $SSH_AUTH_SOCK / runtime candidates. */
  agentSocket?: string;
  /** Bypass system ssh_config (GIT_SSH_COMMAND -F and mask /etc/ssh/ssh_config). */
  bypassSystemConfig: boolean;
}

export interface SandboxConfig {
  enabled: boolean;
  /** Optional explicit bubblewrap binary path; otherwise PATH / Nix store fallback. */
  bwrapPath?: string;
  bash: BashSandboxConfig;
  files: FileGuardConfig;
  ssh: SshSandboxConfig;
  network: NetworkConfig;
  process: ProcessConfig;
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
  ssh: {
    enabled: false,
    keyDir: "~/.ssh",
    forwardAgent: true,
    bypassSystemConfig: true,
  },
  network: {
    mode: "host",
    allowDomains: [...DEFAULT_ALLOW_DOMAINS],
    denyDomains: [...DEFAULT_DENY_DOMAINS],
    proxyPort: 18080,
  },
  process: { ...DEFAULT_PROCESS_CONFIG },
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

function domainArray(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => isValidDomainPattern(entry));
}

export function parseSandboxConfig(raw: unknown): SandboxConfig {
  const root = asRecord(raw);
  const bash = asRecord(root["bash"]);
  const files = asRecord(root["files"]);
  const ssh = asRecord(root["ssh"]);
  const network = asRecord(root["network"]);
  const d = DEFAULT_SANDBOX_CONFIG;
  const bwrapPath = typeof root["bwrapPath"] === "string" && root["bwrapPath"].trim() !== "" ? root["bwrapPath"].trim() : undefined;
  const sshKeyDir =
    typeof ssh["keyDir"] === "string" && ssh["keyDir"].trim() !== "" ? ssh["keyDir"].trim() : d.ssh.keyDir;
  const sshAgentSocket =
    typeof ssh["agentSocket"] === "string" && ssh["agentSocket"].trim() !== "" ? ssh["agentSocket"].trim() : undefined;
  const networkMode =
    typeof network["mode"] === "string" && (NETWORK_MODES as readonly string[]).includes(network["mode"])
      ? (network["mode"] as NetworkMode)
      : d.network.mode;
  const proxyPort =
    typeof network["proxyPort"] === "number" &&
    Number.isFinite(network["proxyPort"]) &&
    network["proxyPort"] >= 1024 &&
    network["proxyPort"] <= 65535
      ? Math.round(network["proxyPort"])
      : d.network.proxyPort;
  return {
    enabled: bool(root["enabled"], d.enabled),
    ...(bwrapPath ? { bwrapPath } : {}),
    bash: {
      enabled: bool(bash["enabled"], d.bash.enabled),
      network: bool(bash["network"], d.bash.network),
      extraReadOnly: stringArray(bash["extraReadOnly"], d.bash.extraReadOnly),
      extraWritable: stringArray(bash["extraWritable"], d.bash.extraWritable),
    },
    files: {
      enabled: bool(files["enabled"], d.files.enabled),
      extraReadable: stringArray(files["extraReadable"], d.files.extraReadable),
      extraWritable: stringArray(files["extraWritable"], d.files.extraWritable),
      denyPaths: stringArray(files["denyPaths"], d.files.denyPaths),
    },
    ssh: {
      enabled: bool(ssh["enabled"], d.ssh.enabled),
      keyDir: sshKeyDir,
      forwardAgent: bool(ssh["forwardAgent"], d.ssh.forwardAgent),
      ...(sshAgentSocket ? { agentSocket: sshAgentSocket } : {}),
      bypassSystemConfig: bool(ssh["bypassSystemConfig"], d.ssh.bypassSystemConfig),
    },
    network: {
      mode: networkMode,
      allowDomains: domainArray(network["allowDomains"], d.network.allowDomains),
      denyDomains: domainArray(network["denyDomains"], d.network.denyDomains),
      proxyPort,
    },
    process: parseProcessConfig(root["process"]),
  };
}

export function loadSandboxConfig(agentDir: string): SandboxConfig {
  try {
    return parseSandboxConfig(JSON.parse(readFileSync(sandboxConfigPath(agentDir), "utf8")));
  } catch {
    return parseSandboxConfig(undefined);
  }
}
