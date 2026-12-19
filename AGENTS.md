# AGENTS.md

Guidance for coding agents working in `~/.pi` (repo `vx9k/pi-config`).

## What this repo is

This directory **is** the pi agent config dir: pi reads `agent/settings.json`,
auto-discovers extensions under `agent/extensions/`, and stores runtime state in
ignored paths under `agent/`. Changes to extensions/settings take effect after
`/reload` (or a restart). Extension code runs with full user permissions.

Layout:
- `agent/settings.json` — settings. The repo has no git packages; every
  feature lives under `agent/extensions/`.
- `agent/extensions/guard.ts` — blocks direct network bash tools (`curl`,
  `wget`, `nc`, …) and intercepts `!` commands when the sandbox is not in
  allowlist mode; in `network.mode: "allowlist"` the sandbox proxy is the
  boundary and the heuristic steps aside. Use `web_search`/`web_fetch` for web
  research.
- `agent/extensions/tools/` — efficient backends for pi's search tools:
  ripgrep behind `grep` (context lines, multiline, type filters, case modes,
  files/count output), fd behind `find` (types, extensions, depth, size/mtime,
  NUL-safe paths), eza behind `ls` (long listing, tree, git status), fzf for
  fuzzy path ranking. pi rejects duplicate tool names between extensions, so
  `sandbox` owns the `grep`/`find`/`ls` registrations and calls
  `grepBackend()`/`findBackend()`/`lsBackend()` first, falling back to
  `createGrepToolDefinition`/`createFindToolDefinition`/`createLsToolDefinition`.
  `read`/`edit`/`write`/`bash` stay built-in (pi's read handles image content
  blocks; bat adds nothing a model can use). Config: `agent/tools.json`;
  `/tools` reports the active backend. Pure modules: `grep.ts`, `find.ts`,
  `ls.ts`, `registry.ts`, `config.ts`, `backends.ts` (injected runner, so
  fallback paths are testable).
- `agent/extensions/context-manager/` — persistent memory (`memory` tool,
  `/memory`, `<memory>` system-prompt section), stale tool-result pruning via
  `turn_end` + `context_edit` drafts, and `/context`. Config:
  `agent/context-manager.json`; runtime notes in ignored `agent/memory/`.
- `agent/extensions/openrouter/` — OpenRouter request shaping for every
  `openrouter` request: provider routing, model fallbacks, plugins
  (`response-healing`, `context-compression`, raw `alignment`/`armor`), server
  tools, service tiers, app attribution, response caching, `session_id` pinning,
  and router-metadata telemetry via `before_provider_headers` /
  `before_provider_request` / `after_provider_response` /
  `provider_stream_event`. Config: `agent/openrouter.json`;
  `/openrouter [status|last|on|off|reload]`. Pure modules: `config.ts`,
  `plan.ts`. `plugins.contextCompressionAtPercent` (default 85) arms the
  compression plugin from `ctx.getContextUsage()`, the last line of defence above
  pi compaction. Crawl index + capability/refactor plan: `docs/openrouter/`.
- `agent/extensions/pretty/` — animated editor border/shimmer, titlebar
  spinner, full-height draggable split sidebar (live `write`/`edit` code +
  activity tracker) in fullscreen mode, and compact main-chat renderers for
  `write`/`edit` plus checks/diagnostics/review summaries.
  Config: `agent/pretty.json`.
- `agent/extensions/sandbox/` — deny-by-default permissions + platform process
  sandbox. Nothing outside a granted path is readable/writable: the workspace is
  granted by the folder-trust prompt (`project_trust`/session start), other
  paths by a per-path permission prompt, `/permissions allow`, or
  `agent/permissions-state.json`. Credential paths and root/home are refused.
  `bash` (tool + `!` via `user_bash`), `git`/`gh`, `checks`, search backends, and
  LSP run through the platform backend: bubblewrap on Linux, `sandbox-exec`
  (Seatbelt) on macOS, policy/WSL on Windows. Pure modules: `config.ts`,
  `guard.ts`, `bwrap.ts`, `seatbelt.ts`, `wsl.ts`. Config: `agent/sandbox.json`.
