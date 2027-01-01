import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { NetworkConfig } from "../../sandbox/config.ts";
import {
  buildAllowlistHosts,
  ensureNetworkProxy,
  evaluateProxyTarget,
  shutdownNetworkProxy,
  type LookupFn,
  type ResolvedAddress,
} from "../net.ts";

function config(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    mode: "allowlist",
    allowDomains: ["github.com", "*.github.com", "cloudflare.com", "*.cloudflare.com"],
    denyDomains: ["localhost", "*.internal"],
    proxyPort: 18080,
    ...overrides,
  };
}

const fakeAddresses: Partial<Record<string, ResolvedAddress[]>> = {
  "github.com": [{ address: "140.82.112.3", family: 4 }],
  "api.github.com": [
    { address: "2606:4700::1", family: 6 },
    { address: "140.82.112.5", family: 4 },
  ],
  "cloudflare.com": [{ address: "104.16.132.229", family: 4 }],
  "internal.github.com": [{ address: "10.0.0.5", family: 4 }],
};

const fakeLookup: LookupFn = (host) => {
  const addresses = fakeAddresses[host];
  return addresses ? Promise.resolve(addresses) : Promise.reject(new Error("ENOTFOUND"));
};

test("proxy target validation enforces allowlist, deny list, ports and private IP blocks", async () => {
  const allowed = await evaluateProxyTarget("github.com", 443, config(), fakeLookup);
  assert.equal(allowed.host, "github.com");
  assert.equal(allowed.addresses[0]?.address, "140.82.112.3");

  const api = await evaluateProxyTarget("api.github.com", 22, config(), fakeLookup);
  assert.equal(api.addresses[0]?.family, 4); // IPv4 preferred for connectivity

  await assert.rejects(() => evaluateProxyTarget("example.com", 443, config(), fakeLookup), /domain not allowed/);
  await assert.rejects(() => evaluateProxyTarget("localhost", 443, config(), fakeLookup), /domain not allowed/);
  await assert.rejects(() => evaluateProxyTarget("github.com", 8080, config(), fakeLookup), /port not allowed/);
  await assert.rejects(() => evaluateProxyTarget("140.82.112.3", 443, config(), fakeLookup), /IP literal/);
  await assert.rejects(() => evaluateProxyTarget("internal.github.com", 443, config(), fakeLookup), /blocked address/);
  await assert.rejects(
    () => evaluateProxyTarget("missing.example", 443, config({ allowDomains: ["*.example"] }), fakeLookup),
    /DNS resolution failed/,
  );
  await assert.rejects(
    () =>
      evaluateProxyTarget("metadata.internal", 443, config({ allowDomains: ["*.internal"] }), () =>
        Promise.resolve([{ address: "1.1.1.1", family: 4 }]),
      ),
    /domain not allowed/,
  );
});

test("allowlist hosts generation resolves exact domains only and skips blocked/denied", async () => {
  const hosts = await buildAllowlistHosts(
    config({
      allowDomains: ["github.com", "*.github.com", "cloudflare.com", "bad.internal"],
      denyDomains: ["*.internal"],
    }),
    fakeLookup,
  );
  assert.match(hosts, /^140\.82\.112\.3 github\.com$/m);
  assert.match(hosts, /^104\.16\.132\.229 cloudflare\.com$/m);
  assert.match(hosts, /^127\.0\.0\.1 localhost$/m);
  assert.doesNotMatch(hosts, /api\.github\.com/);
  assert.doesNotMatch(hosts, /bad\.internal/);
  assert.doesNotMatch(hosts, /10\.0\.0\./);
});

const bridgeSource = fileURLToPath(new URL("../../sandbox/net-bridge.mjs", import.meta.url));

function canConnect(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      resolve(false);
    });
  });
}

test("a proxy whose listen failed is never reused; the next call retries", async (t) => {
  if (process.platform === "win32") {
    t.skip("the allowlist proxy uses a unix socket and is Linux-only");
    return;
  }
  const savedTmp = process.env["TMPDIR"];
  const restoreTmp = () => {
    if (savedTmp === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = savedTmp;
  };
  // A socket path longer than sun_path (108 bytes) makes listen() fail.
  const longTmp = join(tmpdir(), `pi-net-test-${"x".repeat(120)}`);
  mkdirSync(longTmp, { recursive: true });
  try {
    process.env["TMPDIR"] = longTmp;
    await assert.rejects(ensureNetworkProxy(config(), bridgeSource));
    restoreTmp();
    const state = await ensureNetworkProxy(config(), bridgeSource);
    assert.equal(state.dir.startsWith(longTmp), false, "must not reuse the failed state");
    assert.equal(await canConnect(state.socketPath), true);
  } finally {
    restoreTmp();
    await shutdownNetworkProxy();
    rmSync(longTmp, { recursive: true, force: true });
  }
});

test("shutdownNetworkProxy during startup does not leak the proxy", async (t) => {
  if (process.platform === "win32") {
    t.skip("the allowlist proxy uses a unix socket and is Linux-only");
    return;
  }
  const starting = ensureNetworkProxy(config(), bridgeSource);
  await shutdownNetworkProxy();
  const state = await starting;
  assert.equal(existsSync(state.dir), false, "proxy dir should be removed");
  assert.equal(state.server.listening, false, "proxy server should be closed");
});

test("the allowlist proxy lives in a process-wide slot shared by extension copies", async (t) => {
  if (process.platform === "win32") {
    t.skip("the allowlist proxy uses a unix socket and is Linux-only");
    return;
  }
  // pi loads each extension with `moduleCache: false`, while the socket dir is
  // keyed by uid+pid. Module-local state let one copy delete the directory the
  // other copy was still serving from.
  try {
    const state = await ensureNetworkProxy(config(), bridgeSource);
    const slot: unknown = Reflect.get(globalThis, Symbol.for("pi.sandbox.net-proxy"));
    assert.ok(typeof slot === "object" && slot !== null, "slot should exist");
    assert.equal(Reflect.get(slot, "state"), state);
    await shutdownNetworkProxy();
    assert.equal(Reflect.get(slot, "state"), undefined, "shutdown must clear the shared slot");
  } finally {
    await shutdownNetworkProxy();
  }
});

test("a proxy state whose socket dir vanished is rebuilt, not reused", async (t) => {
  if (process.platform === "win32") {
    t.skip("the allowlist proxy uses a unix socket and is Linux-only");
    return;
  }
  try {
    const first = await ensureNetworkProxy(config(), bridgeSource);
    // What another extension copy's shutdownNetworkProxy did before this fix.
    rmSync(first.dir, { recursive: true, force: true });
    assert.equal(existsSync(first.dir), false);

    const second = await ensureNetworkProxy(config(), bridgeSource);
    assert.notEqual(second, first, "must not reuse the state with a missing dir");
    assert.equal(existsSync(second.dir), true, "must recreate the socket directory");
    assert.equal(await canConnect(second.socketPath), true);
  } finally {
    await shutdownNetworkProxy();
  }
});
