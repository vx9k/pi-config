// config.ts — config loader for the sandbox extension.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PROCESS_CONFIG, parseProcessConfig, type ProcessConfig } from "../shared/process.ts";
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

export interface ToolchainsConfig {
  /**
   * Mount existing host toolchains (`~/.rustup`, `~/.nvm`, `~/.pyenv`, …)
   * read-only into sandboxed processes so commands reuse installed software
   * instead of downloading it again into a throwaway home.
   */
  enabled: boolean;
  /**
   * Sandbox home for caches/installs: "session" keeps a per-process temp dir
   * that is deleted when pi quits, "persistent" keeps `<agentDir>/sandbox/home`
   * across restarts, "off" uses a private tmpfs per command.
   */
  home: SandboxHomeMode;
  /** Host directory for a persistent home (default `<agentDir>/sandbox`). */
  stateDir?: string;
  /** Extra host roots mounted read-only into sandboxes (expands ~/$VAR). */
  extraReadOnly: string[];
  /** Extra env vars for sandboxed commands (e.g. PYTHONPATH, LD_LIBRARY_PATH). */
  extraEnv: Record<string, string>;
}

export type SandboxHomeMode = "session" | "persistent" | "off";

export const SANDBOX_HOME_MODES: readonly SandboxHomeMode[] = ["session", "persistent", "off"];

export type TrustPromptMode = "ask" | "always" | "never";

export interface PermissionsConfig {
  /** Ask for path access when nothing covers a request. */
  enabled: boolean;
  /** Folder trust prompt: ask (interactive), always trust, never trust. */
  trustPrompt: TrustPromptMode;
  /** Persist "always" grants to permissions-state.json. */
  persist: boolean;
  /** Deny a permission prompt that is not answered within this window (0 = wait forever). */
  promptTimeoutMs: number;
  /** Upper bound on remembered grants. */
  maxGrants: number;
}

export type WindowsSandboxBackend = "policy" | "wsl";

export interface WindowsSandboxConfig {
  /** "policy" runs natively with cleared env + trust gate; "wsl" delegates into a distro. */
  backend: WindowsSandboxBackend;
  /** WSL distribution for the wsl backend (undefined = default distro). */
  distro?: string;
  /** Mount root used when mapping `C:\\x` to a distro path. */
  mountRoot?: string;
}

export interface SandboxConfig {
  enabled: boolean;
  /** Optional explicit bubblewrap binary path; otherwise PATH / Nix store fallback. */
  bwrapPath?: string;
  /** Optional shell for `shellCommand` execution (pi's `shellPath` equivalent). */
  shellPath?: string;
  /** Host toolchain passthrough and the sandbox home. */
  toolchains: ToolchainsConfig;
  /** Deny-by-default filesystem permissions and folder trust. */
  permissions: PermissionsConfig;
  /** Windows-only backend selection. */
  windows: WindowsSandboxConfig;
  bash: BashSandboxConfig;
  files: FileGuardConfig;
  ssh: SshSandboxConfig;
  network: NetworkConfig;
  process: ProcessConfig;
}

export const DEFAULT_PERMISSIONS_CONFIG: PermissionsConfig = {
  enabled: true,
  trustPrompt: "ask",
  persist: true,
  promptTimeoutMs: 120_000,
  maxGrants: 200,
};

