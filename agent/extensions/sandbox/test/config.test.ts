import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SANDBOX_CONFIG, parseSandboxConfig } from "../config.ts";

test("sandbox config defaults and partial merge", () => {
  assert.deepEqual(parseSandboxConfig(undefined), DEFAULT_SANDBOX_CONFIG);
  const cfg = parseSandboxConfig({
    enabled: false,
    bash: { enabled: false, network: true, extraReadOnly: ["/tmp/ro", 42], extraWritable: ["/tmp/rw"] },
    files: { extraReadable: ["/tmp/r"], denyPaths: ["~/.ssh"] },
  });
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.bash.enabled, false);
  assert.equal(cfg.bash.network, true);
  assert.deepEqual(cfg.bash.extraReadOnly, ["/tmp/ro"]);
  assert.deepEqual(cfg.bash.extraWritable, ["/tmp/rw"]);
  assert.deepEqual(cfg.files.extraReadable, ["/tmp/r"]);
  assert.deepEqual(cfg.files.denyPaths, ["~/.ssh"]);
  assert.equal(cfg.files.extraWritable.length, 0);
});

test("sandbox config ssh forwarding settings", () => {
  assert.equal(DEFAULT_SANDBOX_CONFIG.ssh.enabled, false);
  assert.equal(DEFAULT_SANDBOX_CONFIG.ssh.keyDir, "~/.ssh");
  assert.equal(DEFAULT_SANDBOX_CONFIG.ssh.forwardAgent, true);
  assert.equal(DEFAULT_SANDBOX_CONFIG.ssh.bypassSystemConfig, true);
  const cfg = parseSandboxConfig({
    ssh: {
      enabled: true,
      keyDir: " ~/.ssh ",
      forwardAgent: false,
      agentSocket: " /run/user/1000/gcr/ssh ",
      bypassSystemConfig: false,
    },
  });
  assert.deepEqual(cfg.ssh, {
    enabled: true,
    keyDir: "~/.ssh",
    forwardAgent: false,
    agentSocket: "/run/user/1000/gcr/ssh",
    bypassSystemConfig: false,
  });
  const bad = parseSandboxConfig({ ssh: { enabled: "yes", keyDir: "" } });
  assert.deepEqual(bad.ssh, DEFAULT_SANDBOX_CONFIG.ssh);
});

test("sandbox config network policy settings", () => {
  assert.equal(DEFAULT_SANDBOX_CONFIG.network.mode, "host");
  assert.ok(DEFAULT_SANDBOX_CONFIG.network.allowDomains.includes("github.com"));
  const cfg = parseSandboxConfig({
    network: {
      mode: "allowlist",
      allowDomains: ["GitHub.com", "*.example.com", "bad domain", ""],
      denyDomains: ["localhost", "*.internal"],
      proxyPort: 19090,
    },
  });
  assert.equal(cfg.network.mode, "allowlist");
  assert.deepEqual(cfg.network.allowDomains, ["github.com", "*.example.com"]);
  assert.deepEqual(cfg.network.denyDomains, ["localhost", "*.internal"]);
  assert.equal(cfg.network.proxyPort, 19090);
  const bad = parseSandboxConfig({ network: { mode: "bogus", proxyPort: 80, allowDomains: "x" } });
  assert.equal(bad.network.mode, "host");
  assert.equal(bad.network.proxyPort, 18080);
  assert.deepEqual(bad.network.allowDomains, DEFAULT_SANDBOX_CONFIG.network.allowDomains);
});

test("sandbox config bwrapPath and shellPath validation", () => {
  assert.equal(parseSandboxConfig({ bwrapPath: " /usr/bin/bwrap " }).bwrapPath, "/usr/bin/bwrap");
  assert.equal(parseSandboxConfig({ bwrapPath: "" }).bwrapPath, undefined);
  assert.equal(parseSandboxConfig({ shellPath: "/bin/zsh" }).shellPath, "/bin/zsh");
  assert.equal(parseSandboxConfig({ shellPath: "  " }).shellPath, undefined);
});

