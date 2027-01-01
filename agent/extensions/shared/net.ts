// net.ts — host-side allowlist egress proxy + isolated-sandbox bridge plan.
//
// In allowlist mode the inner sandbox keeps its isolated network namespace
// (no external interface) and talks only to a loopback TCP bridge. The bridge
// forwards over a bind-mounted Unix socket to this host-side HTTP/CONNECT proxy,
// which enforces the domain allowlist/denylist, blocks private/link-local IPs,
// and resolves/pins DNS on the host. Allowlisted exact hosts are also written
// into the sandbox /etc/hosts (and resolv.conf/nsswitch.conf are pinned to
// fail fast for unlisted names) so libc/Go resolution works for those hosts.
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import type { Duplex } from "node:stream";
import { promises as dnsPromises } from "node:dns";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NetworkConfig } from "../sandbox/config.ts";
import { domainMatches, isBlockedAddress, isHostAllowed, normalizeDomain } from "../sandbox/network-policy.ts";

const ALLOWED_PORTS = new Set([22, 80, 443]);
const HOSTS_CACHE_TTL_MS = 60_000;

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type LookupFn = (hostname: string) => Promise<ResolvedAddress[]>;

export interface ProxyTarget {
  host: string;
  port: number;
  addresses: ResolvedAddress[];
}

export async function defaultLookup(hostname: string): Promise<ResolvedAddress[]> {
  const results = await dnsPromises.lookup(hostname, { all: true, order: "verbatim" });
  return results.map((entry) => ({ address: entry.address, family: entry.family as 4 | 6 }));
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timeout after ${ms}ms`));
    }, ms);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

export async function evaluateProxyTarget(
  hostInput: string,
  port: number,
  config: Pick<NetworkConfig, "allowDomains" | "denyDomains">,
  lookup: LookupFn = defaultLookup,
): Promise<ProxyTarget> {
  const host = normalizeDomain(hostInput);
  if (!host) throw new Error("empty host");
  if (net.isIP(host) !== 0) throw new Error(`IP literal targets are not allowed: ${host}`);
  if (!Number.isInteger(port) || !ALLOWED_PORTS.has(port)) {
    throw new Error(`port not allowed: ${port} (allowed: 22, 80, 443)`);
  }
  if (!isHostAllowed(host, config)) throw new Error(`domain not allowed: ${host}`);
  let addresses: ResolvedAddress[];
  try {
    addresses = await lookup(host);
  } catch (err) {
    throw new Error(`DNS resolution failed for ${host}: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  if (addresses.length === 0) throw new Error(`DNS returned no addresses for ${host}`);
  for (const entry of addresses) {
    if (isBlockedAddress(entry.address)) {
      throw new Error(`host ${host} resolves to blocked address ${entry.address}`);
    }
  }
  const sorted = [...addresses].sort((a, b) => (a.family === 4 ? 0 : 1) - (b.family === 4 ? 0 : 1));
  return { host, port, addresses: sorted };
}

