# pi extensions

All pi extensions live here as small, self-contained directories. Pi auto-discovers
`agent/extensions/*.ts` and `agent/extensions/*/index.ts` (or a directory with a
`package.json` `pi.extensions` manifest), so no `settings.json` entry is needed.

## Layout

```text
agent/extensions/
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
    bwrap.ts            # safe env + bwrap argv builder (pure)
    test/
    package.json
  pi-web -> separate git package in settings.json (cached under ignored agent/git/)

agent/bin/
  pi-sandbox            # bubblewrap wrapper for isolated pi runs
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

## Runtime state

- `agent/memory/` stores persistent memory notes (`global.json` and one
  `project-*.json` per working directory). It is gitignored.
- `agent/context-manager.json`, `agent/pretty.json`, and `agent/sandbox.json`
  hold tunable plugin settings (tracked).
