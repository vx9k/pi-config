import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  OAuthClient,
  OAuthError,
  TokenStore,
  buildAuthorizationUrl,
  createPkcePair,
  parseAuthorizationResponse,
  parseAuthorizationServerMetadata,
  parseProtectedResourceMetadata,
  parseTokenResponse,
  protectedResourceMetadataUrl,
  resourceMetadataFromChallenge,
  secretToolUsable,
  systemKeychain,
  type KeychainBackend,
  type TokenSet,
} from "../oauth.ts";

const metadata = {
  issuer: "https://auth.example.com",
  authorizationEndpoint: "https://auth.example.com/authorize",
  tokenEndpoint: "https://auth.example.com/token",
  registrationEndpoint: "https://auth.example.com/register",
  scopesSupported: ["read"],
  codeChallengeMethods: ["S256"],
  authorizationResponseIssParameterSupported: true,
  clientIdMetadataDocumentSupported: false,
};

const tokens: TokenSet = {
  accessToken: "at",
  refreshToken: "rt",
  expiresAt: Date.now() + 3600_000,
  scope: "read",
  tokenType: "Bearer",
  resource: "https://mcp.example.com/mcp",
  issuer: "https://auth.example.com",
  clientId: "client-1",
};

function memoryKeychain(): KeychainBackend & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    available: () => true,
    read: (key) => entries.get(key),
    write: (key, value) => {
      entries.set(key, value);
    },
    remove: (key) => {
      entries.delete(key);
    },
  };
}

test("protected resource metadata URL and challenge parsing follow RFC 9728", () => {
  assert.equal(
    protectedResourceMetadataUrl("https://example.com/mcp/v1/"),
    "https://example.com/.well-known/oauth-protected-resource/mcp/v1",
  );
  assert.equal(
    protectedResourceMetadataUrl("https://example.com/"),
    "https://example.com/.well-known/oauth-protected-resource",
  );
  assert.equal(
    resourceMetadataFromChallenge('Bearer resource_metadata="https://example.com/prm", scope="read"'),
    "https://example.com/prm",
  );
  assert.equal(resourceMetadataFromChallenge(undefined), undefined);
});

test("protected resource and authorization server metadata are validated", () => {
  const prm = parseProtectedResourceMetadata(
    {
      resource: "https://mcp.example.com/mcp",
      authorization_servers: ["https://auth.example.com"],
      scopes_supported: ["read"],
    },
    "https://mcp.example.com/mcp",
  );
  assert.deepEqual(prm.authorizationServers, ["https://auth.example.com"]);
  assert.throws(() => parseProtectedResourceMetadata({ authorization_servers: [] }, "https://x/mcp"), OAuthError);
  assert.throws(
    () => parseProtectedResourceMetadata({ authorization_servers: ["http://auth.example.com"] }, "https://x/mcp"),
    /must use https/,
  );
  const metadataDocument = {
    issuer: "https://auth.example.com",
    authorization_endpoint: "https://auth.example.com/authorize",
    token_endpoint: "https://auth.example.com/token",
    scopes_supported: ["read"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
  };
  const parsed = parseAuthorizationServerMetadata(metadataDocument, "https://auth.example.com/");
  assert.equal(parsed.issuer, "https://auth.example.com");
  assert.equal(parsed.registrationEndpoint, undefined);
  assert.equal(parsed.clientIdMetadataDocumentSupported, true);
  assert.throws(
    () =>
      parseAuthorizationServerMetadata(
        { ...metadataDocument, issuer: "https://evil.example.com" },
        "https://auth.example.com",
      ),
    /issuer mismatch/,
  );
});

test("PKCE and authorization URL carry S256, state and resource indicator", () => {
  const pkce = createPkcePair();
  assert.match(pkce.verifier, /^[A-Za-z0-9_-]{43,}$/);
  const url = new URL(
    buildAuthorizationUrl({
      authorizationEndpoint: metadata.authorizationEndpoint,
      clientId: "client-1",
      redirectUri: "http://127.0.0.1:1234/callback",
      scopes: ["read", "write"],
      resource: "https://mcp.example.com/mcp",
      state: "state-1",
      challenge: pkce.challenge,
    }),
  );
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("code_challenge"), pkce.challenge);
  assert.equal(url.searchParams.get("state"), "state-1");
  assert.equal(url.searchParams.get("resource"), "https://mcp.example.com/mcp");
  assert.equal(url.searchParams.get("scope"), "read write");
});

