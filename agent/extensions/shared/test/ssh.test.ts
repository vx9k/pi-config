import assert from "node:assert/strict";
import { test } from "node:test";
import type { SshSandboxConfig } from "../../sandbox/config.ts";
import { buildSshForwardingPlan, resolveSystemSshConfigMask, sshAgentCandidates } from "../ssh.ts";

function config(overrides: Partial<SshSandboxConfig> = {}): SshSandboxConfig {
  return {
    enabled: true,
    keyDir: "~/.ssh",
    forwardAgent: true,
    bypassSystemConfig: true,
    ...overrides,
  };
}

test("ssh forwarding disabled produces no mounts/env/mask", () => {
  const plan = buildSshForwardingPlan({
    config: config({ enabled: false }),
    home: "/home/vx",
    sourceEnv: { SSH_AUTH_SOCK: "/run/user/1000/gcr/ssh" },
    uid: 1000,
    pathExists: () => true,
    isSocket: () => true,
  });
  assert.deepEqual(plan, { extraReadOnly: [], env: {}, maskSystemSshConfig: false });
});

test("ssh forwarding mounts key dir and forwards agent from env", () => {
  const existing = new Set(["/home/vx/.ssh", "/home/vx/.ssh/id_ed25519", "/run/user/1000/gcr/ssh"]);
  const sockets = new Set(["/run/user/1000/gcr/ssh"]);
  const plan = buildSshForwardingPlan({
    config: config(),
    home: "/home/vx",
    sourceEnv: { SSH_AUTH_SOCK: "/run/user/1000/gcr/ssh" },
    uid: 1000,
    pathExists: (p) => existing.has(p),
    isSocket: (p) => sockets.has(p),
  });
  assert.deepEqual(plan.extraReadOnly, ["/home/vx/.ssh", "/run/user/1000/gcr/ssh"]);
  assert.equal(plan.keyDir, "/home/vx/.ssh");
  assert.equal(plan.agentSocket, "/run/user/1000/gcr/ssh");
  assert.equal(plan.env["SSH_AUTH_SOCK"], "/run/user/1000/gcr/ssh");
  assert.equal(plan.env["GIT_SSH_COMMAND"], "ssh -F /dev/null -o BatchMode=yes");
  assert.equal(plan.env["GIT_TERMINAL_PROMPT"], "0");
  assert.equal(plan.maskSystemSshConfig, true);
});

test("ssh forwarding uses user ssh config and falls back to runtime agent candidates", () => {
  const existing = new Set([
    "/home/vx/.ssh",
    "/home/vx/.ssh/config",
    "/run/user/1000/gcr/ssh",
  ]);
  const sockets = new Set(["/run/user/1000/gcr/ssh"]);
  const plan = buildSshForwardingPlan({
    config: config(),
    home: "/home/vx",
    sourceEnv: { XDG_RUNTIME_DIR: "/run/user/1000" },
    uid: 1000,
    pathExists: (p) => existing.has(p),
    isSocket: (p) => sockets.has(p),
  });
  assert.equal(plan.agentSocket, "/run/user/1000/gcr/ssh");
  assert.match(plan.env["GIT_SSH_COMMAND"] ?? "", /^ssh -F \/home\/vx\/\.ssh\/config -o BatchMode=yes$/);
  assert.ok(sshAgentCandidates({
    config: config({ agentSocket: "$HOME/custom.sock" }),
    home: "/home/vx",
    sourceEnv: { HOME: "/home/vx", SSH_AUTH_SOCK: "/tmp/ignored" },
    uid: 1000,
  }).includes("/home/vx/custom.sock"));
});

test("ssh forwarding can disable agent and system config bypass", () => {
  const existing = new Set(["/home/vx/.ssh"]);
  const plan = buildSshForwardingPlan({
    config: config({ forwardAgent: false, bypassSystemConfig: false }),
    home: "/home/vx",
    sourceEnv: { SSH_AUTH_SOCK: "/run/user/1000/gcr/ssh" },
    pathExists: (p) => existing.has(p),
    isSocket: () => true,
  });
  assert.deepEqual(plan.extraReadOnly, ["/home/vx/.ssh"]);
  assert.deepEqual(plan.env, {});
  assert.equal(plan.agentSocket, undefined);
  assert.equal(plan.maskSystemSshConfig, false);
});

test("ignores missing or non-socket agent paths and resolves symlinked ssh config target", () => {
  const plan = buildSshForwardingPlan({
    config: config(),
    home: "/home/vx",
    sourceEnv: { SSH_AUTH_SOCK: "/run/user/1000/ssh-agent" },
    uid: 1000,
    pathExists: (p) => p === "/run/user/1000/ssh-agent",
    isSocket: () => false,
  });
  assert.equal(plan.agentSocket, undefined);
  assert.equal(plan.env["SSH_AUTH_SOCK"], undefined);
  assert.equal(
    resolveSystemSshConfigMask(
      (p) => p === "/etc/ssh/ssh_config",
      () => "/nix/store/abc/etc/ssh/ssh_config",
    ),
    "/nix/store/abc/etc/ssh/ssh_config",
  );
  assert.equal(resolveSystemSshConfigMask(() => false, (p) => p), undefined);
});
