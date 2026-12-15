# AGENTS.md

Guidance for coding agents working in `~/.pi` (repo `vx9k/pi-config`).

## What this repo is

This directory **is** the pi agent config dir: pi reads `agent/settings.json`,
auto-discovers extensions under `agent/extensions/`, and stores runtime state in
ignored paths under `agent/`. Changes to extensions/settings take effect after
`/reload` (or a restart). Extension code runs with full user permissions.

Layout:
- `agent/settings.json` — settings; `packages: ["git:github.com/vx9k/pi-web"]`
  loads the separate pi-web repo as a git package. Pi caches it under ignored
  `agent/git/`; no local checkout is required.
- `agent/extensions/guard.ts` — blocks direct network bash tools (`curl`,
  `wget`, `nc`, …) and intercepts `!` commands; use
  `web_search`/`web_fetch` instead.
- `agent/extensions/context-manager/` — persistent memory (`memory` tool,
  `/memory`, `<memory>` system-prompt section), stale tool-result pruning via
  `turn_end` + `context_edit` drafts, and `/context`. Config:
  `agent/context-manager.json`; runtime notes in ignored `agent/memory/`.
- `agent/extensions/pretty/` — animated editor border/shimmer, titlebar
  spinner, full-height draggable split sidebar (live `write`/`edit` code +
  activity tracker) in fullscreen mode, and compact main-chat tool renderers.
  Config: `agent/pretty.json`.
- `agent/extensions/sandbox/` — per-tool sandbox: overrides `bash` (tool +
  `!` commands via `user_bash`) to run in a network-isolated bubblewrap sandbox
  with cleared env + masked secrets, and path-guards
  `read`/`write`/`edit`/`ls`/`grep`/`find` to workspace/readable roots while
  denying `~/.pi` credentials/sessions. Pure modules: `config.ts`, `guard.ts`,
  `bwrap.ts`. Config: `agent/sandbox.json`.
- `agent/extensions/shared/sandbox.ts` — shared runtime for all process-spawning
  extensions: loads `sandbox.json`, builds path policy/masks, finds bwrap,
  builds command sandbox args, runs captured commands with timeout/abort/output
  truncation, and spawns long-lived sandboxed processes (LSP). Any new extension
  that executes commands or starts servers should route through this.
- `agent/extensions/lsp/` — sandboxed multi-language LSP (`lsp` tool, `/lsp`
  command). Presets for C/C++/Rust/Python/JS-TS/CSS/HTML/Markdown/Bash/Nix;
  config overrides/additions in `agent/lsp.json`. Pure modules: `config.ts`,
  `protocol.ts`, `text.ts`, `format.ts`; client/manager in `client.ts` /
  `manager.ts`; `/reload`/`session_shutdown` shut down all servers.
- `agent/extensions/devtools/` — sandboxed `git`, `checks`, `diagnostics`,
  `review` tools; config in `agent/devtools.json`; pure parsers/config/tests.
  Diagnostics calls the `lsp` tool via `ctx.executeTool` and parses check
  output; check detection covers package scripts, Cargo, pytest, Nix flake and
  Makefile check targets.
- `agent/extensions/settings-menu/` — `/config` and `/preferences` immersive TUI
  menu using `pi-tui` `SettingsList` (categories, submenus, search, mouse) with
  per-option explanations; writes `agent/*.json` via `withFileMutationQueue`.
  Do not register an extension command named `settings`; Pi reserves `/settings`
  as a built-in interactive command (conflict is skipped with an issue notice).
- `agent/bin/pi-mcp-sandbox` — hardened bubblewrap wrapper for stdio MCP
  servers (workspace rw, private home/tmp, cleared env unless `--env`, optional
  network, secret masks, refuses `/`/`$HOME`). Curated MCP config in
  `agent/mcp.json`; OAuth tokens/logs ignored (`agent/mcp-auth.json`,
  `agent/mcp.log*`).