- `agent/extensions/platform/` — `platform` tool + `/platform` command: OS
  detection and platform-exclusive actions (clipboard, open/reveal, drives, WSL
  distributions). Fixed argv only, never a shell string. Pure module: `ops.ts`;
  config: `agent/platform.json`.
- `agent/extensions/shared/` — cross-extension runtime (not auto-discovered):
  `platform.ts` (pure OS detection, path semantics, PATH/PATHEXT resolution,
  shell argv, env allowlist), `runtime.ts` (fs-backed bindings: host platform,
  executable lookup, launch planning), `permissions.ts` (pure deny-by-default
  grant + folder-trust store), `sandbox.ts` (backend selection, path policy/masks,
  captured runs with timeout/abort/truncation, long-lived LSP spawns, exit
  cleanup, graceful termination and optional systemd user scopes), `process.ts`,
  `net.ts`, `ssh.ts`, `gh.ts`. Any new extension that executes commands or
  starts servers must route through `shared/sandbox.ts`.
- `agent/extensions/lsp/` — sandboxed multi-language LSP (`lsp` tool, `/lsp`
  command). Presets for C/C++/Rust/Zig/Python/JS-TS/CSS/HTML/Markdown/Bash/Nix;
  config overrides/additions in `agent/lsp.json`. Rust enables cargo
  build-scripts/proc-macros and mounts `~/.cargo`/`~/.rustup` read-only; Zig
  enables ZLS semantic tokens/snippets; C/C++ enables clang-tidy, `.clangd`
  config, detailed completion, IWYU header insertion, in-memory PCHs, and
  auto-detects `build/`/`builddir/compile_commands.json` for clangd. The tool
  covers diagnostics, hover, definitions, references, symbols, rename, code
  actions, formatting, completion, inlay hints and signature help. Pure modules: `config.ts`,
  `protocol.ts`, `text.ts`, `format.ts`; client/manager in `client.ts` /
  `manager.ts`; `/reload`/`session_shutdown` shut down all servers.
- `agent/extensions/devtools/` — sandboxed `git`, `gh`, `checks`,
  `diagnostics`, `review` tools; config in `agent/devtools.json`; pure
  parsers/config/tests. `git` covers status/diff/log/show/branches/add/unstage/
  commit (amend `--no-edit`, signing)/fetch/pull/push/checkout/tag/stash with
  validated refs/argv, plus `run`/`version`/`help` for the full installed CLI
  and on-demand docs. `gh` wraps auth status, repo/PR/issue/Actions actions,
  generic `api`, `run`/`help`/`version`
  passthrough for the full CLI, and `raw`; host auth (`GH_TOKEN`/`GITHUB_TOKEN`
  or host `gh auth token`) is injected only into that sandboxed process as
  `GH_TOKEN` (mount only `config.yml` when token is injected, never `hosts.yml`;
  default `gh.network: false`, enabled in this config). Version/auth probes are
  cached briefly; when `gh` is absent, `repo_view` falls back to `git remote`
  for the current repo and other actions fail with an install hint. Diagnostics
  calls the `lsp` tool via `ctx.executeTool` and parses check output; check
  detection covers package scripts (including nested monorepo packages with
  path-scoped ids and `cwd`), Cargo, Go, Swift, Maven/Gradle, Ruby, Zig, CMake,
  Meson, standalone Ninja, Makefile `all:`/`test:`/`check:` targets, pytest
  (`python` on Windows, `python3` elsewhere), .NET (`dotnet`), PowerShell Pester
  (Windows) and Nix flake. Checks stream progress, support
  bounded `concurrency` and `changed` package scoping, and mark missing
  executables; diagnostics parse JSON/SARIF/ESLint/LSP/Ruff
  automatically and accept configurable `diagnostics.patterns`; review includes
  size-capped untracked files and works without commits via the empty tree.
