// gh-auth.ts — non-interactive GitHub credentials for the hosted MCP server.
//
// The remote GitHub MCP server (`https://api.githubcopilot.com/mcp/`) does not
// publish OAuth authorization-server metadata, so the generic OAuth flow in
// `oauth.ts` cannot complete there; GitHub expects a personal access token as a
// bearer credential. Reuse the same host-side discovery as the `gh` tool
// (`GH_TOKEN`/`GITHUB_TOKEN`, otherwise `gh auth token`) and hand the token to
// the transport per request. It is never written to config, state or logs.
//
// Pure: no pi imports, no direct subprocess use (the caller injects the
// resolver), so it runs under `node --test`.

/** Token source reported by the shared gh resolver. */
export interface GhCliToken {
  token: string;
  source: "env" | "gh-cli";
}

/** Resolves the current host token; undefined when `gh` is missing or signed out. */
export type GhTokenResolver = () => GhCliToken | undefined;

export interface GhAuthHooksOptions {
  resolveToken: GhTokenResolver;
  /** How long a resolved token is reused before asking the host again. */
  ttlMs?: number;
  /** Clock seam for tests. */
  now?: () => number;
}

/** The subset of `McpOAuthHooks` this module implements. */
export interface GhAuthHooks {
  /** Bearer header for the current token, or undefined when there is none. */
  authHeaders: () => Promise<Record<string, string> | undefined>;
  /** Drop the cached token and resolve a fresh one (called after a 401). */
  login: () => Promise<void>;
  /** Never opens a browser: GitHub MCP auth is a host token, not an OAuth flow. */
  interactive: false;
}

const DEFAULT_TTL_MS = 5 * 60 * 1000;

/**
 * Build bearer-token hooks for `auth: "gh-cli"` servers.
 *
 * A missing token is not an error here: the request goes out anonymous, the
 * server answers 401, and the connection reports it. That keeps a signed-out
 * `gh` from breaking MCP startup.
 */
export function createGhAuthHooks(options: GhAuthHooksOptions): GhAuthHooks {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = options.now ?? Date.now;
  let cached: { token: string; expiresAt: number } | undefined;

  const current = (): string | undefined => {
    if (cached !== undefined && cached.expiresAt > now()) return cached.token;
    const resolved = options.resolveToken();
    if (resolved === undefined || resolved.token.trim() === "") {
      cached = undefined;
      return undefined;
    }
    cached = { token: resolved.token, expiresAt: now() + ttlMs };
    return cached.token;
  };

  return {
    authHeaders: () => {
      const token = current();
      return Promise.resolve(token === undefined ? undefined : { Authorization: `Bearer ${token}` });
    },
    login: () => {
      cached = undefined;
      current();
      return Promise.resolve();
    },
    interactive: false,
  };
}