- `agent/bin/pi-extensions-ci` — auto-discovers and validates **all** current
  and future extensions: runs test/*.test.ts, checks bin scripts, validates JSON
  configs, loads all extensions via RPC, optional typecheck when
  `PI_TYPECHECK_NODE_MODULES` is set.
- `agent/bin/pi-sandbox` — bubblewrap wrapper that runs all of pi (tools and
  extensions) inside a filesystem sandbox. Root is read-only, `$HOME` is a
  private tmpfs, workspace + `~/.pi` are rw. Keep its bind paths in sync if
  settings/package locations change. Test with RPC and a pty smoke test
  (`pi-sandbox --mode rpc ...`).
- `agent/extensions/README.md` — extension layout conventions.
- Related repos: `github.com/vx9k/pi-web` (gateway + extension + NixOS
  module/flake), `~/.nixos` (deploys `services.pi-web` and references the
  pi-web flake input).

## Never commit

`agent/auth.json`, `agent/models-store.json`, `agent/sessions/`,
`agent/memory/`, `.env*`, keys, `node_modules`, caches/logs. They are covered by
`.gitignore`; keep it that way. Do not paste secrets or local session content
into docs or tests.

## Extension conventions

- **Entry point:** auto-discovery uses `agent/extensions/*.ts` or
  `agent/extensions/<name>/index.ts`. Each plugin directory has a `package.json`
  with `"pi": { "extensions": ["./index.ts"] }` and a `test` script. No npm
  dependencies are needed; `@earendil-works/*` and `typebox` are host-provided.
- **Pure modules for tests:** keep logic that does not need pi imports in pure
  modules (`memory.ts`, `prune.ts`, `config.ts`, `animation.ts`, `format.ts`,
  `preview.ts`, `guard.ts`, `bwrap.ts`, `shared/sandbox.ts`, LSP `protocol`/
  `format`/`text`, devtools `parsers`/`checks`/`git`, settings `menu.ts`). Tests
  use `node --test test/*.test.ts` (Node 22+ native TS). Every extension must
  have tests and is picked up automatically by `agent/bin/pi-extensions-ci`.
- **Host APIs:** pi 1.10.0 exposes only `@earendil-works/pi-coding-agent`,
  `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`,
  `@earendil-works/pi-tui`, and `typebox` to extensions (chord/pi-telemetry/
  pi-durable are not in the runtime module map). Use the exposed APIs
  (`withFileMutationQueue`, `getAgentDir`, `getSettingsListTheme`, pi-tui
  `SettingsList`/`Container`/`Text`, etc.) and the shared sandbox runtime for
  all process execution.
- **Config:** optional JSON in the agent dir loaded via `getAgentDir()` (never
  hardcode `~/.pi/agent`). `config.ts` pattern: defaults + field-by-field
  validation/fallback on missing/malformed files.
- **Runtime state:** use `getAgentDir()`-relative paths, add any new runtime
  directory to `.gitignore`. Don't add new tracked secrets/state.
- **pi API docs:** installed docs live in `$PI_PACKAGE_DIR/docs` (especially
  `extensions.md`, `tui.md`, `compaction.md`, `session-format.md`).

## TUI gotchas (`pretty`)

- `pretty` owns `ctx.ui.setEditorComponent()`. Only one editor component can be
  active; if adding another TUI extension, coordinate rather than silently
  overwriting. Preserve `CustomEditor` behavior for keys/autocomplete/IME.
- The side panel is a true fullscreen split: `installSplit()` wraps
  `(tui as ViewportTUI).layoutRoot` in a `SplitHStack` (subclass of pi-tui
  `HStack`) with `[originalRoot, divider, sidebar]` using `isViewportTUI(tui)`.
  Always restore `originalRoot` via `teardownSplit()` on `/pretty off`, reload,
  and `session_shutdown`; otherwise a reload wraps the old wrapper. Hidden
  entries use `visible: (vp) => vp.width >= minTerminalWidth`. The divider is
  `DIVIDER_WIDTH = 3` columns (centered `│`, hover accent + drag capture); mouse
  handling uses `event.screenX` + `event.x` grab offset to resize and writes
  width back to `agent/pretty.json` on release. Sidebar components render using
  `tui.terminal.rows`, keep every line within width (`visibleWidth`/
  `truncateToWidth`), and handle wheel scrolling via `sidebarScrollStart` /
  `sidebarScrollMax` (set `undefined` to auto tail-follow while streaming).
- `hydrateFromSession(ctx)` scans `sessionManager.getBranch()` on `session_start`
  and `session_tree` to populate `codePreview`, `recentFiles`, and recent
  activities from the latest write/edit tool calls/results; without it the panel
  starts empty after `/reload`. Keep this in sync with the live `message_update`
  stream handling.
- Regular (non-fullscreen) mode has no split sidebar; only apply the root wrap
  when `isViewportTUI(tui)` is true.
- Tool renderers are registered via `pi.registerToolRenderer(...)`; for
  `write`/`edit` they return compact rows unless `context.expanded` (ctrl+o) or
  `sidePanel.compactWriteEdit` is false. Live streaming code comes from
  `message_update` (`toolcall_start|delta|end`, `assistantMessageEvent.partial`)
  and is mirrored with `tool_call`/`tool_execution_*` events. No model tokens are
  used for the panel.
- `/pretty` status/commands report `width` from the live `sidebarWidth`, not the
  config file; config has no `height` field (the sidebar is full-height).
- Session cost in the bottom border is summed from entry/assistant/toolResult/
  compaction/branch-summary usage (`getSessionCost`) and cached by `leafId`;
  invalidate `costCacheValid` on session/tree changes.
- Timers (shimmer/spinner) run only while working; always clear on
  `agent_settled`, `/pretty off`, and `session_shutdown`.
- Keep label/code helpers pure and tested in `preview.ts`/`format.ts`.

## Context-manager gotchas

- Memory is injected by mutating `event.systemPromptOptions.sections.memory` in
  `before_agent_start`; delete it when empty/disabled.
- Pruning happens at `turn_end` when `ctx.getContextUsage()` crosses
  `prune.atPercent`: return `context_edit` drafts with placeholder content
  (preserve tool-call/result pairing), keep recent results, skip already-edited
  targets. Allowed boundary drafts are validated by pi.
- File writes in tool/command handlers use `withFileMutationQueue(path, …)`.

## LSP / devtools / settings-menu gotchas

- LSP servers are spawned via `shared/sandbox.ts` (`spawnSandboxedProcess`) and
  default to `sandbox: true`, `network: false`. Path actions validate with the
  sandbox policy and restrict LSP files to the workspace; `rename`/`format`
  edits go through `withFileMutationQueue`; server-initiated edits are rejected.
- LSP client must respond to server requests (`workspace/configuration`,
  `workspace/workspaceFolders`, `workspace/applyEdit`, `window/*`) and normalize
  diagnostics on `textDocument/publishDiagnostics`; shutdown on
  `session_shutdown` and `/reload`.
- devtools git path validation uses `resolveWritableDir` so symlink/dangling
  escapes and denied paths are blocked; reject option-like refs/paths and
  pathspec magic; `git.network`/`checks.network` default false. Review secret
  patterns are heuristic only.
- `settings-menu` uses `SettingsList`’s own mouse support; adjust `event.y` by
  the header row count before delegating `handleMouse`; render lines within
  width; save via `withFileMutationQueue` and deep-merge into the latest file.

## Sandbox gotchas

- Two layers: `pi-sandbox` wraps the whole pi process (filesystem isolation,
  network shared for model providers); the `sandbox` extension isolates each
  bash call (no network by default, cleared env, masked secrets) and
  path-guards file tools. Don't rely on only one layer.
- `pi-sandbox` relies on unprivileged user namespaces and `bwrap`; it keeps
  network shared because pi needs provider APIs. It uses `--clearenv` plus an
  explicit env allowlist (never inherit host secrets), `--unshare-all
  --unshare-user --share-net`, `--cap-drop ALL`, `--die-with-parent`, and
  `--new-session`. It intentionally does **not** pass `--disable-userns` so the
  `sandbox` extension's nested bash sandbox can create its own user namespace
  (that inner sandbox does pass `--disable-userns`).
- `sandbox` extension: file-tool overrides must validate paths before access
  and resolve symlinks (including dangling write targets) so escapes are
  blocked; respect `config.enabled`/`files.enabled`/`bash.enabled` by falling
  back to unguarded behavior when disabled. Bash fails closed if `bwrap` is
  missing. Keep path/symlink/env/bwrap tests in `test/*.test.ts`.
- Inner bash sandbox mounts only the workspace rw at its real path (no
  `~/.pi`, no `/run/pi-web`), uses `--unshare-all` (no `--share-net` unless
  `bash.network: true`), and masks deny paths that lie inside the workspace or
  any extra `bash.extraReadOnly`/`extraWritable` mount (`--ro-bind /dev/null`
  for files, `--tmpfs` for dirs).
- Because the inner bash sandbox hides `$HOME` and has no network, SSH-signed
  git commits and `nix run` pre-commit hooks fail when run through the bash
  tool; commit from a host shell (or accept an unsigned commit deliberately).
- Minimal root binds: `/nix`, `/etc`, `/run/current-system`, `/run/wrappers`,
  optional `/run/systemd/resolve`, `/run/nscd`, `/run/pi-web`, `/sys`, `/bin`,
  `/usr`, `/lib64`; minimal `/dev`, private `/tmp`, `/var/tmp`, `/dev/shm`,
  private tmpfs `$HOME`. Do not go back to `--ro-bind / /` (it exposes host
  `/root`, `/var`, sockets, etc.). If a new host service/socket is needed, bind
  its narrow path explicitly (e.g. `/run/pi-web`).
- If the workspace is `$HOME` or `/`, the script refuses rather than exposing
  the whole home directory. Use `PI_SANDBOX_WORKSPACE` or `cd` into a project.
- Extra mounts: `PI_SANDBOX_RO` / `PI_SANDBOX_RW` (colon-separated, `~` expands);
  extra env forwarding: `PI_SANDBOX_ENV` (colon-separated variable names).
- `~/.pi` (including auth files) is mounted rw because pi itself needs it; this
  is a documented limitation vs. managed sandboxes that proxy credentials.

## Validation workflow

```bash
# validate every current and future extension automatically
cd ~/.pi
agent/bin/pi-extensions-ci

# strict typecheck without committing node_modules (node_modules is ignored)
# point PI_TYPECHECK_NODE_MODULES at a directory with pi types, e.g.
# PI_TYPECHECK_NODE_MODULES=/path/to/node_modules agent/bin/pi-extensions-ci
```

Smoke-test extension loading/commands without a model call:

```bash
cd ~/.pi
printf '{"id":"1","type":"get_commands"}\n' | timeout 12 pi --mode rpc --no-session --offline
```

Interactive TUI smoke test in a pty (no LLM call):

```bash
TERM=xterm-256color timeout 4 script -qec "stty cols 140 rows 30; pi --offline --no-session" /tmp/pi-tui.log
```

pi-web is validated separately in its repo (`github.com/vx9k/pi-web`; `nix flake
check`, gateway and extension test suites). Keep its README/package manifest in
sync with how pi-config declares the package.
