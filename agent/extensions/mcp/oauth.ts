// oauth.ts — OAuth 2.1 for remote MCP servers, with the 2026-07-28 hardening:
// Protected Resource Metadata (RFC 9728), Resource Indicators (RFC 8707),
// issuer validation (RFC 9207), PKCE, and Client ID Metadata Documents as the
// preferred registration path with dynamic registration only as a fallback.
//
// Tokens are stored in the OS keychain when available. A 0600 JSON fallback is
// used only when `oauth.allowFileStore` is enabled. Refreshes take a
// cross-process lock so two pi sessions cannot race the same refresh token.

import { spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { platform as hostPlatform } from "node:os";
import { join } from "node:path";
import { isLoopbackHost } from "./config.ts";
import { isRecord } from "./jsonrpc.ts";

export interface ProtectedResourceMetadata {
  resource: string;
  authorizationServers: string[];
  scopesSupported: string[];
}

export interface AuthorizationServerMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | undefined;
  scopesSupported: string[];
  codeChallengeMethods: string[];
  authorizationResponseIssParameterSupported: boolean;
  /** The AS advertises CIMD support (`client_id_metadata_document_supported`). */
  clientIdMetadataDocumentSupported: boolean;
}

export interface TokenSet {
  accessToken: string;
  refreshToken?: string | undefined;
  /** Epoch milliseconds. */
  expiresAt: number;
  scope?: string | undefined;
  tokenType: string;
  resource: string;
  issuer: string;
  clientId: string;
  clientSecret?: string | undefined;
}

/** pi's published Client ID Metadata Document (redirect URI `/callback`). */
export const PI_CIMD_URL = "https://pi.dev/oauth/client.json";

export class OAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OAuthError";
  }
}

function stringArrayOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function normalizeIssuer(issuer: string): string {
  return issuer.endsWith("/") ? issuer.slice(0, -1) : issuer;
}

/**
 * RFC 9728 metadata URL for a resource: the well-known segment is inserted
 * between the host and the resource path.
 */
export function protectedResourceMetadataUrl(resourceUrl: string): string {
  const url = new URL(resourceUrl);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  return `${url.origin}/.well-known/oauth-protected-resource${path}`;
}

/** Extract the `resource_metadata` parameter from a WWW-Authenticate header. */
export function resourceMetadataFromChallenge(wwwAuthenticate: string | undefined): string | undefined {
  if (!wwwAuthenticate) return undefined;
  return /resource_metadata="([^"]+)"/.exec(wwwAuthenticate)?.[1];
}

export function parseProtectedResourceMetadata(value: unknown, resourceUrl: string): ProtectedResourceMetadata {
  if (!isRecord(value)) throw new OAuthError("protected resource metadata is not a JSON object");
  const resource = typeof value["resource"] === "string" ? value["resource"] : resourceUrl;
  const servers = stringArrayOf(value["authorization_servers"]);
  if (servers.length === 0) {
    throw new OAuthError("protected resource metadata lists no authorization_servers");
  }
  for (const server of servers) {
    let parsed: URL;
    try {
      parsed = new URL(server);
    } catch {
      throw new OAuthError(`authorization server URL is invalid: ${server}`);
    }
    if (parsed.protocol !== "https:" && !isLoopbackHost(parsed.hostname)) {
      throw new OAuthError(`authorization server must use https: ${server}`);
    }
  }
  return {
    resource,
    authorizationServers: servers,
    scopesSupported: stringArrayOf(value["scopes_supported"]),
  };
}

