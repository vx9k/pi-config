import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_ALLOW_DOMAINS,
  DEFAULT_DENY_DOMAINS,
  domainMatches,
  isBlockedAddress,
  isHostAllowed,
  isValidDomainPattern,
  normalizeDomain,
} from "../network-policy.ts";

const policy = {
  allowDomains: ["github.com", "*.github.com", "*.cloudflare.com", "registry.npmjs.org", "localhost"],
  denyDomains: ["localhost", "*.internal"],
};

test("domain matching supports exact and subdomain wildcards", () => {
  assert.equal(normalizeDomain(" GitHub.COM. "), "github.com");
  assert.equal(domainMatches("github.com", "github.com"), true);
  assert.equal(domainMatches("api.github.com", "*.github.com"), true);
  assert.equal(domainMatches("github.com", "*.github.com"), false);
  assert.equal(domainMatches("evilgithub.com", "*.github.com"), false);
  assert.equal(domainMatches("api.github.com.evil.test", "*.github.com"), false);
  assert.equal(isValidDomainPattern("*.github.com"), true);
  assert.equal(isValidDomainPattern("github.com"), true);
  assert.equal(isValidDomainPattern("bad domain"), false);
  assert.equal(isValidDomainPattern("https://github.com"), false);
  assert.equal(isValidDomainPattern(""), false);
});

test("host policy allows listed domains, denies denylist and IP literals", () => {
  assert.equal(isHostAllowed("github.com", policy), true);
  assert.equal(
    isHostAllowed("raw.githubusercontent.com", { allowDomains: ["*.githubusercontent.com"], denyDomains: [] }),
    true,
  );
  assert.equal(isHostAllowed("api.cloudflare.com", policy), true);
  assert.equal(isHostAllowed("example.com", policy), false);
  assert.equal(isHostAllowed("localhost", policy), false);
  assert.equal(isHostAllowed("metadata.internal", policy), false);
  assert.equal(isHostAllowed("140.82.112.3", policy), false);
  assert.equal(isHostAllowed("::1", policy), false);
  assert.equal(isHostAllowed("github.com", { allowDomains: [], denyDomains: [] }), false);
});

test("private/loopback/link-local/reserved IPs are blocked", () => {
  for (const ip of [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "::1",
    "::",
    "fe80::1",
    "fc00::1",
    "ff02::1",
    "64:ff9b::7f00:1",
    "::ffff:127.0.0.1",
    "not-an-ip",
  ]) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  for (const ip of ["140.82.112.3", "1.1.1.1", "2606:4700:4700::1111"]) {
    assert.equal(isBlockedAddress(ip), false, ip);
  }
});

test("built-in allow/deny defaults cover GitHub, Cloudflare and registries", () => {
  assert.ok(DEFAULT_ALLOW_DOMAINS.includes("github.com"));
  assert.ok(DEFAULT_ALLOW_DOMAINS.includes("*.github.com"));
  assert.ok(DEFAULT_ALLOW_DOMAINS.includes("cloudflare.com"));
  assert.ok(DEFAULT_ALLOW_DOMAINS.includes("registry.npmjs.org"));
  assert.ok(DEFAULT_DENY_DOMAINS.includes("localhost"));
});