export const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
  enabled: true,
  toolchains: {
    enabled: true,
    // Per-process temp dir under <tmpdir>/pi: caches survive between commands,
    // and the directory is deleted when pi quits. Use "persistent" to keep
    // caches across restarts, or "off" for a private tmpfs per command.
    home: "session",
    extraReadOnly: [],
    extraEnv: {},
  },
  permissions: { ...DEFAULT_PERMISSIONS_CONFIG },
  windows: { backend: "policy" },
  bash: {
    enabled: true,
    network: false,
    extraReadOnly: [],
    extraWritable: [],
  },
  files: {
    enabled: true,
    // Empty by default: paths are granted at runtime through folder trust and
    // permission prompts, never pre-allowed by configuration.
    extraReadable: [],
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

export const TRUST_PROMPT_MODES: readonly TrustPromptMode[] = ["ask", "always", "never"];

function expandConfigPath(value: string): string {
  if (!value.startsWith("~")) return value;
  return join(homedir(), value.slice(1).replace(/^[\\/]+/, ""));
}

export function sandboxConfigPath(agentDir: string): string {
  return join(agentDir, "sandbox.json");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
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
  const permissions = asRecord(root["permissions"]);
  const windows = asRecord(root["windows"]);
  const toolchains = asRecord(root["toolchains"]);
  const d = DEFAULT_SANDBOX_CONFIG;
  const bwrapPath =
    typeof root["bwrapPath"] === "string" && root["bwrapPath"].trim() !== "" ? root["bwrapPath"].trim() : undefined;
  const shellPathRaw =
    typeof root["shellPath"] === "string" && root["shellPath"].trim() !== "" ? root["shellPath"].trim() : undefined;
  const shellPath = shellPathRaw !== undefined ? expandConfigPath(shellPathRaw) : undefined;
  const trustPrompt =
    typeof permissions["trustPrompt"] === "string" &&
    (TRUST_PROMPT_MODES as readonly string[]).includes(permissions["trustPrompt"])
      ? (permissions["trustPrompt"] as TrustPromptMode)
      : d.permissions.trustPrompt;
  const promptTimeoutMsRaw = permissions["promptTimeoutMs"];
  const promptTimeoutMs =
    typeof promptTimeoutMsRaw === "number" && Number.isFinite(promptTimeoutMsRaw) && promptTimeoutMsRaw >= 0
      ? Math.min(3_600_000, Math.round(promptTimeoutMsRaw))
      : d.permissions.promptTimeoutMs;
  const maxGrants =
    typeof permissions["maxGrants"] === "number" && Number.isFinite(permissions["maxGrants"])
      ? Math.max(1, Math.min(10_000, Math.round(permissions["maxGrants"])))
      : d.permissions.maxGrants;
  const toolchainsStateDir =
    typeof toolchains["stateDir"] === "string" && toolchains["stateDir"].trim() !== ""
      ? toolchains["stateDir"].trim()
      : undefined;
  const toolchainsHome =
    typeof toolchains["home"] === "string" && (SANDBOX_HOME_MODES as readonly string[]).includes(toolchains["home"])
      ? (toolchains["home"] as SandboxHomeMode)
      : d.toolchains.home;
  const toolchainsEnv = asRecord(toolchains["extraEnv"]);
  const extraEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(toolchainsEnv)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string" || value === "") continue;
    extraEnv[key] = value;
  }
  const windowsBackend =
    windows["backend"] === "policy" || windows["backend"] === "wsl" ? windows["backend"] : d.windows.backend;
  const windowsDistro =
    typeof windows["distro"] === "string" && windows["distro"].trim() !== "" ? windows["distro"].trim() : undefined;
  const windowsMountRoot =
    typeof windows["mountRoot"] === "string" && /^\/[A-Za-z0-9_./-]*$/.test(windows["mountRoot"])
      ? windows["mountRoot"].replace(/\/+$/, "")
      : undefined;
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
    ...(shellPath !== undefined ? { shellPath } : {}),
    permissions: {
      enabled: bool(permissions["enabled"], d.permissions.enabled),
      trustPrompt,
      persist: bool(permissions["persist"], d.permissions.persist),
      promptTimeoutMs,
      maxGrants,
    },
    toolchains: {
      enabled: bool(toolchains["enabled"], d.toolchains.enabled),
      home: toolchainsHome,
      ...(toolchainsStateDir !== undefined ? { stateDir: toolchainsStateDir } : {}),
      extraReadOnly: stringArray(toolchains["extraReadOnly"], d.toolchains.extraReadOnly),
      extraEnv,
    },
    windows: {
      backend: windowsBackend,
      ...(windowsDistro !== undefined ? { distro: windowsDistro } : {}),
      ...(windowsMountRoot !== undefined ? { mountRoot: windowsMountRoot } : {}),
    },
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

export interface SandboxConfigLoad {
  config: SandboxConfig;
  error?: string;
}

export function loadSandboxConfig(agentDir: string): SandboxConfig {
  return loadSandboxConfigResult(agentDir).config;
}

export function loadSandboxConfigResult(agentDir: string): SandboxConfigLoad {
  const path = sandboxConfigPath(agentDir);
  try {
    return { config: parseSandboxConfig(JSON.parse(readFileSync(path, "utf8"))) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { config: parseSandboxConfig(undefined) };
    }
    return {
      config: parseSandboxConfig(undefined),
      error: `${path}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
