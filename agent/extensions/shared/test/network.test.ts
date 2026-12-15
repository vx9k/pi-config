import assert from "node:assert/strict";
import { test } from "node:test";
import type { NetworkConfig } from "../../sandbox/config.ts";
import {
  buildAllowlistHosts,
  evaluateProxyTarget,
  type LookupFn,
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

const fakeLookup: LookupFn = async (host) => {
  if (host === "github.com") return [{ address: "140.82.112.3", family: 4 }];
  if (host === "api.github.com") {
    return [
      { address: "2606:4700::1", family: 6 },
      { address: "140.82.112.5", family: 4 },
    ];
  }
  if (host === "cloudflare.com") return [{ address: "104.16.132.229", family: 4 }];
  if (host === "internal.github.com") return [{ address: "10.0.0.5", family: 4 }];
  throw new Error("ENOTFOUND");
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
  await assert.rejects(() => evaluateProxyTarget("missing.example", 443, config({ allowDomains: ["*.example"] }), fakeLookup), /DNS resolution failed/);
  await assert.rejects(
    () => evaluateProxyTarget("metadata.internal", 443, config({ allowDomains: ["*.internal"] }), async () => [{ address: "1.1.1.1", family: 4 }]),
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
