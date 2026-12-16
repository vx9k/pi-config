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
  sandbox/              # bubblewrap bash sandbox + file-tool path guard
    index.ts
    config.ts           # config parsing (pure)
    guard.ts            # path policy / symlink escape checks (pure)
    bwrap.ts            # safe env + sandbox argv builder (pure)
    network-policy.ts   # domain allow/deny + private IP policy (pure)
    net-bridge.mjs      # in-sandbox loopback TCP/SSH bridge to host proxy
    test/
    package.json
  shared/               # shared sandbox runtime + process supervision for LSP/devtools (not auto-discovered)
    sandbox.ts          # sandbox launch/spawn/run, systemd scope wrapping, graceful termination
    process.ts          # pure systemd scope args, availability probe, SIGTERM->SIGKILL helper
    net.ts              # host allowlist proxy + generated hosts/proxy/ssh bridge plan
    ssh.ts              # pure SSH key/agent forwarding plan
    gh.ts               # pure host gh token discovery
    test/               # node --test suites for shared pure modules
    package.json        # "type": "module" + test script only; no "pi" field, so never auto-loaded
  lsp/                  # sandboxed multi-language LSP tool + /lsp command
  devtools/             # sandboxed git, checks, diagnostics, review/diff tools
  settings-menu/        # immersive categorized /config TUI menu (pi-tui SettingsList)
  pi-web -> separate git package in settings.json (cached under ignored agent/git/)

agent/bin/
  pi-sandbox            # bubblewrap wrapper for isolated pi runs
  pi-mcp-sandbox        # bubblewrap wrapper for stdio MCP servers
  pi-extensions-ci      # auto-discovers/validates every extension
```

Keep extension source here. Large projects with a service/NixOS module (like
`pi-web`) stay in their own repositories and are declared as git (or local)
packages in `agent/settings.json`; git packages are cached under ignored
`agent/git/`.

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
