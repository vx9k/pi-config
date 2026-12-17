// ssh.ts — pure helpers for forwarding SSH signing/agent access into the tool sandbox.
//
// The inner bubblewrap sandbox normally hides $HOME (including ~/.ssh), clears
// SSH_AUTH_SOCK, and maps host root-owned files to an overflow uid inside the
// user namespace. That breaks both SSH commit signing (ssh-keygen needs the
// key/agent) and git-over-SSH (OpenSSH rejects /etc/ssh config files whose
// owner appears to be nobody). These helpers compute the extra read-only binds,
// env overrides, and ssh_config mask needed when `sandbox.json` enables `ssh`.
import { expandHomeAndEnv } from "../sandbox/guard.ts";
import type { SshSandboxConfig } from "../sandbox/config.ts";
import { isAbsolutePath, toAbsolutePath, type PlatformInfo } from "./platform.ts";
import { hostPlatform } from "./runtime.ts";

export interface SshForwardingOptions {
  config: SshSandboxConfig;
  home: string;
  sourceEnv: NodeJS.ProcessEnv;
  uid?: number | undefined;
  pathExists: (path: string) => boolean;
  isSocket: (path: string) => boolean;
  realpath?: (path: string) => string;
  /** Host platform; Windows uses named pipes and has no /dev/null or ssh_config ownership issue. */
  platform?: PlatformInfo | undefined;
}

export interface SshForwardingPlan {
  /** Extra host paths to bind read-only at the same path inside the sandbox. */
  extraReadOnly: string[];
  /** Environment values needed for agent/key use and non-interactive git SSH. */
  env: Record<string, string>;
  keyDir?: string;
  agentSocket?: string;
  /** Mask the host /etc/ssh/ssh_config target to avoid overflow-uid config errors. */
  maskSystemSshConfig: boolean;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./@%+=,:-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function expandedAbsolute(
  raw: string,
  home: string,
  env: NodeJS.ProcessEnv,
  platform: PlatformInfo,
): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const expanded = toAbsolutePath(expandHomeAndEnv(trimmed, home, env, platform), platform, home);
  return isAbsolutePath(expanded, platform) ? expanded : undefined;
}

/** Candidate SSH agent socket paths, most explicit first. */
export function sshAgentCandidates(options: {
  config: SshSandboxConfig;
  home: string;
  sourceEnv: NodeJS.ProcessEnv;
  uid?: number | undefined;
  platform?: PlatformInfo | undefined;
}): string[] {
  const platform = options.platform ?? hostPlatform();
  const candidates: string[] = [];
  const add = (raw: string | undefined) => {
    if (!raw) return;
    const expanded =
      raw.startsWith("~") || raw.startsWith("$") || raw.startsWith("%")
        ? expandedAbsolute(raw, options.home, options.sourceEnv, platform)
        : isAbsolutePath(raw, platform)
          ? raw
          : undefined;
    if (expanded && !candidates.includes(expanded)) candidates.push(expanded);
  };
  add(options.config.agentSocket);
  const envSock = options.sourceEnv["SSH_AUTH_SOCK"];
  if (typeof envSock === "string" && isAbsolutePath(envSock, platform)) add(envSock);
  // Named-pipe agents (Windows OpenSSH) cannot be bound into a mount sandbox.
  if (platform.isWindows) return candidates;
  const runtimeDir = options.sourceEnv["XDG_RUNTIME_DIR"];
  if (typeof runtimeDir === "string" && runtimeDir.startsWith("/") && !runtimeDir.startsWith("/tmp/")) {
    add(`${runtimeDir}/ssh-agent`);
    add(`${runtimeDir}/ssh-agent.socket`);
    add(`${runtimeDir}/gcr/ssh`);
    add(`${runtimeDir}/gcr/.ssh`);
    add(`${runtimeDir}/keyring/ssh`);
    add(`${runtimeDir}/openssh_agent`);
  }
  if (typeof options.uid === "number" && Number.isInteger(options.uid) && options.uid >= 0) {
    add(`/run/user/${options.uid}/ssh-agent`);
    add(`/run/user/${options.uid}/ssh-agent.socket`);
    add(`/run/user/${options.uid}/gcr/ssh`);
    add(`/run/user/${options.uid}/gcr/.ssh`);
    add(`/run/user/${options.uid}/keyring/ssh`);
    add(`/run/user/${options.uid}/openssh_agent`);
  }
  return candidates;
}

export function buildSshForwardingPlan(options: SshForwardingOptions): SshForwardingPlan {
  const { config } = options;
  if (!config.enabled) {
    return { extraReadOnly: [], env: {}, maskSystemSshConfig: false };
  }
  const platform = options.platform ?? hostPlatform();
  const realpath = options.realpath ?? ((path: string) => path);
  const extraReadOnly: string[] = [];
  const env: Record<string, string> = {};

  const rawKeyDir = config.keyDir.trim() || "~/.ssh";
  const keyDirExpanded = expandedAbsolute(rawKeyDir, options.home, options.sourceEnv, platform);
  let keyDir: string | undefined;
  if (keyDirExpanded && options.pathExists(keyDirExpanded)) {
    keyDir = realpath(keyDirExpanded);
    extraReadOnly.push(keyDir);
  }

  let agentSocket: string | undefined;
  if (config.forwardAgent) {
    for (const candidate of sshAgentCandidates({
      config,
      home: options.home,
      sourceEnv: options.sourceEnv,
      uid: options.uid,
      platform,
    })) {
      if (!options.pathExists(candidate) || !options.isSocket(candidate)) continue;
      agentSocket = realpath(candidate);
      break;
    }
    if (agentSocket) {
      extraReadOnly.push(agentSocket);
      env["SSH_AUTH_SOCK"] = agentSocket;
    }
  }

  let maskSystemSshConfig = false;
  if (config.bypassSystemConfig) {
    // Windows ssh.exe has no /dev/null and no NixOS ownership problem; use the
    // user config when present and otherwise leave ssh's defaults alone.
    maskSystemSshConfig = !platform.isWindows;
    let sshConfig: string | undefined;
    if (keyDir) {
      const userConfig = `${keyDir}${platform.pathSeparator}config`;
      if (options.pathExists(userConfig)) {
        sshConfig = platform.isWindows ? userConfig.replace(/\\/g, "/") : userConfig;
      }
    }
    if (sshConfig === undefined && !platform.isWindows) sshConfig = "/dev/null";
    // -F bypasses /etc/ssh/ssh_config (and its NixOS includes, whose
    // root-owned files appear as overflow uid inside the user namespace).
    const base = sshConfig === undefined ? "ssh" : `ssh -F ${shellQuote(sshConfig)}`;
    env["GIT_SSH_COMMAND"] = `${base} -o BatchMode=yes`;
    env["GIT_TERMINAL_PROMPT"] = "0";
  }

  return {
    extraReadOnly: [...new Set(extraReadOnly)],
    env,
    ...(keyDir ? { keyDir } : {}),
    ...(agentSocket ? { agentSocket } : {}),
    maskSystemSshConfig,
  };
}

/** Resolve the host ssh_config target to mask (follows NixOS /etc symlinks). */
export function resolveSystemSshConfigMask(
  pathExists: (path: string) => boolean,
  realpath: (path: string) => string,
  path = "/etc/ssh/ssh_config",
): string | undefined {
  if (!pathExists(path)) return undefined;
  try {
    return realpath(path);
  } catch {
    return path;
  }
}
