# MCP client extension (dual-mode: `2026-07-28` + `2025-11-25`)

A full MCP client that replaces pi's built-in MCP support for sessions. It
negotiates the stateless **`2026-07-28`** revision first and falls back to an
isolated **`2025-11-25`** adapter when a server does not implement it.

Registering `/mcp` from an installed extension makes pi hand MCP over to this
extension: pi no longer reads `mcp.json` or connects its own servers in a
session. Shell `pi mcp …` commands still use the built-in implementation (see
[Limitations](#limitations)).

## Audit: what already existed

- pi 1.10.0 ships `builtin:mcp` (`registerMcpServer`, `/mcp`, `mcp.json`) with
  `initialize`-first connections, session ids, codemode/tool-search exposure,
  OAuth (CIMD/DCR) and resource tools. It speaks `2026-07-28` only when a server
  rejects `initialize`, so stateless servers get the legacy handshake first.
- The repo had `agent/mcp.json`, `agent/bin/pi-mcp-sandbox` and no MCP client
  code. The reference protocol helpers live in `@earendil-works/pi-mcp`, which
  is **not** in pi's extension module map, so this extension implements the
  wire format with Node built-ins.
- The LSP extension was a single `lsp` tool over a stdio LSP client with push
  diagnostics only, no pull diagnostics, no document lifecycle tests and no
  post-edit feedback (see `../lsp/README.md`).

## Architecture

| Module | Responsibility |
|---|---|
| `jsonrpc.ts` | JSON-RPC 2.0 framing, NDJSON + SSE parsers, error codes (reusable for A2A/ACP) |
| `protocol.ts` | `2026-07-28` types, per-request `_meta`, `Mcp-Method`/`Mcp-Name` headers, `x-mcp-header`, content blocks, cache hints, MRTR results, structured-output validation |
| `legacy.ts` | `2025-11-25` initialize/ping/roots/fallback detection (no shared state with the 2026 path) |
| `stdio.ts` / `http.ts` | stdio (NDJSON) and Streamable HTTP (per-request POST, JSON or SSE) |
| `client.ts` | negotiation, requests, MRTR, pagination, caching, subscriptions, tasks, progress, cancellation |
| `cache.ts`, `pagination.ts`, `mrtr.ts` | pure helpers with their own tests |
| `oauth.ts` | RFC 9728 PRM, RFC 8414 metadata + issuer check, PKCE, RFC 8707 resource, CIMD or DCR, token store + refresh lock |
| `content.ts`, `tools.ts` | MCP content → pi content, deterministic tool declarations, spill-to-disk |
| `policy.ts`, `spill.ts`, `stable.ts`, `uritemplate.ts`, `tasks.ts`, `format.ts` | pure modules |
| `index.ts` | `/mcp`, tool registration, policy gate, idle reaper, OAuth wiring, post-connect lifecycle |

## Protocol behaviour

### Version probing

1. `server/discover` (stateless, no handshake) with the 2026 `_meta` envelope.
2. On `-32601`, `-32022` listing a legacy version only, or an HTTP 404/405/400
   without a recognized modern JSON-RPC error: restart the stdio process if it
   died, then run the legacy `initialize` handshake.
3. `/mcp status` and tool diagnostics show the negotiated mode per server.
   A session never mixes dialects: legacy requests carry no 2026 `_meta`
   fields and no `Mcp-Method`/`Mcp-Param-*` headers; 2026 requests never send
   `initialize`, `notifications/initialized`, `ping`, `logging/setLevel`,
   `notifications/roots/list_changed`, `Last-Event-ID` or `Mcp-Session-Id`.

### `2026-07-28`

- `_meta` on every request: `io.modelcontextprotocol/protocolVersion`,
  `clientInfo`, `clientCapabilities` (only `roots` and the tasks extension are
  advertised; sampling/elicitation are not claimed).
- Streamable HTTP headers: `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`
  (base64 sentinel for unsafe values) and `Mcp-Param-*` from `x-mcp-header`.
- MRTR: `resultType: "input_required"` → typed handler registry →
  `inputResponses` + opaque `requestState` retry, capped at `maxMrtrRounds`
  (default 8). `roots/list` is answered; sampling is rejected with a clear
  error; elicitation prompts through `ctx.ui.input` when a UI exists.
- `subscriptions/listen` opens one long-lived POST stream per server, opts in
  to list changes, reconnects with jittered exponential backoff and aborts on
  shutdown. `notifications/subscriptions/acknowledged` is logged.
- Pagination over `tools/list`, `resources/list`, `resources/templates/list`,
  `prompts/list` with `maxPages` and duplicate-cursor detection.
- `ttlMs`/`cacheScope` are honoured in-memory; list changes and `/mcp refresh`
  invalidate. `resources/read` text and blob are supported (blobs are written
  to `agent/mcp/spill/blobs` and referenced by path).
- `structuredContent` is validated against the tool's `outputSchema`; issues
  are shown to the model as warnings. `isError` results stay tool results
  (model can self-correct); JSON-RPC errors are protocol errors.
- `io.modelcontextprotocol/tasks` is supported (`tasks/get` polling with
  `tasks/update`/`tasks/cancel` helpers).
- MCP Apps (`ui://`, `text/html;profile=mcp-app`) are never rendered inline;
  `apps.mode` (default `save`) writes them to 0600 files and returns paths, so
  no HTML is forwarded to the model. See [MCP Apps](#mcp-apps).

### `2025-11-25` (fallback)

`initialize` → `notifications/initialized`, `Mcp-Session-Id` on HTTP, optional
`DELETE` on disconnect, `ping` health checks, server-initiated `roots/list` /
`sampling/createMessage` / `elicitation/create` and the standalone GET SSE
stream. The adapter is separate from the 2026 envelope code.

## Configuration

Servers: `agent/mcp.json` (same `mcpServers` shape as other clients) and, when
the project is trusted, `.pi/mcp.json`. A project entry replaces a global one;
an entry with only `enabled`/`exposure`/`toolExposure` patches a global server.

```json
{
  "mcpServers": {
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
      "network": false,
      "sandbox": true
    },
    "docs": {
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" },
      "keepAlive": true
    },
    "github": { "url": "https://api.githubcopilot.com/mcp/", "oauth": {} }
  }
}
```

Client settings: `agent/mcp-client.json` (all optional):

```json
{
  "autoConnect": true,
  "maxConcurrentConnects": 3,
  "idleTtlMs": 600000,
  "requestTimeoutSec": 30,
  "toolTimeoutSec": 120,
  "maxMrtrRounds": 8,
  "maxPages": 50,
  "cache": true,
  "subscriptions": true,
  "progress": true,
  "spillThresholdBytes": 16384,
  "spillPreviewBytes": 2048,
  "envAllowlist": ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TMPDIR", "USER", "LOGNAME", "SHELL"],
  "serveRoots": true,
  "policy": {
    "default": "allow",
    "ask": ["github:delete_*"],
    "deny": ["*:drop_database"]
  },
  "apps": { "mode": "save", "confirm": true },
  "oauth": {
    "store": "auto",
    "allowFileStore": false,
    "callbackPort": 0,
    "clientName": "pi"
  }
}
```

Per server: `enabled`, `exposure` (`direct` default; `deferred`/`hidden` also
accepted; `codemode` maps to `deferred`), `toolExposure` (exact name or `*`
pattern), `description`, `timeout`, `protocol` (`auto` | `2026-07-28` |
`2025-11-25`), `keepAlive`, `idleTtlMs`, `policy`, and for stdio
`network`/`sandbox`/`extraReadOnly`/`extraWritable`/`cwd`.

## MCP Apps

`ui://`/HTML resources are never rendered inline. With `apps.mode` (`"save"`
by default) `read_mcp_resource` writes the app bundle to
`agent/mcp/apps/<server>-<hash>.<ext>` with 0600 permissions and returns the
paths plus a summary; nothing is executed. `"open"` additionally asks
(`apps.confirm`, default true) and hands the entry file to the host opener
(`xdg-open`/`open`/`start`), which runs server-provided HTML/JS in your browser
outside the sandbox. `"off"` filters app resources again. `/mcp apps` lists
them.

## Live selftest / integration harness

CI stays hermetic, so live servers are tested on demand:

```bash
# a configured server (uses the normal sandboxed transport)
node agent/extensions/mcp/integration/selftest.ts --server docs
# or: npm run test:integration -- --server docs

# an arbitrary endpoint or command
node agent/extensions/mcp/integration/selftest.ts --url https://example.com/mcp
node agent/extensions/mcp/integration/selftest.ts --stdio npx -y @modelcontextprotocol/server-everything --host --network
```

The harness connects, prints the negotiated mode, identity, capabilities and
list counts, and exits non-zero on failure. Inside a session `/mcp selftest
[server]` runs the same report against configured servers (no arbitrary
commands). It never calls tools, so it is safe to run against production
servers. `--json` is available for scripting.

## Security defaults

- **stdio servers are sandboxed** through `shared/sandbox.ts` (bubblewrap /
  Seatbelt / WSL policy) with network isolated unless `network: true`, a private
  `$HOME`/tmp, and no credentials in the environment.
- Only `envAllowlist` host variables are forwarded; `env` values use explicit
  `${VAR}` expansion, so `OPENROUTER_API_KEY`/`GH_TOKEN` never leak unless a
  server config names them.
- Remote URLs must use HTTPS (plain HTTP only for loopback). Tool calls pass
  through `policy` before any request leaves the process; `ask` uses
  `ctx.ui.confirm` and `deny` blocks.
- OAuth tokens: OS keychain first (`secret-tool`/`security`); with
  `oauth.allowFileStore: true` the fallback is an AES-256-GCM-encrypted 0600
  file whose random key sits beside it (0600). Refreshes take a cross-process
  lock. `resource_metadata` (RFC 9728), `resource` (RFC 8707) and `iss`
  (RFC 9207) are validated; DCR is a fallback behind CIMD or a configured
  `clientId`.
- Tool output above `spillThresholdBytes` is written to
  `agent/mcp/spill` (0600, ignored by git) and the model sees a summary + path.

## Commands and tools

`/mcp status|connect <s>|disconnect <s>|refresh [s]|tools [s]|resources [s]|prompts [s]|logs [s]|auth <s> [logout]`

Tools: one tool per server tool (`mcp__<server>__<tool>`), plus
`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource` and
`mcp_prompt` (`action: list|get|complete`, so prompt/resource argument
autocompletion is available to the model).

## Limitations

- Shell-level `pi mcp add|remove|list|login|logout` still routes through pi's
  built-in implementation, which does not load extensions. Edit `mcp.json`
  directly (or use `/mcp` + `/reload`) when this extension is active.
- Sampling is intentionally not implemented; MRTR sampling requests fail with
  an actionable error instead of being silently declined.
- MCP Apps are saved, not rendered. `apps.mode: "open"` executes server-provided
  HTML/JS in your browser; only enable it for servers you trust.
- `x-mcp-header` support covers statically reachable primitive properties, as
  the spec requires; invalid annotations drop the tool (logged).
- `tasks/get` polling is bounded (`toolTimeoutSec`), and a task that requests
  client input must be resolved with `tasks/update` before polling again.
- The token store falls back to an encrypted file only when explicitly
  allowed; on a machine without a supported keychain, OAuth sign-in fails with
  an install hint instead of writing tokens. The file fallback protects against
  accidental disclosure/backup scanning, not against a local attacker running
  as the same user (the key is stored beside it).