/** Validate authorization-server metadata (RFC 8414). */
export function parseAuthorizationServerMetadata(
  value: unknown,
  expectedIssuer: string | undefined,
): AuthorizationServerMetadata {
  if (!isRecord(value)) throw new OAuthError("authorization server metadata is not a JSON object");
  const issuer = value["issuer"];
  const authorizationEndpoint = value["authorization_endpoint"];
  const tokenEndpoint = value["token_endpoint"];
  if (typeof issuer !== "string" || typeof authorizationEndpoint !== "string" || typeof tokenEndpoint !== "string") {
    throw new OAuthError("authorization server metadata is missing issuer/authorization_endpoint/token_endpoint");
  }
  if (expectedIssuer !== undefined && normalizeIssuer(issuer) !== normalizeIssuer(expectedIssuer)) {
    throw new OAuthError(`authorization server issuer mismatch: expected ${expectedIssuer}, got ${issuer}`);
  }
  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint:
      typeof value["registration_endpoint"] === "string" ? value["registration_endpoint"] : undefined,
    scopesSupported: stringArrayOf(value["scopes_supported"]),
    codeChallengeMethods: stringArrayOf(value["code_challenge_methods_supported"]),
    authorizationResponseIssParameterSupported: value["authorization_response_iss_parameter_supported"] === true,
    clientIdMetadataDocumentSupported: value["client_id_metadata_document_supported"] === true,
  };
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