- `agent/extensions/settings-menu/` — `/config` and `/preferences` immersive TUI
  menu using `pi-tui` `SettingsList` (categories, submenus, search, mouse) with
  per-option explanations; writes `agent/*.json` via `withFileMutationQueue`.
  Do not register an extension command named `settings`; Pi reserves `/settings`
  as a built-in interactive command (conflict is skipped with an issue notice).
- `agent/extensions/web/` — OpenRouter-only `web_search`/`web_fetch` tools and
  `/web`. Each tool is one OpenRouter Responses API call with
  `openrouter:web_search` (+ `openrouter:datetime`) or `openrouter:web_fetch`;
  OpenRouter executes the tool server-side (native provider tools, Exa,
  Firecrawl, Parallel, Perplexity). Supports engine/mode selection, result and
  spend caps, domain filters, context size, freshness, citations, page
  extraction, and optional grounded answers. No gateway, no local page fetch,
  no separate credential: it borrows pi's OpenRouter auth per request. Config:
  `agent/web.json`; pure modules `config.ts`, `client.ts`, `format.ts`.
  `agent/skills/web-research/` is the matching research workflow skill.
- `agent/bin/pi-mcp-sandbox` — hardened bubblewrap wrapper for stdio MCP
  servers (workspace rw, private home/tmp, cleared env unless `--env`, optional
  network, secret masks, refuses `/`/`$HOME`). Curated MCP config in
  `agent/mcp.json`; OAuth tokens/logs ignored (`agent/mcp-auth.json`,
  `agent/mcp.log*`).
