# pi extensions

All pi extensions live here as small, self-contained directories. Pi auto-discovers
`agent/extensions/*.ts` and `agent/extensions/*/index.ts` (or a directory with a
`package.json` `pi.extensions` manifest), so no `settings.json` entry is needed.

## Layout

```text
agent/extensions/
  package.json          # "type": "module" for top-level files like guard.ts; no "pi" field
  guard.ts              # bash network guard (blocks direct curl/wget/etc.)
  context-manager/      # persistent memory + stale tool-result pruning
    index.ts            # extension entry point
    config.ts           # config parsing (pure)
    memory.ts           # memory store helpers (pure)
    prune.ts            # pruning planner (pure)
    test/               # node --test suites; not loaded by pi
    package.json        # manifest + `npm test`
  pretty/               # animated TUI polish + full-height draggable side panel
    index.ts
    config.ts
    animation.ts
    format.ts
    preview.ts          # live code/diff preview helpers (pure)
    test/
    package.json
  sandbox/              # deny-by-default permissions + platform process sandbox
    index.ts
    config.ts           # config parsing (pure)
    guard.ts            # permission-aware path policy, symlink/Windows shape checks (pure)
    bwrap.ts            # Linux bubblewrap argv builder (pure)
    seatbelt.ts         # macOS SBPL profile + sandbox-exec argv (pure)
    wsl.ts              # Windows WSL delegation plan + output parsing (pure)
    network-policy.ts   # domain allow/deny + private IP policy (pure)
    net-bridge.mjs      # in-sandbox loopback TCP/SSH bridge to host proxy
    test/
    package.json
  platform/             # OS detection + clipboard/open/reveal/drives/WSL actions
    index.ts
    config.ts           # gates + timeout (pure)
    ops.ts              # per-platform command plans, parsers, formatting (pure)
    test/
    package.json
  shared/               # cross-extension runtime (not auto-discovered)
    platform.ts         # pure OS detection, path semantics, PATH/PATHEXT, shells, env
    runtime.ts          # fs-backed bindings for platform.ts (host platform, lookup)
    permissions.ts      # pure deny-by-default grants + folder trust store
    sandbox.ts          # backend selection (bwrap/seatbelt/policy/WSL), spawn/run, tree kill
    process.ts          # pure systemd scope args, availability probe, SIGTERM->SIGKILL helper
    net.ts              # host allowlist proxy + generated hosts/proxy/ssh bridge plan
    ssh.ts              # pure SSH key/agent forwarding plan
    gh.ts               # pure host gh token discovery
    test/               # node --test suites for shared pure modules
    package.json        # "type": "module" + test script only; no "pi" field, so never auto-loaded
  lsp/                  # sandboxed multi-language LSP tool + /lsp command
  devtools/             # sandboxed git, gh, checks, diagnostics, review/diff tools
  web/                  # OpenRouter-only web_search/web_fetch tools + /web command
  settings-menu/        # immersive categorized /config TUI menu (pi-tui SettingsList)

agent/bin/
  pi-sandbox            # POSIX wrapper (Linux bubblewrap; macOS uses per-tool Seatbelt)
  pi-sandbox.mjs        # cross-platform launcher (Windows: WSL delegation)
  pi-sandbox.cmd        # Windows shim for pi-sandbox.mjs
  pi-mcp-sandbox        # bubblewrap wrapper for stdio MCP servers (POSIX)
  pi-extensions-ci.mjs  # cross-platform validator (tests, scripts, JSON, RPC, tsc, eslint)
  pi-extensions-ci      # POSIX shim for the .mjs runner
  pi-extensions-ci.cmd  # Windows shim for the .mjs runner
```

Keep extension source here. Every feature is a local extension; there is no
external package to clone and no service to run. In particular, `web/` calls
OpenRouter's Responses API server tools directly instead of hosting a gateway.

## Tests

Pure modules avoid importing `@earendil-works/pi-*`, so they run directly on
Node 22+ (native TypeScript stripping):

```bash
cd agent/extensions/context-manager && node --test test/*.test.ts
```

The whole repo is also typechecked (`tsconfig.json`, maximal strictness) and
linted (`eslint.config.mjs`, typescript-eslint strict + stylistic) by
`agent/bin/pi-extensions-ci`, which installs its own pinned toolchain; see
"Validation workflow" in `AGENTS.md` for the required idioms.

## Runtime state

- `agent/memory/` stores persistent memory notes (`global.json` and one
  `project-*.json` per working directory). It is gitignored.
- `agent/context-manager.json`, `agent/pretty.json`, `agent/sandbox.json`,
  `agent/lsp.json`, `agent/devtools.json`, and `agent/mcp.json` hold tunable
  plugin settings (tracked). Runtime MCP auth/logs are ignored.