test("permissions default to deny-by-default with prompts enabled", () => {
  const d = DEFAULT_SANDBOX_CONFIG.permissions;
  assert.equal(d.enabled, true);
  assert.equal(d.trustPrompt, "ask");
  assert.equal(d.persist, true);
  assert.equal(d.maxGrants, 200);
  assert.deepEqual(DEFAULT_SANDBOX_CONFIG.files.extraReadable, []);
  assert.deepEqual(DEFAULT_SANDBOX_CONFIG.files.extraWritable, []);

  const cfg = parseSandboxConfig({
    permissions: { enabled: false, trustPrompt: "never", persist: false, promptTimeoutMs: 5000, maxGrants: 7 },
  });
  assert.deepEqual(cfg.permissions, {
    enabled: false,
    trustPrompt: "never",
    persist: false,
    promptTimeoutMs: 5000,
    maxGrants: 7,
  });
  const bad = parseSandboxConfig({ permissions: { trustPrompt: "sometimes", promptTimeoutMs: -5, maxGrants: 0 } });
  assert.equal(bad.permissions.trustPrompt, "ask");
  assert.equal(bad.permissions.promptTimeoutMs, 120_000);
  assert.equal(bad.permissions.maxGrants, 1);
});

test("windows backend settings", () => {
  assert.deepEqual(DEFAULT_SANDBOX_CONFIG.windows, { backend: "policy" });
  const cfg = parseSandboxConfig({ windows: { backend: "wsl", distro: " Ubuntu ", mountRoot: "/mnt/" } });
  assert.deepEqual(cfg.windows, { backend: "wsl", distro: "Ubuntu", mountRoot: "/mnt" });
  const bad = parseSandboxConfig({ windows: { backend: "docker", mountRoot: "relative" } });
  assert.deepEqual(bad.windows, { backend: "policy" });
});

test("sandbox config process supervision settings", () => {
  assert.equal(DEFAULT_SANDBOX_CONFIG.process.backend, "auto");
  const cfg = parseSandboxConfig({
    process: { backend: "direct", memoryMaxMb: 1024, cpuQuotaPercent: 200, tasksMax: 256, graceMs: 500 },
  });
  assert.deepEqual(cfg.process, {
    backend: "direct",
    memoryMaxMb: 1024,
    cpuQuotaPercent: 200,
    tasksMax: 256,
    graceMs: 500,
  });
  const bad = parseSandboxConfig({ process: { backend: "nope", memoryMaxMb: "big" } });
  assert.equal(bad.process.backend, "auto");
  assert.equal(bad.process.memoryMaxMb, 0);
  assert.equal(bad.process.graceMs, 1000);
});

test("toolchain passthrough config", () => {
  const defaults = DEFAULT_SANDBOX_CONFIG.toolchains;
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.home, "session");
  assert.equal(defaults.stateDir, undefined);
  assert.deepEqual(defaults.extraReadOnly, []);

  const cfg = parseSandboxConfig({
    toolchains: {
      enabled: false,
      home: "persistent",
      stateDir: " /srv/pi-sandbox ",
      extraReadOnly: ["~/.rustup", 42, ""],
    },
  });
  assert.deepEqual(cfg.toolchains, {
    enabled: false,
    home: "persistent",
    stateDir: "/srv/pi-sandbox",
    extraReadOnly: ["~/.rustup"],
    extraEnv: {},
  });

  const blank = parseSandboxConfig({ toolchains: { stateDir: "   ", home: "forever" } });
  assert.deepEqual(blank.toolchains, defaults);

  const env = parseSandboxConfig({
    toolchains: { extraEnv: { PYTHONPATH: "/opt/py", "bad key": "x", EMPTY: "", NUMBER: 3 } },
  });
  assert.deepEqual(env.toolchains.extraEnv, { PYTHONPATH: "/opt/py" });
});