- `agent/bin/pi-extensions-ci.mjs` — cross-platform validator (Node) that
  discovers every extension: runs test/*.test.ts, checks bin scripts
  (`bash -n` + shellcheck when available, PowerShell parser for `.ps1`),
  `node --check`s `.mjs` modules, validates every tracked JSON file, loads all
  extensions via RPC, then typechecks (`tsconfig.json`) and lints
  (`eslint.config.mjs`) with the pinned toolchain from `agent/ci/`, auto-installed
  into ignored `agent/.cache/pi-extensions-ci/`. Resolves PATH/PATHEXT, wraps
  `.cmd` shims through `cmd.exe`, and uses junctions for the scratch root on
  Windows. `pi-extensions-ci` and `pi-extensions-ci.cmd` are thin shims. See
  "Validation workflow".
- `agent/bin/pi-sandbox` — whole-process sandbox wrapper for Linux/bubblewrap.
  `pi-sandbox.mjs`/`pi-sandbox.cmd` are the cross-platform entry points; on
  Windows they delegate into WSL (which runs the same Linux wrapper), and on
  macOS the launcher explains that only the per-tool Seatbelt sandbox is
  available. Root is read-only, `$HOME` is private, workspace + `~/.pi` are rw.
  Keep its bind paths in sync if settings/package locations change. Test on
  Linux with RPC and a pty smoke test (`pi-sandbox --mode rpc ...`).
- `agent/extensions/README.md` — extension layout conventions.
- `agent/skills/web-research/` — research workflow skill for the `web` tools.

## Security

`SECURITY.md` holds the threat model, the defence layers, the known
limitations and how to report vulnerabilities. Changes to `agent/sandbox.json`,
`agent/devtools.json`, `agent/mcp.json` or `agent/bin/*` are security changes:
keep SECURITY.md accurate when you make them.

## Never commit

`agent/auth.json`, `agent/models-store.json`, `agent/sessions/`,
`agent/memory/`, `agent/permissions-state.json`, `agent/tmp/`, `.env*`, keys,
`node_modules`, caches/logs. They are covered by
`.gitignore`; keep it that way. Do not paste secrets or local session content
into docs or tests.

## Extension conventions

- **Entry point:** auto-discovery uses `agent/extensions/*.ts` or
  `agent/extensions/<name>/index.ts`. Each plugin directory has a `package.json`
  with `"pi": { "extensions": ["./index.ts"] }` and a `test` script. No npm
  dependencies are needed; `@earendil-works/*` and `typebox` are host-provided.
- **Pure modules for tests:** keep logic that does not need pi imports in pure
  modules (`memory.ts`, `prune.ts`, `config.ts`, `animation.ts`, `format.ts`,
  `preview.ts`, `metrics.ts`, `guard.ts`, `bwrap.ts`, `seatbelt.ts`, `wsl.ts`,
  `shared/platform.ts`, `shared/permissions.ts`, `shared/process.ts`, platform
  `ops.ts`, LSP `protocol`/`format`/`text`, devtools `parsers`/`checks`/`git`,
  settings `menu.ts`, web `config`/`client`/`format`). Never import
  `@earendil-works/*` in these. Tests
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
- Optional `pretty.lockedIn` (`/lockedin` or `/pretty lockedin`) is a visual,
  data-driven turbo working animation: `metrics.ts` tracks `message_update`
  deltas + provider `usage.output` for live tok/s, sparkline samples, phase
  (`waiting`/`thinking`/`streaming`/`toolcall`/`tool`), active tool name/elapsed,
  escalating phrases (`lockInDegree`: <20/20/55+ tok/s → `LOCKED IN!` /
  `LOCKED THE HELL IN` / `LOCKED THE FUCK IN`), and adaptive tick ms via
  recursive `setTimeout` (so toggling takes effect next frame). Border shimmer
  phase advances with tok/s; pure helpers live in `animation.ts`
  (`lockedInIcon`, `turboWaveIntensity`), `metrics.ts`, and `format.ts`
  (`formatLockedInStatus`).
- Tool renderers are registered via `pi.registerToolRenderer(...)`; for
  `write`/`edit` they return compact rows unless `context.expanded` (ctrl+o) or
  `sidePanel.compactWriteEdit` is false. Live streaming code comes from
  `message_update` (`toolcall_start|delta|end`, `assistantMessageEvent.partial`)
  and is mirrored with `tool_call`/`tool_execution_*` events. No model tokens are
  used for the panel.
- Stage colour comes from `phases.ts`: `displayPhase()` collapses pi's stream
  phase plus the active tool name into `thinking | writing | reading | tool`
  (`toolPhase()` classifies tool names; `read`/`grep`/`find`/`ls` are reading,
  `write`/`edit` writing). `PHASE_COLORS` maps each stage to a theme colour
  (thinking → warning, writing → success, reading → accent); the editor's top
  border shows the lowercase label and the sidebar status shows `label · elapsed`.
  `phaseColors: false` reverts to one accent colour. Keep it pure and tested.
- The OpenRouter route line (sidebar footer + bottom-border marker) reads the
  shared bridge `shared/openrouter-route.ts` (`getRoute`/`onRouteChange`) that
  the `openrouter` extension publishes to; keep the bridge globalThis-symbol
  based so separate module graphs agree, and gate the line on
  `showRoute`. This is the only cross-extension UI dependency pretty has.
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

## Web gotchas

- Every request is one OpenRouter Responses call; the extension never fetches
  pages locally and has no gateway. Auth comes from
  `ctx.modelRegistry.getProviderAuth("openrouter")` per call; a missing model is
  resolved from `config.model` or the active OpenRouter model, else the tool
  fails with a clear error.
- `openrouter:web_search` takes `engine`, `mode`, `max_results`, `max_uses`,
  `max_total_results`, `search_context_size`, `max_characters`,
  `allowed_domains`/`excluded_domains`, `user_location`, and `x_search`.
  `openrouter:web_fetch` takes `engine`, `max_uses`, `max_content_tokens`,
  `allowed_domains`, and `blocked_domains`. Keep request bodies in `client.ts`
  pure and tested.
- Prefer `stop_server_tools_when` (step + `max_cost`) when `request.maxCostUsd`
  is set; otherwise send `max_tool_calls`. Both are top-level body fields.
- Responses are untrusted: validate `output` items (`openrouter:web_search`,
  `web_fetch_call`, `message` parts, `url_citation` annotations) with runtime
  guards, dedupe citations by URL, and wrap the rendered text in
  `<untrusted_web_content>`; escape closing tags.
- Tool `usage` should carry the OpenRouter `usage.cost` as the total so nested
  model/search spend appears in the footer and `/session`.
- `agent/web.json` is field-validated; `enabled`/`/web off` gate execution but
  tools stay registered. `/web status` must not print the API key.
- `web_fetch` defaults to the free first-party `openrouter` engine (Exa/Parallel
  charge roughly $1/1,000 fetches); `web_search` defaults to `auto` (native when
  available, else Exa). Search answers and citation snippets are truncated
  locally by `maxAnswerChars`/`snippetChars`, independently of the
  `max_content_tokens` server-side fetch cap.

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

- **Deny by default.** `createPathPolicy` starts with no user roots. The
  workspace is added only when `PermissionStore.folderAccess(workspace)` is set
  (folder trust); every other path needs a grant. `ensureAccess` asks through
  `policy.requestAccess` and re-checks afterwards. Do not bypass it by calling
  `realpath`/`access` directly in a tool.
- **Never widen the baseline.** Do not add `/`, drive roots, `$HOME`, or
  credential paths to `extraReadable`/`extraWritable`; `protectedSecretPaths`
  must keep refusing credentials even when a grant exists, and `isForbiddenRoot`
  refuses `/` and drive roots. `$HOME` is only grantable through the interactive
  trust prompt (pi is often started from home) and the prompt must keep warning
  that it exposes all personal files.
- **Windows path shapes.** Reject alternate data streams (`file.txt:ads`),
  reserved device names (`nul`, `com1`), and trailing dot/space aliases
  (`pathShapeError`). Compare paths with `isInsidePath`/`samePath` (case-aware)
  instead of `startsWith`.
- **Backends.** `prepareSandboxLaunch` selects bwrap/seatbelt/policy/WSL.
  Windows policy mode is advisory for child filesystem access: say so in status
  and errors instead of implying isolation. Windows tree kill is
  `taskkill /PID <pid> /T /F`; POSIX signals do not exist there.
- **Shell choice.** `shellFamily` on `PrepareSandboxLaunch`/`runSandboxed` forces
  a shell: `bash` requests Git Bash, the `powershell` tool requests PowerShell,
  and a configured `shellPath` only wins when its family matches. The
  `powershell` tool override must stay — pi's built-in version runs unsandboxed.
  pwsh detection needs `probeHostExecutable`: Windows Store aliases live behind
  an ACL-locked symlink that `existsSync` cannot stat.
- **Session trust propagation.** The sandbox extension registers its live
  runtime with `setActiveSandboxRuntime`; other extensions receive it from
  `createSandboxRuntime`/`prepareSandboxLaunch`, so a session-only trust applies
  to git/checks/LSP as well.
- Two layers on Linux (and inside WSL): `pi-sandbox` wraps the whole pi process
  (filesystem isolation, network shared for model providers); on every platform
  the `sandbox` extension isolates each bash call (no network by default,
  cleared env, masked secrets) and path-guards file tools. macOS has no
  whole-process wrapper, so the per-tool sandbox is the only OS-level layer
  there. Don't rely on only one layer.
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
  `~/.pi`), uses `--unshare-all` (no `--share-net` unless
  `network.mode: "host"` and a tool requests network), and masks deny paths
  that lie inside the workspace or any extra
  `bash.extraReadOnly`/`extraWritable` mount (`--ro-bind /dev/null` for files,
  `--tmpfs` for dirs).
- Network policy is `sandbox.json` `network` (`mode: host|allowlist|isolated`,
  `allowDomains`, `denyDomains`, `proxyPort`). In `allowlist` mode this config
  uses an isolated netns + loopback net-bridge (`sandbox/net-bridge.mjs`) to a
  host HTTP/CONNECT proxy (`shared/net.ts`) over a bind-mounted Unix socket;
  domain allow/deny + private-IP blocking live in
  `sandbox/network-policy.ts`. Proxy env vars, generated `ssh` wrapper and
  `GIT_SSH_COMMAND -o ProxyCommand` route git/gh/npm/pip/go/ssh; exact
  allowlisted domains are resolved into sandbox `/etc/hosts` with pinned
  nsswitch/resolv.conf (no in-sandbox DNS server needed). `bash.network` and
  devtools `network` flags only *request* network; mode decides enforcement.
  Keep `mode: "allowlist"` and `bash.network: true` in this config.
- SSH signing/agent forwarding is opt-in via `ssh` in `agent/sandbox.json`
  (`enabled`, `keyDir`, `forwardAgent`, optional `agentSocket`,
  `bypassSystemConfig`). When enabled, `shared/ssh.ts` binds the key dir and
  host agent socket read-only, sets `SSH_AUTH_SOCK`, sets
  `GIT_SSH_COMMAND="ssh -F <user config|/dev/null> -o BatchMode=yes"`, and
  masks the host `ssh_config` target (Nix store root-owned files appear as
  overflow uid in the user namespace). Keep it enabled in this config so
  sandboxed git commits are SSH-signed and pushes work.
- The sandbox home is a private tmpfs, so `prepareSandboxLaunch` mounts the host
  git config read-only (`~/.gitconfig` and `$XDG_CONFIG_HOME/git`, default
  `~/.config/git`) in addition to the SSH key dir. Without those mounts git
  sees no `user.*`/`gpg.*`/`commit.gpgsign` settings and silently creates
  unsigned commits even when the host config enables signing.
- Because the inner bash sandbox hides `$HOME` and has no network, `nix run`
  pre-commit hooks fail through the bash tool; SSH-signed git commits work
  when `ssh.enabled` is true and the host agent holds the passphrase-protected
  key.
- systemd user scopes are used opportunistically: the probe requires a real
  `XDG_RUNTIME_DIR` (not `/tmp/pi-runtime` inside `pi-sandbox`) plus
  `systemd-run`/`systemctl` and a user manager socket/session bus. Inside
  `pi-sandbox` or the inner bash sandbox it falls back to direct bwrap (which
  still cleans up the process group via SIGTERM->SIGKILL and the exit hook).
  `bwrap` args include `--new-session`; `/sandbox status` reports the effective
  backend and limits.
- Minimal root binds: `/etc`, `/usr`, `/bin`, `/lib*`, `/sbin`, `/sys`, plus
  optional distro roots (`/nix`, `/run/current-system`, `/run/wrappers`,
  `/run/systemd/resolve`, `/run/nscd`) only when they exist; minimal `/dev`,
  private `/tmp`, `/var/tmp`, `/dev/shm`, private tmpfs `$HOME`. PATH/SHELL for
  the scripts and the bash sandbox are built from existing host directories, so
  nothing assumes NixOS or a particular distro layout. Do not go back to
  `--ro-bind / /` (it exposes host `/root`, `/var`, sockets, etc.). If a new
  host service/socket is needed, bind its narrow path explicitly.
- If the workspace is `$HOME` or `/`, the script refuses rather than exposing
  the whole home directory. Use `PI_SANDBOX_WORKSPACE` or `cd` into a project.
- Extra mounts: `PI_SANDBOX_RO` / `PI_SANDBOX_RW` (colon-separated, `~` expands);
  extra env forwarding: `PI_SANDBOX_ENV` (colon-separated variable names). Any
  read-write mount (including `PI_SANDBOX_RW`, `PI_CODING_AGENT_DIR`, and
  `pi-mcp-sandbox --rw`/`MCP_SANDBOX_RW`) that resolves to `/` or `$HOME` is
  refused the same way as the workspace.
- `~/.pi` (including auth files) is mounted rw because pi itself needs it; this
  is a documented limitation vs. managed sandboxes that proxy credentials.

## Validation workflow

```bash
# validate every current and future extension automatically (any OS)
cd ~/.pi
node agent/bin/pi-extensions-ci.mjs            # tests, scripts, JSON, RPC load, tsc, eslint
node agent/bin/pi-extensions-ci.mjs --offline  # same, but never runs npm (cached toolchain)
```

The CI must end with `0 failure(s)` before any commit. `--no-static` exists for
quick test-only loops and prints `SKIPPED`; never commit on a skipped run.

### Static analysis: maximal on purpose

This repo is maintained by coding agents, so the compiler and linter are the
cheapest feedback loop available: a precise error at the exact line beats a
runtime surprise or a long fix/retry loop. Both are therefore set to their
strictest form. **Fix the code, never relax a flag or rule** to make an error go
away.

- `tsconfig.json` (repo root) is the single source of truth: `strict` plus
  `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
  `noPropertyAccessFromIndexSignature`, `noImplicitOverride`,
  `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noUnused*`,
  `verbatimModuleSyntax`, `erasableSyntaxOnly`, … (`skipLibCheck` only because
  pi's own published `.d.ts` fail lib checking).
- `eslint.config.mjs` (repo root): `eslint:recommended` +
  typescript-eslint `strictTypeChecked` + `stylisticTypeChecked` + eslint-comments.
  Unused or undescribed disables are errors. The only allowed escape is
  `// eslint-disable-next-line <rule> -- <reason>` for a genuinely intentional
  pattern (e.g. the ANSI `\x1b` regex in `devtools/parsers.ts`).
- Toolchain: `agent/ci/package.json` + lockfile pin TypeScript, ESLint,
  `@types/node`, typebox and `@earendil-works/*` **at the running pi version**.
  The CI installs it with `npm ci --ignore-scripts` into ignored
  `agent/.cache/pi-extensions-ci/` (reinstalled when the lockfile hash
  changes) and fails if `pi --version` differs from the pin. After a pi
  upgrade: bump the four `@earendil-works/*` pins, run
  `npm install --package-lock-only --ignore-scripts` in `agent/ci`, re-run CI,
  fix new errors.
- The repo has no `node_modules`; tsc/eslint run from a scratch root that
  symlinks `node_modules` and `agent/` side by side (hence `preserveSymlinks`).
  `agent/extensions/package.json` (`"type": "module"`, no `pi` field) makes
  top-level files like `guard.ts` ES modules for `verbatimModuleSyntax`.

Idioms these settings require (keep them; don't "simplify" them away):

- Index access is `T | undefined`: use `arr.at(-1)`, `for (const [i, x] of
  arr.entries())`, `const [first] = arr; if (first) …`, `str.charAt(i)`, or
  `?? fallback`. Non-null assertions (`!`) are lint errors. Regex groups:
  `/re/.exec(s)?.[1]`, or a small `group(match, i)` helper returning `""`
  (see `devtools/parsers.ts`).
- Index-signature records (`Record<string, unknown>`, `process.env`) use
  bracket access: `env["HOME"]`, `args["path"]`.
- Optional properties: an *input* bag whose consumers handle `undefined`
  declares `x?: T | undefined`; an object spread over defaults gets a
  conditional spread `...(x !== undefined ? { x } : {})`.
- `StringEnum` (pi-schema) inside a typebox `Type.Object` widens to `unknown` in
  `Static<>`; narrow the param once at the top of `execute`
  (`const action = params.action as string;`).
- Untrusted runtime data (LSP servers, session files, model args) gets its
  nullability in the cast (`as Foo | null`) or a runtime guard
  (`isLspTextEdit`, `usageCostTotal`, `scalarText`) so checks stay meaningful.
- `a || b` on strings/booleans intentionally treats `""`/`false` as missing;
  use `??` for nullable objects and numbers.
- Async: no `async` without `await`. Return `Promise.resolve(x)` /
  `Promise.reject(new Error(…))` from functions that must return a promise;
  pi event handlers (`pi.on`) may be synchronous. Ignore a rejection with
  `.catch(() => undefined)` and a comment.
- Tests: `assert.equal(x?.y, v)` narrows `x` for the following lines
  (`asserts actual is T`), and `assert.ok(x)` narrows explicitly; prefer those
  to `!`.

Smoke-test extension loading/commands without a model call:

```bash
cd ~/.pi
printf '{"id":"1","type":"get_commands"}\n' | timeout 12 pi --mode rpc --no-session --offline
```

Interactive TUI smoke test in a pty (no LLM call):

```bash
TERM=xterm-256color timeout 4 script -qec "stty cols 140 rows 30; pi --offline --no-session" /tmp/pi-tui.log
```