export function createPkcePair(): PkcePair {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function createState(): string {
  return randomBytes(24).toString("base64url");
}

export interface AuthorizationUrlOptions {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  scopes: readonly string[];
  resource: string;
  state: string;
  challenge: string;
  extra?: Readonly<Record<string, string>> | undefined;
}

/** Build the authorization URL (PKCE S256, RFC 8707 `resource`). */
export function buildAuthorizationUrl(options: AuthorizationUrlOptions): string {
  const url = new URL(options.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("state", options.state);
  url.searchParams.set("code_challenge", options.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (options.scopes.length > 0) url.searchParams.set("scope", options.scopes.join(" "));
  url.searchParams.set("resource", options.resource);
  for (const [key, value] of Object.entries(options.extra ?? {})) url.searchParams.set(key, value);
  return url.toString();
}

export interface AuthorizationResponse {
  code: string;
  state: string;
  issuer: string | undefined;
}

/**
 * Validate the redirect query. State is mandatory. Per RFC 9207, when the
 * authorization server advertises `iss`, the response must carry the expected
 * issuer; a mismatching `iss` is a mix-up attack and is rejected.
 */
export function parseAuthorizationResponse(
  params: URLSearchParams,
  expectedState: string,
  metadata: AuthorizationServerMetadata,
): AuthorizationResponse {
  const error = params.get("error");
  if (error) {
    const description = params.get("error_description");
    throw new OAuthError(`authorization failed: ${error}${description ? ` (${description})` : ""}`);
  }
  const state = params.get("state");
  if (state !== expectedState) throw new OAuthError("authorization response state mismatch");
  const code = params.get("code");
  if (!code) throw new OAuthError("authorization response has no code");
  const iss = params.get("iss") ?? undefined;
  if (metadata.authorizationResponseIssParameterSupported) {
    if (iss === undefined) throw new OAuthError("authorization response is missing the required iss parameter");
    if (normalizeIssuer(iss) !== normalizeIssuer(metadata.issuer)) {
      throw new OAuthError(`authorization response issuer mismatch: ${iss}`);
    }
  } else if (iss !== undefined && normalizeIssuer(iss) !== normalizeIssuer(metadata.issuer)) {
    throw new OAuthError(`authorization response issuer mismatch: ${iss}`);
  }
  return { code, state, issuer: iss };
}

export interface TokenResponseContext {
  resource: string;
  issuer: string;
  clientId: string;
  clientSecret: string | undefined;
}

export function parseTokenResponse(value: unknown, context: TokenResponseContext): TokenSet {
  if (!isRecord(value)) throw new OAuthError("token response is not an object");
  const accessToken = value["access_token"];
  if (typeof accessToken !== "string" || accessToken === "") throw new OAuthError("token response has no access_token");
  const expiresIn = typeof value["expires_in"] === "number" && value["expires_in"] > 0 ? value["expires_in"] : 3600;
  return {
    accessToken,
    tokenType: typeof value["token_type"] === "string" ? value["token_type"] : "Bearer",
    expiresAt: Date.now() + expiresIn * 1000,
    refreshToken: typeof value["refresh_token"] === "string" ? value["refresh_token"] : undefined,
    scope: typeof value["scope"] === "string" ? value["scope"] : undefined,
    resource: context.resource,
    issuer: context.issuer,
    clientId: context.clientId,
    clientSecret: context.clientSecret,
  };
}

/** Token store keys never contain server names or URLs in clear text. */
export function tokenStoreKey(server: string, url: string, issuer: string): string {
  return createHash("sha256").update(`${server}\n${url}\n${issuer}`).digest("hex").slice(0, 32);
}

export interface KeychainBackend {
  available(): boolean;
  read(key: string): string | undefined;
  write(key: string, value: string): void;
  remove(key: string): void;
}

/**
 * Map a `secret-tool lookup` exit status to "this keychain works".
 *
 * `secret-tool` has no `--version` flag: it prints usage and exits 2, which made
 * every libsecret host look like it had no keychain. A lookup probe returns 0
 * when a matching secret exists, 1 when none does, and 2+ when the tool or the
 * session bus is broken — so 0 and 1 both mean the backend is usable.
 */
export function secretToolUsable(status: number | null): boolean {
  return status === 0 || status === 1;
}

let secretToolProbe: boolean | undefined;

/** Probe (once per process) that `secret-tool` runs and can reach the keyring. */
function linuxKeychainAvailable(): boolean {
  secretToolProbe ??= (() => {
    try {
      const result = spawnSync("secret-tool", ["lookup", "service", "pi-mcp", "account", "availability-probe"], {
        timeout: 5000,
        stdio: ["ignore", "ignore", "ignore"],
      });
      return secretToolUsable(result.status);
    } catch {
      return false;
    }
  })();
  return secretToolProbe;
}

/** Linux `secret-tool` and macOS `security` backends (fixed argv, no shell). */
export function systemKeychain(): KeychainBackend | undefined {
  const os = hostPlatform();
  const probe = (command: string, args: string[]): boolean => {
    try {
      const result = spawnSync(command, args, { timeout: 5000, stdio: ["ignore", "ignore", "ignore"] });
      return result.status === 0;
    } catch {
      return false;
    }
  };
  if (os === "linux" && linuxKeychainAvailable()) {
    return {
      available: () => linuxKeychainAvailable(),
      read: (key) => {
        const result = spawnSync("secret-tool", ["lookup", "service", "pi-mcp", "account", key], {
          encoding: "utf8",
          timeout: 10000,
        });
        return result.status === 0 && result.stdout.trim() !== "" ? result.stdout : undefined;
      },
      write: (key, value) => {
        const result = spawnSync(
          "secret-tool",
          ["store", "--label", "pi MCP OAuth token", "service", "pi-mcp", "account", key],
          { input: value, encoding: "utf8", timeout: 10000 },
        );
        // A store that fails (locked collection, no session bus) would otherwise
        // drop the token silently and the login would look successful.
        if (result.status !== 0) {
          throw new Error(
            `secret-tool could not store the MCP OAuth token (exit ${String(result.status)}). ` +
              "Unlock the login keyring, or set 'oauth': { 'allowFileStore': true } in agent/mcp-client.json.",
          );
        }
      },
      remove: (key) => {
        spawnSync("secret-tool", ["clear", "service", "pi-mcp", "account", key], { timeout: 10000 });
      },
    };
  }
  if (os === "darwin" && probe("security", ["help"])) {
    return {
      available: () => true,
      read: (key) => {
        const result = spawnSync("security", ["find-generic-password", "-s", "pi-mcp", "-a", key, "-w"], {
          encoding: "utf8",
          timeout: 10000,
        });
        return result.status === 0 && result.stdout.trim() !== "" ? result.stdout.trim() : undefined;
      },
      write: (key, value) => {
        spawnSync("security", ["add-generic-password", "-U", "-s", "pi-mcp", "-a", key, "-w", value], {
          timeout: 10000,
        });
      },
      remove: (key) => {
        spawnSync("security", ["delete-generic-password", "-s", "pi-mcp", "-a", key], { timeout: 10000 });
      },
    };
  }
  return undefined;
}

export interface TokenStoreOptions {
  directory: string;
  allowFileStore: boolean;
  /** Explicit backend; `null` disables keychain detection (force the file). */
  keychain?: KeychainBackend | null | undefined;
  /** Lock acquisition timeout for cross-process refreshes. */
  lockTimeoutMs?: number | undefined;
}

function parseStoredToken(raw: string): TokenSet | undefined {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!isRecord(value)) return undefined;
    const accessToken = value["accessToken"];
    const expiresAt = value["expiresAt"];
    const resource = value["resource"];
    const issuer = value["issuer"];
    const clientId = value["clientId"];
    if (typeof accessToken !== "string" || typeof expiresAt !== "number") return undefined;
    if (typeof resource !== "string" || typeof issuer !== "string" || typeof clientId !== "string") return undefined;
    return {
      accessToken,
      expiresAt,
      resource,
      issuer,
      clientId,
      tokenType: typeof value["tokenType"] === "string" ? value["tokenType"] : "Bearer",
      ...(typeof value["refreshToken"] === "string" ? { refreshToken: value["refreshToken"] } : {}),
      ...(typeof value["scope"] === "string" ? { scope: value["scope"] } : {}),
      ...(typeof value["clientSecret"] === "string" ? { clientSecret: value["clientSecret"] } : {}),
    };
  } catch {
    return undefined;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function lockIsStale(path: string): Promise<boolean> {
  try {
    const raw = await readFile(path, "utf8");
    const [, stamp] = raw.trim().split("\n");
    const parsed = Number(stamp ?? "");
    if (Number.isFinite(parsed) && parsed > 0) return Date.now() - parsed > 60_000;
    // A lock file created a moment ago may not have its stamp yet; only treat
    // an unreadable stamp as stale when the file is old.
    return Date.now() - (await stat(path)).mtimeMs > 5_000;
  } catch {
    return true;
  }
}

interface EncryptedTokenFile {
  v: 1;
  iv: string;
  tag: string;
  data: string;
}

async function readFileKey(directory: string): Promise<Buffer> {
  const path = join(directory, "file-key");
  try {
    return await readFile(path);
  } catch {
    const generated = randomBytes(32);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(path, generated, { flag: "wx", mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // Another process created the key first; use theirs.
      return await readFile(path);
    }
    await chmod(path, 0o600);
    return generated;
  }
}

async function encryptTokens(directory: string, payload: string): Promise<string> {
  const key = await readFileKey(directory);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
  const file: EncryptedTokenFile = {
    v: 1,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  };
  return JSON.stringify(file);
}

async function decryptTokens(directory: string, raw: string): Promise<string> {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || parsed["v"] !== 1) {
    // A pre-encryption file (plain JSON) still loads and is rewritten on the
    // next save.
    return raw;
  }
  const iv = parsed["iv"];
  const tag = parsed["tag"];
  const data = parsed["data"];
  if (typeof iv !== "string" || typeof tag !== "string" || typeof data !== "string") {
    throw new OAuthError("stored token file is malformed");
  }
  const key = await readFileKey(directory);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}

/**
 * Persist one token set. Keychain first; the 0600 file is only used when the
 * caller opted in, and never silently as a downgrade. The file fallback is
 * AES-256-GCM encrypted with a random per-directory key (also 0600); it
 * protects against accidental disclosure/backup scanning, not against a local
 * attacker running as the same user.
 */
export class TokenStore {
  private readonly options: TokenStoreOptions;
  private readonly keychain: KeychainBackend | undefined;
  /** Same-process callers queue in invocation order before the file lock. */
  private readonly localLocks = new Map<string, Promise<unknown>>();

  constructor(options: TokenStoreOptions) {
    this.options = options;
    this.keychain = options.keychain === null ? undefined : (options.keychain ?? systemKeychain());
  }

  describeBackend(): string {
    if (this.keychain?.available()) return "os-keychain";
    return this.options.allowFileStore ? "file-0600" : "unavailable";
  }

  key(server: string, url: string, issuer: string): string {
    return tokenStoreKey(server, url, issuer);
  }

  private filePath(key: string): string {
    return join(this.options.directory, `${key}.json`);
  }

  async load(key: string): Promise<TokenSet | undefined> {
    const backend = this.keychain;
    if (backend?.available()) {
      const raw = backend.read(key);
      return raw === undefined ? undefined : parseStoredToken(raw);
    }
    if (!this.options.allowFileStore) return undefined;
    try {
      const raw = await decryptTokens(this.options.directory, await readFile(this.filePath(key), "utf8"));
      return parseStoredToken(raw);
    } catch {
      return undefined;
    }
  }

  async save(key: string, tokens: TokenSet): Promise<void> {
    const payload = JSON.stringify(tokens);
    const backend = this.keychain;
    if (backend?.available()) {
      backend.write(key, payload);
      return;
    }
    if (!this.options.allowFileStore) {
      throw new OAuthError(
        "no OS keychain available for MCP OAuth tokens. Install `secret-tool` (libsecret) and make sure the keyring is unlocked, " +
          'or set "oauth": { "allowFileStore": true } in agent/mcp-client.json to accept a 0600 file.',
      );
    }
    await mkdir(this.options.directory, { recursive: true, mode: 0o700 });
    const encrypted = await encryptTokens(this.options.directory, payload);
    const path = this.filePath(key);
    const temp = `${path}.${process.pid}.tmp`;
    await writeFile(temp, encrypted, { encoding: "utf8", mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, path);
  }

  async clear(key: string): Promise<void> {
    const backend = this.keychain;
    if (backend?.available()) {
      backend.remove(key);
      return;
    }
    await rm(this.filePath(key), { force: true });
  }

  /**
   * Cross-process refresh lock: an exclusive-create lock file with a stale
   * timeout. The holder refreshes and rewrites the token file; waiters retry
   * and then re-read the refreshed token instead of refreshing again.
   */
  async withRefreshLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.localLocks.get(key) ?? Promise.resolve();
    const run = previous.then(
      () => this.withFileRefreshLock(key, fn),
      () => this.withFileRefreshLock(key, fn),
    );
    this.localLocks.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return await run;
  }

  private async withFileRefreshLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    await mkdir(this.options.directory, { recursive: true, mode: 0o700 });
    const lockPath = join(this.options.directory, `${key}.lock`);
    const deadline = Date.now() + (this.options.lockTimeoutMs ?? 30_000);
    let acquired = false;
    while (!acquired) {
      try {
        await writeFile(lockPath, `${process.pid}\n${Date.now()}\n`, { flag: "wx", mode: 0o600 });
        acquired = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        if (await lockIsStale(lockPath)) {
          await rm(lockPath, { force: true });
          continue;
        }
        if (Date.now() > deadline) throw new OAuthError("timed out waiting for the OAuth refresh lock");
        await sleep(100 + Math.floor(Math.random() * 150));
      }
    }
    try {
      return await fn();
    } finally {
      await rm(lockPath, { force: true });
    }
  }
}

export interface OAuthConfiguredClient {
  clientId?: string | undefined;
  clientSecret?: string | undefined;
  scope?: string | undefined;
  callbackPort?: number | undefined;
  clientMetadataUrl?: string | undefined;
  authServerMetadataUrl?: string | undefined;
  clientName?: string | undefined;
}

export interface OAuthClientOptions {
  server: string;
  url: string;
  store: TokenStore;
  clientName: string;
  fetchImpl?: typeof fetch | undefined;
  /** Opens the authorization URL (browser) and returns when attempted. */
  openUrl?: ((url: string) => Promise<void>) | undefined;
  /** Defaults to 300 seconds. */
  loginTimeoutMs?: number | undefined;
  configured?: OAuthConfiguredClient | undefined;
}

export interface OAuthLoginResult {
  tokens: TokenSet;
  issuer: string;
  clientId: string;
}

interface CallbackBinding {
  server: Server;
  redirectUri: string;
  port: number;
  /** Stop the timeout and close the listener. Safe to call more than once. */
  dispose: () => void;
}

/**
 * Interactive login + silent refresh. Discovery, registration, PKCE and token
 * storage live here; the MCP client only asks for an access token.
 */
export class OAuthClient {
  private readonly options: OAuthClientOptions;
  private readonly fetchImpl: typeof fetch;
  private metadata: AuthorizationServerMetadata | undefined;
  private clientId: string | undefined;
  private clientSecret: string | undefined;
  private key: string | undefined;
  private cachedAccessToken: { token: string; expiresAt: number } | undefined;

  constructor(options: OAuthClientOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async fetchJson(url: string, init?: RequestInit): Promise<unknown> {
    const response = await this.fetchImpl(url, {
      ...init,
      headers: { Accept: "application/json", ...(init?.headers as Record<string, string> | undefined) },
    });
    if (!response.ok) throw new OAuthError(`OAuth discovery failed: HTTP ${response.status} for ${url}`);
    const parsed: unknown = await response.json().catch(() => undefined);
    return parsed;
  }

  private async discover(): Promise<{ metadata: AuthorizationServerMetadata; resource: ProtectedResourceMetadata }> {
    if (this.metadata) {
      return {
        metadata: this.metadata,
        resource: { resource: this.options.url, authorizationServers: [this.metadata.issuer], scopesSupported: [] },
      };
    }
    const resource = this.options.url;
    const configuredMetadataUrl = this.options.configured?.authServerMetadataUrl;
    if (configuredMetadataUrl) {
      const metadata = parseAuthorizationServerMetadata(await this.fetchJson(configuredMetadataUrl), undefined);
      this.metadata = metadata;
      return { metadata, resource: { resource, authorizationServers: [metadata.issuer], scopesSupported: [] } };
    }
    let resourceMetadata: ProtectedResourceMetadata;
    try {
      resourceMetadata = parseProtectedResourceMetadata(
        await this.fetchJson(protectedResourceMetadataUrl(resource)),
        resource,
      );
    } catch (err) {
      throw new OAuthError(
        `could not read protected resource metadata for ${resource}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const issuer = resourceMetadata.authorizationServers[0];
    if (!issuer) throw new OAuthError("protected resource metadata lists no authorization server");
    const asUrl = new URL(issuer);
    const wellKnown = `${asUrl.origin}/.well-known/oauth-authorization-server${asUrl.pathname === "/" ? "" : asUrl.pathname}`;
    const metadata = parseAuthorizationServerMetadata(await this.fetchJson(wellKnown), issuer);
    this.metadata = metadata;
    return { metadata, resource: resourceMetadata };
  }

  private async registerClient(callbackUrl: string, metadata: AuthorizationServerMetadata): Promise<string> {
    const configured = this.options.configured;
    if (configured?.clientId) {
      this.clientId = configured.clientId;
      this.clientSecret = configured.clientSecret;
      return this.clientId;
    }
    if (configured?.clientMetadataUrl) {
      // CIMD: the document URL is the client id; no registration request.
      this.clientId = configured.clientMetadataUrl;
      return this.clientId;
    }
    const callback = new URL(callbackUrl);
    const defaultCimdAllowed =
      configured?.clientName === undefined && isLoopbackHost(callback.hostname) && callback.pathname === "/callback";
    if (metadata.clientIdMetadataDocumentSupported && defaultCimdAllowed) {
      // CIMD is the preferred registration mechanism for public clients; the
      // document URL doubles as the client id.
      this.clientId = PI_CIMD_URL;
      return this.clientId;
    }
    if (!metadata.registrationEndpoint) {
      throw new OAuthError(
        `authorization server ${metadata.issuer} supports neither dynamic client registration nor a configured ` +
          "clientId/clientMetadataUrl",
      );
    }
    const body = {
      client_name: configured?.clientName ?? this.options.clientName,
      redirect_uris: [callbackUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: "native",
    };
    const response = await this.fetchImpl(metadata.registrationEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new OAuthError(`dynamic client registration failed: HTTP ${response.status}`);
    const registered: unknown = await response.json().catch(() => undefined);
    if (!isRecord(registered) || typeof registered["client_id"] !== "string") {
      throw new OAuthError("dynamic client registration returned no client_id");
    }
    this.clientId = registered["client_id"];
    if (typeof registered["client_secret"] === "string") this.clientSecret = registered["client_secret"];
    return this.clientId;
  }

  private async exchange(params: Record<string, string>, metadata: AuthorizationServerMetadata): Promise<TokenSet> {
    if (!this.clientId) throw new OAuthError("OAuth client id is not initialized");
    const body = new URLSearchParams({
      ...params,
      client_id: this.clientId,
      resource: this.options.url,
      ...(this.clientSecret ? { client_secret: this.clientSecret } : {}),
    });
    const response = await this.fetchImpl(metadata.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: body.toString(),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new OAuthError(
        `token endpoint returned HTTP ${response.status}${text === "" ? "" : `: ${text.slice(0, 200)}`}`,
      );
    }
    const tokenBody: unknown = await response.json().catch(() => undefined);
    return parseTokenResponse(tokenBody, {
      resource: this.options.url,
      issuer: metadata.issuer,
      clientId: this.clientId,
      clientSecret: this.clientSecret,
    });
  }

  private async startCallbackServer(state: string, metadata: AuthorizationServerMetadata): Promise<CallbackBinding> {
    let settle: ((binding: CallbackBinding) => void) | undefined;
    let fail: ((error: Error) => void) | undefined;
    const bindingPromise = new Promise<CallbackBinding>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const codePromise = new Promise<string>((resolve, reject) => {
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        fn();
      };
      const server = createServer((req, res) => {
        const requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        if (requestUrl.pathname !== "/callback") {
          res.statusCode = 404;
          res.end("not found");
          return;
        }
        try {
          const parsed = parseAuthorizationResponse(requestUrl.searchParams, state, metadata);
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.end("pi MCP: sign-in complete. You can close this tab.");
          server.close();
          finish(() => {
            resolve(parsed.code);
          });
        } catch (err) {
          res.statusCode = 400;
          res.end(err instanceof Error ? err.message : "sign-in failed");
          server.close();
          finish(() => {
            reject(err instanceof Error ? err : new OAuthError(String(err)));
          });
        }
      });
      server.on("error", (err) => {
        server.close();
        if (fail) fail(err);
        finish(() => {
          reject(err);
        });
      });
      server.listen(this.options.configured?.callbackPort ?? 0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        const binding: CallbackBinding = {
          server,
          redirectUri: `http://127.0.0.1:${port}/callback`,
          port,
          dispose: () => {
            finish(() => {
              reject(new OAuthError("MCP OAuth login cancelled"));
            });
            server.close();
          },
        };
        if (settle) settle(binding);
      });
      timer = setTimeout(() => {
        server.close();
        finish(() => {
          reject(new OAuthError("MCP OAuth login timed out"));
        });
      }, this.options.loginTimeoutMs ?? 300_000);
      // Keep the timer from holding the process open on shutdown.
      timer.unref();
    });
    // The login flow (or anything that awaits it) can be abandoned — a timed-out
    // tool call, an aborted session, or a failed listener. Without an immediate
    // handler, the timeout rejection would surface as an uncaughtException and
    // take pi down, so mark it handled here; `login()` still observes it.
    void codePromise.catch(() => undefined);
    this.pendingCode = codePromise;
    try {
      return await bindingPromise;
    } catch (err) {
      if (this.pendingCode === codePromise) this.pendingCode = undefined;
      throw err;
    }
  }

  private pendingCode: Promise<string> | undefined;

  /** Interactive login. Resolves once tokens are stored. */
  async login(): Promise<OAuthLoginResult> {
    const { metadata, resource } = await this.discover();
    const scopes = this.options.configured?.scope
      ? this.options.configured.scope.split(/\s+/).filter(Boolean)
      : resource.scopesSupported;
    const pkce = createPkcePair();
    const state = createState();
    const callback = await this.startCallbackServer(state, metadata);
    const codePromise = this.pendingCode;
    if (!codePromise) throw new OAuthError("OAuth callback server is not ready");
    try {
      const clientId = await this.registerClient(callback.redirectUri, metadata);
      const url = buildAuthorizationUrl({
        authorizationEndpoint: metadata.authorizationEndpoint,
        clientId,
        redirectUri: callback.redirectUri,
        scopes,
        resource: this.options.url,
        state,
        challenge: pkce.challenge,
        ...(metadata.authorizationResponseIssParameterSupported ? { extra: { iss: metadata.issuer } } : {}),
      });
      if (this.options.openUrl) await this.options.openUrl(url);
      else process.stdout.write(`Open this URL to sign in to MCP server ${this.options.server}:\n${url}\n`);
      const code = await codePromise;
      const tokens = await this.exchange(
        {
          grant_type: "authorization_code",
          code,
          redirect_uri: callback.redirectUri,
          code_verifier: pkce.verifier,
        },
        metadata,
      );
      this.key = this.options.store.key(this.options.server, this.options.url, metadata.issuer);
      await this.options.store.save(this.key, tokens);
      return { tokens, issuer: metadata.issuer, clientId };
    } finally {
      callback.dispose();
      // A concurrent login may already own the slot; only clear our own.
      if (this.pendingCode === codePromise) this.pendingCode = undefined;
    }
  }

  private keyFor(issuer: string): string {
    this.key ??= this.options.store.key(this.options.server, this.options.url, issuer);
    return this.key;
  }

  /** Return a valid access token, refreshing under a cross-process lock. */
  async accessToken(interactive: boolean): Promise<string | undefined> {
    const cached = this.cachedAccessToken;
    if (cached && cached.expiresAt - Date.now() > 60_000) return cached.token;
    const { metadata } = await this.discover();
    const key = this.keyFor(metadata.issuer);
    const stored = await this.options.store.load(key);
    if (stored) {
      this.clientId = stored.clientId;
      this.clientSecret = stored.clientSecret;
      if (stored.expiresAt - Date.now() > 60_000) {
        this.cachedAccessToken = { token: stored.accessToken, expiresAt: stored.expiresAt };
        return stored.accessToken;
      }
      if (stored.refreshToken) {
        const refreshed = await this.options.store
          .withRefreshLock(key, async () => {
            const current = await this.options.store.load(key);
            if (current && current.expiresAt - Date.now() > 60_000) return current;
            if (!current?.refreshToken) return undefined;
            this.clientId = current.clientId;
            this.clientSecret = current.clientSecret;
            return await this.exchange({ grant_type: "refresh_token", refresh_token: current.refreshToken }, metadata);
          })
          .catch(() => undefined);
        if (refreshed) {
          await this.options.store.save(key, refreshed);
          this.cachedAccessToken = { token: refreshed.accessToken, expiresAt: refreshed.expiresAt };
          return refreshed.accessToken;
        }
      }
    }
    if (!interactive) return undefined;
    const result = await this.login();
    this.key = this.keyFor(result.issuer);
    this.cachedAccessToken = { token: result.tokens.accessToken, expiresAt: result.tokens.expiresAt };
    return result.tokens.accessToken;
  }

  /** Delete stored credentials for this server. */
  async logout(): Promise<void> {
    this.cachedAccessToken = undefined;
    let issuer = this.options.url;
    try {
      issuer = (await this.discover()).metadata.issuer;
    } catch {
      // Without discovery, fall back to the resource URL as the issuer key.
    }
    await this.options.store.clear(this.options.store.key(this.options.server, this.options.url, issuer));
  }
}

/** Default OAuth state directory under the agent dir (ignored by git). */
export function defaultOAuthDirectory(agentDir: string): string {
  return join(agentDir, "mcp", "oauth");
}