/** Generate /etc/hosts entries for exact allowlisted domains (no wildcards). */
export async function buildAllowlistHosts(
  config: Pick<NetworkConfig, "allowDomains" | "denyDomains">,
  lookup: LookupFn = defaultLookup,
): Promise<string> {
  const exact = [
    ...new Set(config.allowDomains.map(normalizeDomain).filter((pattern) => pattern && !pattern.startsWith("*."))),
  ].filter((host) => !config.denyDomains.some((pattern) => domainMatches(host, pattern)) && !net.isIP(host));
  const resolved = await Promise.all(
    exact.map(async (host) => {
      try {
        const addresses = await withTimeout(lookup(host), 1500);
        return { host, addresses };
      } catch {
        return { host, addresses: [] as ResolvedAddress[] };
      }
    }),
  );
  const lines = ["127.0.0.1 localhost", "::1 localhost"];
  const seen = new Set(lines);
  for (const { host, addresses } of resolved) {
    const safe = addresses.filter((entry) => !isBlockedAddress(entry.address));
    const v4 = safe.find((entry) => entry.family === 4);
    const v6 = safe.find((entry) => entry.family === 6);
    for (const entry of [v4, v6]) {
      if (!entry) continue;
      const line = `${entry.address} ${host}`;
      if (!seen.has(line)) {
        seen.add(line);
        lines.push(line);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

interface ProxyState {
  dir: string;
  socketPath: string;
  hostsPath: string;
  resolvPath: string;
  nsswitchPath: string;
  bridgePath: string;
  server: http.Server;
  sockets: Set<net.Socket>;
  policy: NetworkConfig;
  fileCounter: number;
}

/**
 * Process-wide proxy state.
 *
 * pi loads every extension with `moduleCache: false`, so each extension gets its
 * own copy of this module while the socket directory is keyed by uid+pid and is
 * therefore shared. With module-local state one copy could delete the directory
 * another copy was still serving from (its `shutdownNetworkProxy` on reload or
 * session shutdown), after which that copy kept returning a state whose socket
 * files were gone and every launch failed with ENOENT. Keep one slot in
 * `Symbol.for("pi.sandbox.net-proxy")`.
 */
interface ProxySlot {
  state: ProxyState | undefined;
  starting: Promise<ProxyState> | undefined;
  hostsKey: string;
  hostsContent: string;
  hostsUpdatedAt: number;
  exitCleanupInstalled: boolean;
}

const PROXY_KEY = Symbol.for("pi.sandbox.net-proxy");

function isProxySlot(value: unknown): value is ProxySlot {
  return (
    typeof value === "object" &&
    value !== null &&
    "state" in value &&
    "starting" in value &&
    "hostsKey" in value &&
    "hostsContent" in value &&
    "hostsUpdatedAt" in value &&
    "exitCleanupInstalled" in value
  );
}

function proxySlot(): ProxySlot {
  const existing: unknown = Reflect.get(globalThis, PROXY_KEY);
  if (isProxySlot(existing)) return existing;
  const created: ProxySlot = {
    state: undefined,
    starting: undefined,
    hostsKey: "",
    hostsContent: "",
    hostsUpdatedAt: 0,
    exitCleanupInstalled: false,
  };
  Reflect.set(globalThis, PROXY_KEY, created);
  return created;
}

/** Close a proxy and drop its socket directory (best effort, synchronous). */
function destroyProxyState(state: ProxyState): void {
  for (const socket of state.sockets) {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  }
  try {
    state.server.close();
  } catch {
    // ignore
  }
  try {
    rmSync(state.dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

function installExitCleanup(): void {
  const slot = proxySlot();
  if (slot.exitCleanupInstalled) return;
  slot.exitCleanupInstalled = true;
  process.once("exit", () => {
    const proxyState = slot.state;
    if (!proxyState) return;
    try {
      proxyState.server.close();
    } catch {
      // ignore
    }
    for (const socket of proxyState.sockets) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    try {
      rmSync(proxyState.dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
}

function clonePolicy(config: NetworkConfig): NetworkConfig {
  return {
    mode: config.mode,
    allowDomains: [...config.allowDomains],
    denyDomains: [...config.denyDomains],
    proxyPort: config.proxyPort,
  };
}

function effectivePort(url: URL): number {
  if (url.port !== "") return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

const HOP_HEADERS = new Set([
  "proxy-authorization",
  "proxy-connection",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function stripHopHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || HOP_HEADERS.has(key.toLowerCase())) continue;
    out[key] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

function proxyError(res: http.ServerResponse, err: unknown): void {
  if (res.headersSent) return;
  const message = err instanceof Error ? err.message : String(err);
  res.writeHead(502, { "Content-Type": "text/plain", "Proxy-Connection": "close" });
  res.end(`Bad Gateway: ${message}\n`);
}

function pinnedLookup(addresses: ResolvedAddress[]) {
  return (
    _hostname: string,
    options: unknown,
    callback: (err: NodeJS.ErrnoException | null, address: string | ResolvedAddress[], family?: number) => void,
  ): void => {
    const first = addresses[0];
    if (!first) {
      callback(Object.assign(new Error("no addresses"), { code: "ENOTFOUND" }), "", 0);
      return;
    }
    if (typeof options === "object" && options !== null && (options as { all?: unknown }).all === true) {
      callback(null, addresses);
      return;
    }
    callback(null, first.address, first.family);
  };
}

function parseAuthority(authority: string): { host: string; port: number } {
  const value = authority.trim();
  let host: string;
  let portText = "";
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end < 0) throw new Error(`invalid authority: ${authority}`);
    host = value.slice(1, end);
    const rest = value.slice(end + 1);
    if (rest.startsWith(":")) portText = rest.slice(1);
  } else {
    const idx = value.lastIndexOf(":");
    if (idx <= 0) throw new Error(`invalid authority: ${authority}`);
    host = value.slice(0, idx);
    portText = value.slice(idx + 1);
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`invalid port in authority: ${authority}`);
  }
  return { host, port };
}

async function handleHttpRequest(
  state: ProxyState,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const rawUrl = req.url ?? "";
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    proxyError(res, new Error("proxy expects absolute-form request URL"));
    return;
  }
  try {
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`scheme not allowed: ${url.protocol}`);
    }
    if (url.username !== "" || url.password !== "") throw new Error("credential URLs are not allowed");
    const port = effectivePort(url);
    const target = await evaluateProxyTarget(url.hostname, port, state.policy);
    const first = target.addresses[0];
    if (!first) throw new Error("no target address");
    const headers = stripHopHeaders(req.headers);
    headers["host"] = url.host;
    const secure = url.protocol === "https:";
    const upstreamModule = secure ? https : http;
    const upstream = upstreamModule.request(
      {
        protocol: url.protocol,
        hostname: first.address,
        port,
        path: url.pathname + url.search,
        method: req.method ?? "GET",
        headers,
        ...(secure ? { servername: url.hostname } : {}),
        lookup: pinnedLookup(target.addresses),
      },
      (upstreamRes) => {
        const outHeaders = stripHopHeaders(upstreamRes.headers);
        res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
        upstreamRes.pipe(res);
      },
    );
    upstream.on("error", (err) => {
      proxyError(res, err);
    });
    req.on("error", () => upstream.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  } catch (err) {
    proxyError(res, err);
  }
}

async function handleConnect(
  state: ProxyState,
  req: http.IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
): Promise<void> {
  try {
    const { host, port } = parseAuthority(req.url ?? "");
    const target = await evaluateProxyTarget(host, port, state.policy);
    const first = target.addresses[0];
    if (!first) throw new Error("no target address");
    const upstream = net.connect({ host: first.address, port, family: first.family });
    upstream.on("connect", () => {
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => {
      if (!clientSocket.destroyed) {
        clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n", () => clientSocket.destroy());
      }
    });
    clientSocket.on("error", () => upstream.destroy());
    clientSocket.on("close", () => upstream.destroy());
  } catch {
    if (!clientSocket.destroyed) {
      clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n", () => clientSocket.destroy());
    }
  }
}

function createProxyState(dir: string, socketPath: string, bridgeSource: string, policy: NetworkConfig): ProxyState {
  const sockets = new Set<net.Socket>();
  // The handlers close over `state` (declared below); the server only
  // receives connections after ensureNetworkProxy() listens on it, by which
  // time `state` is initialised.
  const server = http.createServer((req, res) => {
    void handleHttpRequest(state, req, res);
  });
  server.on("connect", (req, clientSocket, head) => {
    void handleConnect(state, req, clientSocket, head);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("clientError", (_err, socket) => {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  });
  const state: ProxyState = {
    dir,
    socketPath,
    hostsPath: join(dir, "hosts"),
    resolvPath: join(dir, "resolv.conf"),
    nsswitchPath: join(dir, "nsswitch.conf"),
    bridgePath: join(dir, "net-bridge.mjs"),
    server,
    sockets,
    policy: clonePolicy(policy),
    fileCounter: 0,
  };
  copyFileSync(bridgeSource, state.bridgePath);
  chmodSync(state.bridgePath, 0o644);
  return state;
}

export async function ensureNetworkProxy(config: NetworkConfig, bridgeSourcePath: string): Promise<ProxyState> {
  // The bridge reaches the host proxy over a bind-mounted unix socket, which
  // only exists on POSIX. Callers gate on Linux; fail clearly elsewhere.
  if (process.platform === "win32") {
    throw new Error("The allowlist network proxy requires a unix socket and is unavailable on Windows.");
  }
  const slot = proxySlot();
  const current = slot.state;
  if (current !== undefined && existsSync(current.dir)) {
    current.policy = clonePolicy(config);
    if (!existsSync(current.bridgePath)) {
      copyFileSync(bridgeSourcePath, current.bridgePath);
      chmodSync(current.bridgePath, 0o644);
    }
    return current;
  }
  if (current !== undefined) {
    // The socket directory vanished (another extension copy shut the proxy down,
    // or /tmp was cleaned). Never reuse a state whose files are gone.
    slot.state = undefined;
    destroyProxyState(current);
  }
  const starting = (slot.starting ??= (async () => {
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const dir = join(tmpdir(), `pi-net-${uid}-${process.pid}`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const socketPath = join(dir, "proxy.sock");
    const created = createProxyState(dir, socketPath, bridgeSourcePath, config);
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          reject(err);
        };
        created.server.once("error", onError);
        created.server.listen(socketPath, () => {
          created.server.off("error", onError);
          resolve();
        });
      });
    } catch (err) {
      // Never publish a proxy that is not listening: clean up so the next
      // call retries instead of reusing a dead state for the whole session.
      created.server.close();
      rmSync(dir, { recursive: true, force: true });
      throw err;
    }
    try {
      chmodSync(socketPath, 0o600);
    } catch {
      // best effort
    }
    // Publish only once the socket accepts connections, so a concurrent
    // caller never receives a proxy that is still starting.
    slot.state = created;
    installExitCleanup();
    return created;
  })().finally(() => {
    slot.starting = undefined;
  }));
  const state = await starting;
  state.policy = clonePolicy(config);
  return state;
}

export async function shutdownNetworkProxy(): Promise<void> {
  const slot = proxySlot();
  // A proxy still starting would otherwise be published after this shutdown
  // and leak its server and socket directory.
  if (slot.starting) await slot.starting.catch(() => undefined);
  const state = slot.state;
  slot.state = undefined;
  if (!state) return;
  for (const socket of state.sockets) {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  }
  await new Promise<void>((resolve) => {
    try {
      state.server.close(() => {
        resolve();
      });
    } catch {
      resolve();
    }
  });
  try {
    rmSync(state.dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmp, content, { encoding: "utf8", mode: 0o644 });
  renameSync(tmp, path);
}

function fileTarget(hostPath: string): string {
  try {
    return realpathSync(hostPath);
  } catch {
    return hostPath;
  }
}

const SANDBOX_NSSWITCH = [
  "passwd: files systemd",
  "group: files [success=merge] systemd",
  "shadow: files systemd",
  "hosts: files",
  "networks: files",
  "services: files",
  "protocols: files",
  "rpc: files",
  "",
].join("\n");

export interface AllowlistNetworkPlan {
  stateDir: string;
  socketPath: string;
  bridgePath: string;
  proxyPort: number;
  extraReadOnly: string[];
  fileMounts: { source: string; destination: string }[];
  env: Record<string, string>;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./@%+=,:-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export interface AllowlistNetworkOptions {
  nodePath?: string;
  sshPath?: string;
}

export async function prepareAllowlistNetwork(
  config: NetworkConfig,
  bridgeSourcePath: string,
  options: AllowlistNetworkOptions = {},
): Promise<AllowlistNetworkPlan> {
  const state = await ensureNetworkProxy(config, bridgeSourcePath);
  const slot = proxySlot();
  const key = JSON.stringify({ allow: config.allowDomains, deny: config.denyDomains });
  if (key !== slot.hostsKey || Date.now() - slot.hostsUpdatedAt > HOSTS_CACHE_TTL_MS) {
    slot.hostsContent = await buildAllowlistHosts(config);
    slot.hostsKey = key;
    slot.hostsUpdatedAt = Date.now();
  }
  atomicWrite(state.hostsPath, slot.hostsContent);
  atomicWrite(state.resolvPath, "nameserver 127.0.0.1\noptions timeout:1 attempts:1\n");
  atomicWrite(state.nsswitchPath, SANDBOX_NSSWITCH);

  const nodePath = options.nodePath ?? "node";
  const sshPath = options.sshPath ?? "ssh";
  const proxyCommand = `${shellQuote(nodePath)} ${shellQuote(state.bridgePath)} ssh-proxy ${shellQuote(state.socketPath)} %h %p`;
  const proxyOption = shellQuote(`ProxyCommand=${proxyCommand}`);
  const binDir = join(state.dir, "bin");
  mkdirSync(binDir, { recursive: true, mode: 0o755 });
  const sshWrapper = [
    "#!/bin/sh",
    'for arg in "$@"; do',
    '  case "$arg" in',
    `    *ProxyCommand=*) exec ${shellQuote(sshPath)} "$@" ;;`,
    "  esac",
    "done",
    `exec ${shellQuote(sshPath)} -o ${proxyOption} "$@"`,
    "",
  ].join("\n");
  const sshWrapperPath = join(binDir, "ssh");
  writeFileSync(sshWrapperPath, sshWrapper, { encoding: "utf8", mode: 0o755 });
  chmodSync(sshWrapperPath, 0o755);

  const proxyUrl = `http://127.0.0.1:${config.proxyPort}`;
  const noProxy = "localhost,127.0.0.1,::1,pi-tool";
  const env: Record<string, string> = {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    all_proxy: proxyUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    NODE_USE_ENV_PROXY: "1",
    PI_SANDBOX_NET_PROXY: proxyUrl,
  };
  const fileMounts = [
    { source: state.hostsPath, destination: fileTarget("/etc/hosts") },
    { source: state.resolvPath, destination: fileTarget("/etc/resolv.conf") },
    { source: state.nsswitchPath, destination: fileTarget("/etc/nsswitch.conf") },
  ];
  return {
    stateDir: state.dir,
    socketPath: state.socketPath,
    bridgePath: state.bridgePath,
    proxyPort: config.proxyPort,
    extraReadOnly: [state.dir],
    fileMounts,
    env,
  };
}
