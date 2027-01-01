import assert from "node:assert/strict";
import { test } from "node:test";
import type { SshSandboxConfig } from "../../sandbox/config.ts";
import { detectPlatform } from "../platform.ts";
import {
  buildSshForwardingPlan,
  resolveSystemSshConfigMask,
  sshAgentCandidates,
  type SshForwardingOptions,
} from "../ssh.ts";

// The POSIX expectations below are the Linux backend's behaviour, so pin the
// platform instead of inheriting the host (Windows has no /dev/null or unix
// agent sockets).
const linux = detectPlatform({ platform: "linux", env: { HOME: "/home/tester" } });

function config(overrides: Partial<SshSandboxConfig> = {}): SshSandboxConfig {
  return {
    enabled: true,
    keyDir: "~/.ssh",
    forwardAgent: true,
    bypassSystemConfig: true,
    ...overrides,
  };
}

function plan(options: Omit<SshForwardingOptions, "platform">) {
  return buildSshForwardingPlan({ ...options, platform: linux });
}

test("ssh forwarding disabled produces no mounts/env/mask", () => {
  const result = plan({
    config: config({ enabled: false }),
    home: "/home/tester",
    sourceEnv: { SSH_AUTH_SOCK: "/run/user/1000/gcr/ssh" },
    uid: 1000,
    pathExists: () => true,
    isSocket: () => true,
  });
  assert.deepEqual(result, { extraReadOnly: [], env: {}, maskSystemSshConfig: false });
});

test("ssh forwarding mounts key dir and forwards agent from env", () => {
  const existing = new Set(["/home/tester/.ssh", "/home/tester/.ssh/id_ed25519", "/run/user/1000/gcr/ssh"]);
  const sockets = new Set(["/run/user/1000/gcr/ssh"]);
  const result = plan({
    config: config(),
    home: "/home/tester",
    sourceEnv: { SSH_AUTH_SOCK: "/run/user/1000/gcr/ssh" },
    uid: 1000,
    pathExists: (p) => existing.has(p),
    isSocket: (p) => sockets.has(p),
  });
  assert.deepEqual(result.extraReadOnly, ["/home/tester/.ssh", "/run/user/1000/gcr/ssh"]);
  assert.equal(result.keyDir, "/home/tester/.ssh");
  assert.equal(result.agentSocket, "/run/user/1000/gcr/ssh");
  assert.equal(result.env["SSH_AUTH_SOCK"], "/run/user/1000/gcr/ssh");
  assert.equal(result.env["GIT_SSH_COMMAND"], "ssh -F /dev/null -o BatchMode=yes");
  assert.equal(result.env["GIT_TERMINAL_PROMPT"], "0");
  assert.equal(result.maskSystemSshConfig, true);
});

test("ssh forwarding uses user ssh config and falls back to runtime agent candidates", () => {
  const existing = new Set(["/home/tester/.ssh", "/home/tester/.ssh/config", "/run/user/1000/gcr/ssh"]);
  const sockets = new Set(["/run/user/1000/gcr/ssh"]);
  const result = plan({
    config: config(),
    home: "/home/tester",
    sourceEnv: { XDG_RUNTIME_DIR: "/run/user/1000" },
    uid: 1000,
    pathExists: (p) => existing.has(p),
    isSocket: (p) => sockets.has(p),
  });
  assert.equal(result.agentSocket, "/run/user/1000/gcr/ssh");
  assert.match(result.env["GIT_SSH_COMMAND"] ?? "", /^ssh -F \/home\/tester\/\.ssh\/config -o BatchMode=yes$/);
  assert.ok(
    sshAgentCandidates({
      config: config({ agentSocket: "$HOME/custom.sock" }),
      home: "/home/tester",
      sourceEnv: { HOME: "/home/tester", SSH_AUTH_SOCK: "/tmp/ignored" },
      uid: 1000,
      platform: linux,
    }).includes("/home/tester/custom.sock"),
  );
});

test("ssh forwarding can disable agent and system config bypass", () => {
  const existing = new Set(["/home/tester/.ssh"]);
  const result = plan({
    config: config({ forwardAgent: false, bypassSystemConfig: false }),
    home: "/home/tester",
    sourceEnv: { SSH_AUTH_SOCK: "/run/user/1000/gcr/ssh" },
    pathExists: (p) => existing.has(p),
    isSocket: () => true,
  });
  assert.deepEqual(result.extraReadOnly, ["/home/tester/.ssh"]);
  assert.deepEqual(result.env, {});
  assert.equal(result.agentSocket, undefined);
  assert.equal(result.maskSystemSshConfig, false);
});

test("ignores missing or non-socket agent paths and resolves symlinked ssh config target", () => {
  const result = plan({
    config: config(),
    home: "/home/tester",
    sourceEnv: { SSH_AUTH_SOCK: "/run/user/1000/ssh-agent" },
    uid: 1000,
    pathExists: (p) => p === "/run/user/1000/ssh-agent",
    isSocket: () => false,
  });
  assert.equal(result.agentSocket, undefined);
  assert.equal(result.env["SSH_AUTH_SOCK"], undefined);
  assert.equal(
    resolveSystemSshConfigMask(
      (p) => p === "/etc/ssh/ssh_config",
      () => "/nix/store/abc/etc/ssh/ssh_config",
    ),
    "/nix/store/abc/etc/ssh/ssh_config",
  );
  assert.equal(
    resolveSystemSshConfigMask(
      () => false,
      (p) => p,
    ),
    undefined,
  );
});

test("Windows ssh forwarding uses the user config with forward slashes and no /dev/null", () => {
  const win = detectPlatform({ platform: "win32", env: { USERPROFILE: "C:\\Users\\tester" } });
  const keyDir = "C:\\Users\\tester\\.ssh";
  const existing = new Set([keyDir, `${keyDir}\\config`]);
  const result = buildSshForwardingPlan({
    config: config(),
    home: "C:\\Users\\tester",
    sourceEnv: {},
    pathExists: (p) => existing.has(p),
    isSocket: () => false,
    platform: win,
  });
  assert.equal(result.keyDir, keyDir);
  assert.equal(result.maskSystemSshConfig, false);
  assert.equal(result.env["GIT_SSH_COMMAND"], "ssh -F C:/Users/tester/.ssh/config -o BatchMode=yes");
  assert.equal(result.env["SSH_AUTH_SOCK"], undefined);
});