test("authorization responses enforce state and RFC 9207 issuer", () => {
  const good = new URLSearchParams({ code: "c", state: "s", iss: "https://auth.example.com" });
  assert.deepEqual(parseAuthorizationResponse(good, "s", metadata), {
    code: "c",
    state: "s",
    issuer: "https://auth.example.com",
  });
  assert.throws(
    () =>
      parseAuthorizationResponse(
        new URLSearchParams({ code: "c", state: "other", iss: "https://auth.example.com" }),
        "s",
        metadata,
      ),
    /state mismatch/,
  );
  assert.throws(
    () => parseAuthorizationResponse(new URLSearchParams({ code: "c", state: "s" }), "s", metadata),
    /missing the required iss/,
  );
  assert.throws(
    () =>
      parseAuthorizationResponse(
        new URLSearchParams({ code: "c", state: "s", iss: "https://evil.example.com" }),
        "s",
        metadata,
      ),
    /issuer mismatch/,
  );
  assert.throws(
    () =>
      parseAuthorizationResponse(
        new URLSearchParams({ error: "access_denied", error_description: "no" }),
        "s",
        metadata,
      ),
    /access_denied/,
  );
  const optionalIss = { ...metadata, authorizationResponseIssParameterSupported: false };
  assert.equal(
    parseAuthorizationResponse(new URLSearchParams({ code: "c", state: "s" }), "s", optionalIss).issuer,
    undefined,
  );
});

test("token responses are parsed with expiry and resource binding", () => {
  const parsed = parseTokenResponse(
    { access_token: "abc", token_type: "Bearer", expires_in: 120, refresh_token: "r", scope: "read" },
    { resource: "https://mcp.example.com/mcp", issuer: metadata.issuer, clientId: "c", clientSecret: undefined },
  );
  assert.equal(parsed.accessToken, "abc");
  assert.equal(parsed.refreshToken, "r");
  assert.ok(parsed.expiresAt > Date.now());
  assert.equal(parsed.resource, "https://mcp.example.com/mcp");
  assert.throws(
    () => parseTokenResponse({}, { resource: "r", issuer: "i", clientId: "c", clientSecret: undefined }),
    OAuthError,
  );
});

