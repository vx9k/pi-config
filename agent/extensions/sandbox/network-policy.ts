// network-policy.ts — pure domain allowlist/denylist and IP safety policy.
import { isIP } from "node:net";

export const NETWORK_MODES = ["host", "allowlist", "isolated"] as const;
export type NetworkMode = (typeof NETWORK_MODES)[number];

/**
 * Curated default allowlist for sandboxed outbound access: GitHub, Cloudflare,
 * common package registries, Nix caches, and major source/docs hosts.
 * Exact hosts are also resolved into the sandbox /etc/hosts; wildcard entries
 * are enforced by the host-side proxy for all subdomains.
 */
export const DEFAULT_ALLOW_DOMAINS: readonly string[] = [
  "github.com",
  "*.github.com",
  "api.github.com",
  "codeload.github.com",
  "gist.github.com",
  "githubusercontent.com",
  "*.githubusercontent.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "codeload.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "packages.githubusercontent.com",
  "github.githubassets.com",
  "github.io",
  "*.github.io",
  "githubassets.com",
  "*.githubassets.com",
  "cloudflare.com",
  "*.cloudflare.com",
  "api.cloudflare.com",
  "dash.cloudflare.com",
  "*.cloudflare.com",
  "cloudflare-dns.com",
  "*.cloudflare-dns.com",
  "cloudflareinsights.com",
  "*.cloudflareinsights.com",
  "cdnjs.cloudflare.com",
  "one.one.one.one",
  "registry.npmjs.org",
  "npmjs.org",
  "*.npmjs.org",
  "yarnpkg.com",
  "*.yarnpkg.com",
  "unpkg.com",
  "*.unpkg.com",
  "jsdelivr.net",
  "*.jsdelivr.net",
  "pypi.org",
  "files.pythonhosted.org",
  "*.pythonhosted.org",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "*.crates.io",
  "cache.nixos.org",
  "*.nixos.org",
  "cachix.org",
  "*.cachix.org",
  "gitlab.com",
  "*.gitlab.com",
  "bitbucket.org",
  "*.bitbucket.org",
  "kernel.org",
  "*.kernel.org",
  "gnu.org",
  "*.gnu.org",
  "debian.org",
  "*.debian.org",
  "ubuntu.com",
  "*.ubuntu.com",
  "archlinux.org",
  "*.archlinux.org",
  "sourceforge.net",
  "*.sourceforge.net",
  "huggingface.co",
  "*.huggingface.co",
  "openrouter.ai",
  "*.openrouter.ai",
  "google.com",
  "*.google.com",
  "googleapis.com",
  "*.googleapis.com",
  "gstatic.com",
  "*.gstatic.com",
  "rust-lang.org",
  "*.rust-lang.org",
  "go.dev",
  "*.go.dev",
  "golang.org",
  "*.golang.org",
  "python.org",
  "*.python.org",
  "nodejs.org",
  "*.nodejs.org",
  "docker.com",
  "*.docker.com",
  "ghcr.io",
  "*.ghcr.io",
  "quay.io",
  "*.quay.io",
  "fastly.net",
  "*.fastly.net",
  "amazonaws.com",
  "*.amazonaws.com",
  "stackoverflow.com",
  "*.stackoverflow.com",
  "wikipedia.org",
  "*.wikipedia.org",
  "mozilla.org",
  "*.mozilla.org",
  "git-scm.com",
  "*.git-scm.com",
];

export const DEFAULT_DENY_DOMAINS: readonly string[] = [
  "localhost",
  "*.localhost",
  "*.local",
  "metadata.google.internal",
  "metadata.aws.internal",
];

const DOMAIN_PATTERN =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function normalizeDomain(input: string): string {
  let host = input.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  while (host.endsWith(".")) host = host.slice(0, -1);
  return host;
}

export function isValidDomainPattern(input: string): boolean {
  const host = normalizeDomain(input);
  if (!host || host.length > 253 || host.startsWith(".") || host.includes("..")) return false;
  if (/[\s/\\\0]/.test(host)) return false;
  return DOMAIN_PATTERN.test(host);
}

export function domainMatches(hostInput: string, patternInput: string): boolean {
  const host = normalizeDomain(hostInput);
  const pattern = normalizeDomain(patternInput);
  if (!host || !pattern) return false;
  if (pattern.startsWith("*.")) return host.endsWith(pattern.slice(1));
  return host === pattern;
}

export interface DomainPolicy {
  allowDomains: readonly string[];
  denyDomains: readonly string[];
}

export function isHostAllowed(hostInput: string, policy: DomainPolicy): boolean {
  const host = normalizeDomain(hostInput);
  if (!host) return false;
  // Domain allowlist only: raw IP literals are never matched via DNS policy.
  if (isIP(host) !== 0) return false;
  if (!isValidDomainPattern(host) || host.startsWith("*.")) return false;
  if (policy.denyDomains.some((pattern) => domainMatches(host, pattern))) return false;
  if (policy.allowDomains.length === 0) return false;
  return policy.allowDomains.some((pattern) => domainMatches(host, pattern));
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".");
  if (parts.length !== 4) return -1;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return -1;
    const v = Number(part);
    if (v > 255) return -1;
    n = ((n << 8) | v) >>> 0;
  }
  return n;
}

const BLOCKED_V4: readonly (readonly [number, number])[] = [
  [0x00000000, 8],
  [0x0a000000, 8],
  [0x64400000, 10],
  [0x7f000000, 8],
  [0xa9fe0000, 16],
  [0xac100000, 12],
  [0xc0000000, 24],
  [0xc0a80000, 16],
  [0xc6120000, 15],
  [0xe0000000, 4],
  [0xf0000000, 4],
];

function ipv4Blocked(ip: string): boolean {
  const value = ipv4ToInt(ip);
  if (value < 0) return true;
  return BLOCKED_V4.some(([network, prefix]) => {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return ((value & mask) >>> 0) === ((network & mask) >>> 0);
  });
}

function ipv6Blocked(ip: string): boolean {
  const lower = ip.toLowerCase().split("%")[0] ?? "";
  if (lower === "::" || lower === "::1") return true;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower)?.[1];
  if (mapped !== undefined) return ipv4Blocked(mapped);
  if (lower.startsWith("::")) return true; // IPv4-compatible/unspecified forms
  if (lower.startsWith("64:ff9b:")) {
    const nat64Dotted = /^64:ff9b::(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower)?.[1];
    if (nat64Dotted !== undefined) return ipv4Blocked(nat64Dotted);
    const tail = (lower.startsWith("64:ff9b::") ? lower.slice(9) : lower.slice(8))
      .split(":")
      .filter(Boolean);
    const [hiText, loText] = tail.slice(-2);
    if (hiText !== undefined && loText !== undefined) {
      const hi = parseInt(hiText, 16);
      const lo = parseInt(loText, 16);
      if (Number.isInteger(hi) && Number.isInteger(lo) && hi >= 0 && hi <= 0xffff && lo >= 0 && lo <= 0xffff) {
        const v4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        return ipv4Blocked(v4);
      }
    }
    return true;
  }
  const firstGroup = parseInt(lower.split(":")[0] || "0", 16);
  if (Number.isNaN(firstGroup)) return true;
  if ((firstGroup & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((firstGroup & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((firstGroup & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/** True for private, loopback, link-local, multicast, reserved and invalid IPs. */
export function isBlockedAddress(ip: string): boolean {
  const clean = ip.trim();
  const family = isIP(clean);
  if (family === 4) return ipv4Blocked(clean);
  if (family === 6) return ipv6Blocked(clean);
  return true;
}