test("token store prefers the keychain and never downgrades silently", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-"));
  try {
    const keychain = memoryKeychain();
    const store = new TokenStore({ directory: dir, allowFileStore: true, keychain });
    assert.equal(store.describeBackend(), "os-keychain");
    const key = store.key("server", "https://mcp.example.com/mcp", metadata.issuer);
    await store.save(key, tokens);
    assert.ok(keychain.entries.has(key));
    assert.deepEqual(await store.load(key), tokens);
    await store.clear(key);
    assert.equal(await store.load(key), undefined);

    const fileStore = new TokenStore({ directory: dir, allowFileStore: true, keychain: undefined });
    if (fileStore.describeBackend() === "file-0600") {
      await fileStore.save(key, tokens);
      const path = join(dir, `${key}.json`);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      const stored = await readFile(path, "utf8");
      assert.equal(stored.includes("accessToken"), false, "tokens are encrypted at rest");
      assert.match(stored, /^\{"v":1,/);
      assert.deepEqual(await fileStore.load(key), tokens, "the store decrypts its own files");
      assert.deepEqual(await fileStore.load(key), tokens);
      await fileStore.clear(key);
    }

    const noStore = new TokenStore({ directory: dir, allowFileStore: false, keychain: undefined });
    if (noStore.describeBackend() === "unavailable") {
      await assert.rejects(() => noStore.save("k", tokens), /no OS keychain available/);
    }
    // The system keychain is optional; this only checks the shape when present.
    const detected = systemKeychain();
    if (detected) assert.equal(typeof detected.read("nonexistent"), "undefined");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("refresh lock serializes cross-process refreshes and clears stale locks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-lock-"));
  try {
    const store = new TokenStore({
      directory: dir,
      allowFileStore: true,
      keychain: memoryKeychain(),
      lockTimeoutMs: 5000,
    });
    const order: string[] = [];
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = store.withRefreshLock("key", async () => {
      order.push("first-start");
      await gate;
      order.push("first-end");
      return "first";
    });
    const second = store.withRefreshLock("key", () => {
      order.push("second");
      return Promise.resolve("second");
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(order, ["first-start"]);
    release?.();
    assert.equal(await first, "first");
    assert.equal(await second, "second");
    assert.deepEqual(order, ["first-start", "first-end", "second"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("access tokens refresh once under the lock and are cached between calls", async () => {
  const { createServer } = await import("node:http");
  let refreshes = 0;
  let origin = "";
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const json = (value: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      json({ resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["read"] });
      return;
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        authorization_response_iss_parameter_supported: true,
        client_id_metadata_document_supported: true,
        scopes_supported: ["read"],
      });
      return;
    }
    if (url.pathname === "/token") {
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        const params = new URLSearchParams(body);
        assert.equal(params.get("grant_type"), "refresh_token");
        assert.equal(params.get("resource"), `${origin}/mcp`);
        refreshes += 1;
        json({ access_token: "new-token", token_type: "Bearer", expires_in: 3600, refresh_token: "rt2" });
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("server did not bind");
  origin = `http://127.0.0.1:${String(address.port)}`;
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-flow-"));
  try {
    const keychain = memoryKeychain();
    const store = new TokenStore({ directory: dir, allowFileStore: false, keychain });
    const url = `${origin}/mcp`;
    const issuer = origin;
    const key = store.key("remote", url, issuer);
    await store.save(key, {
      accessToken: "expired",
      refreshToken: "rt1",
      expiresAt: Date.now() - 1000,
      tokenType: "Bearer",
      resource: url,
      issuer,
      clientId: "client-1",
      scope: "read",
    });
    const client = new OAuthClient({ server: "remote", url, store, clientName: "pi" });
    assert.equal(await client.accessToken(false), "new-token");
    assert.equal(refreshes, 1);
    assert.equal(await client.accessToken(false), "new-token");
    assert.equal(refreshes, 1, "a valid cached token avoids another keychain/refresh round trip");
    const stored = await store.load(key);
    assert.equal(stored?.refreshToken, "rt2");
    await client.logout();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    await rm(dir, { recursive: true, force: true });
  }
});

const authServerMetadataDocument = {
  issuer: "https://auth.example.com",
  authorization_endpoint: "https://auth.example.com/authorize",
  token_endpoint: "https://auth.example.com/token",
  registration_endpoint: "https://auth.example.com/register",
  scopes_supported: ["read"],
  code_challenge_methods_supported: ["S256"],
  authorization_response_iss_parameter_supported: true,
  client_id_metadata_document_supported: false,
};

function loginClient(options: {
  callbackPort?: number | undefined;
  loginTimeoutMs: number;
  directory: string;
}): OAuthClient {
  return new OAuthClient({
    server: "remote",
    url: "https://mcp.example.com/mcp",
    store: new TokenStore({ directory: options.directory, allowFileStore: false, keychain: memoryKeychain() }),
    clientName: "pi",
    loginTimeoutMs: options.loginTimeoutMs,
    openUrl: () => Promise.resolve(),
    fetchImpl: () =>
      Promise.resolve(
        new Response(JSON.stringify(authServerMetadataDocument), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    configured: {
      clientId: "client-1",
      authServerMetadataUrl: "https://auth.example.com/.well-known/oauth-authorization-server",
      ...(options.callbackPort === undefined ? {} : { callbackPort: options.callbackPort }),
    },
  });
}

function collectRejections(): { seen: unknown[]; stop: () => void } {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown) => {
    seen.push(reason);
  };
  process.on("unhandledRejection", onRejection);
  return {
    seen,
    stop: () => {
      process.off("unhandledRejection", onRejection);
    },
  };
}

test("an abandoned MCP OAuth login cannot escalate its timeout into an uncaught exception", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-timeout-"));
  const rejections = collectRejections();
  try {
    const client = loginClient({ loginTimeoutMs: 20, directory: dir });
    // The awaiting consumer goes away (timed-out tool call / aborted session)
    // while the callback server's timeout timer is still armed.
    const login = client.login();
    await assert.rejects(login, /timed out/);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(rejections.seen, []);
  } finally {
    rejections.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed callback listener never rejects an orphaned login code promise", async () => {
  const { createServer } = await import("node:http");
  const blocker = createServer();
  await new Promise<void>((resolve) => {
    blocker.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = blocker.address();
  if (typeof address !== "object" || address === null) throw new Error("blocker did not bind");
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-listen-"));
  const rejections = collectRejections();
  try {
    const client = loginClient({
      callbackPort: address.port,
      loginTimeoutMs: 20,
      directory: dir,
    });
    await assert.rejects(client.login());
    // Before the fix the orphaned pendingCode rejection fired here and pi exited.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(rejections.seen, []);
  } finally {
    rejections.stop();
    blocker.closeAllConnections();
    await new Promise<void>((resolve) => {
      blocker.close(() => {
        resolve();
      });
    });
    await rm(dir, { recursive: true, force: true });
  }
});

test("secret-tool availability accepts found/not-found and rejects tool or bus failures", () => {
  // `secret-tool` has no --version: usage exits 2, which used to look like
  // "no keychain". A lookup exits 0 (found) or 1 (no match) when it works.
  assert.equal(secretToolUsable(0), true);
  assert.equal(secretToolUsable(1), true);
  assert.equal(secretToolUsable(2), false, "usage / no session bus");
  assert.equal(secretToolUsable(127), false, "command not found");
  assert.equal(secretToolUsable(null), false, "timed out or killed");
});
