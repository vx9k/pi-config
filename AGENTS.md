# AGENTS.md

Guidance for coding agents working in `~/.pi` (repo `vx9k/pi-config`).

## What this repo is

Pi agent config dir (`getAgentDir()`): reads `agent/settings.json`, auto-discovers
extensions under `agent/extensions/`, and keeps runtime state in gitignored
paths under `agent/`. Changes require `/reload` or restart; extensions run with
full user permissions.

Core layout:

- `agent/settings.json` — settings (disables `builtin:mcp` via `extensions: ["-builtin:mcp"]`).
- `agent/extensions/guard.ts` — blocks direct network CLIs (`curl`, `wget`, `nc`, …) and `!` commands outside sandbox `network.mode: "allowlist"`.
- `agent/extensions/tools/` — `rg`/`fd`/`eza`/`fzf` backends (`grep.ts`, `find.ts`, `ls.ts`, `registry.ts`, `config.ts`, `backends.ts`); `sandbox` owns `grep`/`find`/`ls` registration with built-in fallbacks. Config: `agent/tools.json`.
- `agent/extensions/context-manager/` — memory injection, epoch-batched pruning (`mask.ts`), dynamic `autoCompact` (`compaction.ts`), hidden checkpoints before `ctx.compact()`, `/stats` (`/context`). Config: `agent/context-manager.json`; runtime data in ignored `agent/memory/`.
- `agent/extensions/openrouter/` — request shaping, sticky `session_id`, provider cache hints, role/effort routing, and telemetry hooks (`config.ts`, `plan.ts`). Config: `agent/openrouter.json`.
- `agent/extensions/tdd/` — 4:1 TDD state machine (`state.ts`), added-line anti-cheat scanner (`scan.ts`), and test-hash lock (`lock.ts`).
- `agent/extensions/pretty/` — TUI editor, fullscreen split sidebar, compact tool renderers, phase-driven spinner/status. Config: `agent/pretty.json`.
- `agent/extensions/sandbox/` — deny-by-default permissions + host-toolchain passthrough (`toolchains` config) + `bwrap`/Seatbelt/WSL process sandbox (`config.ts`, `guard.ts`, `bwrap.ts`, `seatbelt.ts`, `wsl.ts`). Config: `agent/sandbox.json`; persistent home/caches in ignored `agent/sandbox/`.
- `agent/extensions/platform/` — fixed-argv OS actions (`ops.ts`). Config: `agent/platform.json`.
- `agent/extensions/shared/` — cross-extension runtime (`platform.ts`, `runtime.ts`, `permissions.ts`, `sandbox.ts`, `toolchains.ts`, `process.ts`, `net.ts`, `ssh.ts`, `gh.ts`, `highlight.ts`) plus `globalThis`-symbol UI/status bridges (`bridge.ts`, `openrouter-route.ts`, `compaction-status.ts`, `tdd-status.ts`). Route all subprocesses/servers through `shared/sandbox.ts`.
  pi loads each extension with `moduleCache: false`, so **every extension gets its own copy of the `shared/` modules**: cross-extension state must live in a `Symbol.for("pi.<domain>.<name>")` `globalThis` slot (e.g. `pi.sandbox.active-runtime`), never in a module-level `let`.
- `agent/extensions/mcp/` — dual-mode MCP client (`2026-07-28` stateless discovery with `2025-11-25` fallback), OAuth (`oauth.ts`), spill/caps, pending namespace for deferred/codemode servers while connecting (`registerPendingNamespace`), auto-activation of `tool_search`/`codemode` for those exposures, `/mcp selftest`. Config: `agent/mcp-client.json` (servers in `mcp.json`).
- `agent/extensions/lsp/` — sandboxed multi-language LSP (`client.ts`, `manager.ts`, `diagnostics.ts`, `documents.ts`, `pull.ts`, `calls.ts`, `config.ts`, `protocol.ts`, `text.ts`, `format.ts`). Config: `agent/lsp.json`.
- `agent/extensions/devtools/` — sandboxed `git`, `gh`, `checks`, `diagnostics`, `review`. Config: `agent/devtools.json`.
- `agent/extensions/settings-menu/` — `/config` and `/preferences` (`SettingsList`; never register `/settings`).
- `agent/extensions/web/` — OpenRouter Responses `web_search`/`web_fetch` + `/web` (`config.ts`, `client.ts`, `format.ts`). Config: `agent/web.json`; skill: `agent/skills/web-research/`.
- `agent/bin/` — `pi-mcp-sandbox`, `pi-sandbox` (`pi-sandbox.mjs`/`pi-sandbox.cmd`), `pi-extensions-ci.mjs` + shims.

## AskUserQuestion policy

`ask_user_question` (devtools) pauses a turn for structured clarification. It is
model-initiated: the agent decides to call the tool, the user never runs a
command for it.

**Call it when:**

- Two or more mutually incompatible architectures or APIs exist and the
  trade-off is real, not resolvable by reading the repo or running tests.
- Scope is destructive or irreversible: schema migrations, dropped
  compatibility, public contract changes.
- A security, auth or sandbox trade-off needs an explicit user preference.

The answer becomes the confirmed direction, so only ask where guessing would be
costly to undo.

**Do not call it when:**

- Performing routine edits, formatting, refactors, or a 4:1 TDD red/green loop
  that verifies itself.
- Making reversible local choices already settled by codebase conventions.
- Asking trivial yes/no confirmations answerable from the repo or tests.

**Budget:** at most one call per turn. Within a call, questions are charged
against a cost budget of 5: a single-select costs 1, a multi-select costs 2
(it loops through a toggle view and a confirm). A batch over budget is rejected
with the cost in the error, so split it across turns instead of cramming. Ask
the one lead question first; batch only questions that are independent, since
cancelling any step discards the rest of the batch. Proceed on the confirmed
direction after an answer instead of chaining modals.
`unsupported`, `cancelled` and `timeout` are hard stops: present the options as
plain assistant text and continue, never retry the tool.

## Security & rewrite invariants

- `SECURITY.md` is the threat model; update it whenever `sandbox.json`, `devtools.json`, `mcp.json`, or `agent/bin/*` changes.
- Never commit `agent/auth.json`, `agent/models-store.json`, `agent/sessions/`, `agent/memory/`, `agent/permissions-state.json`, `agent/tmp/`, `.env*`, keys, `node_modules`, caches, or logs.
- **Refactor vs. behavior:** Separate mechanical refactors from contract/schema changes; checkpoint before multi-file rewrites and report rollback/lock impacts.
- **Cache invariance:** Keep prompt/section ordering deterministic; never inject timestamps, PIDs, random IDs, or unsorted maps into prefix layers.

## Extension conventions

- Entry points: `agent/extensions/*.ts` or `agent/extensions/<name>/index.ts` with `"pi": { "extensions": ["./index.ts"] }` in `package.json`.
- Keep pure modules free of `@earendil-works/*` imports; test with `node --test test/*.test.ts`.
- Host APIs (pi 1.11.0): `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-tui`, `typebox`. Use `getAgentDir()` and `withFileMutationQueue`.
- Reference docs live in `$PI_PACKAGE_DIR/docs` (`extensions.md`, `tui.md`, `compaction.md`, `session-format.md`).

## Extension gotchas

- **`highlight`:** pi's `highlightCode` already paints with the active theme (`buildCliHighlightTheme`), so never re-map classes to a palette — cache and block-batch it instead: highlight the **whole** block once (line-by-line breaks multiline constructs) and key the `globalThis` cache on `(generation, theme name, lang, maxWidth, sha256)`. `onThemeChange` is not exported, so the `Theme` **instance** identity bumps the generation.
- **`pretty` diff lines:** paint the `+`/`-` run as a block, then splice inverse over the _visible-column_ ranges of the changed spans (`inline-emphasis.ts` + pi-tui `sliceByColumn`). Never slice painted ANSI by character offset, and never re-highlight per segment — cli-highlight output is fg-only (`\x1b[39m`), which is why the inverse survives.
- **`pretty`:** Own editor coordination; restore `originalRoot` on `/pretty off`, reload, and shutdown; `hydrateFromSession` on `session_start`/`session_tree`; `globalThis`-symbol `openrouter-route.ts` bridge; clear timers on `agent_settled` and shutdown; keep all rows within `visibleWidth`/truncate limits.
- **`context-manager`:** Delete empty/disabled `memory` section in `before_agent_start`; `autoCompact` (`off|auto|aggressive|conservative`) is the only user compaction knob (`compaction.reserveTokens: 0` fallback); epoch-batched `mask.ts` at `turn_end`; hidden checkpoint before `ctx.compact()` with circuit breaker; publish status via `shared/compaction-status.ts`.
- **`tdd`:** 4:1 workflow; `scan.ts` checks added/changed lines only (zero suppressions/escapes/test-skips/config weakening); `lock.ts` pins test hashes and blocks mutating bash; `/tdd allow-config-edit` is human-only, one-shot, time-boxed; publish via `shared/tdd-status.ts`.
- **`web`:** OpenRouter Responses only; validate untrusted output and escape `</untrusted_web_content>`; never log API keys; charge `usage.cost`.
- **`lsp` / `devtools` / `settings-menu`:** Workspace-scoped sandboxed LSP (`network: false`, reject server-initiated edits); `resolveWritableDir` + ref/pathspec validation in `git`; header-adjusted `handleMouse` + `withFileMutationQueue` deep-merge in `settings-menu`.
- **`sandbox`:** Deny-by-default path policy (never widen `/`, drive roots, `$HOME`, or protected secrets); adopts pi's saved `trust.json` decision once instead of prompting twice; process-wide `Symbol.for` slots for anything the extension copies must agree on (`pi.sandbox.active-runtime`, `pi.sandbox.net-proxy` incl. its socket dir keyed by uid+pid, `pi.sandbox.scope-counter`); Windows ADS/device/case checks + `taskkill /PID <pid> /T /F`; dual-layer Linux isolation (`pi-sandbox` keeps userns for inner `bwrap` `--disable-userns`); `network.mode: "allowlist"` netns bridge; read-only git/SSH mounts for signed commits; fail closed when `bwrap` is missing.
- **`sandbox` toolchains:** `toolchains.enabled` mounts existing host toolchain trees (`~/.rustup`, `~/.nvm`, `~/.pyenv`, …) **read-only, process-sandbox-only** (never file-tool grants); install-target bin dirs (`~/.cargo/bin`, `~/.local/bin`, `~/go/bin`) mount under `/run/pi-toolchains/*` so sandbox installs still work; `toolchains.home` selects the home: `"session"` = `<tmpdir>/pi/sandbox-<pid>-<rand>` (`mkdtemp` 0700, deleted on quit, stale dirs pruned by pid), `"persistent"` = `agent/sandbox/home`, `"off"` = per-command tmpfs — never bind the real `$HOME`. The shared session dir lives in the `Symbol.for("pi.sandbox.session-home")` slot because each extension copy would otherwise create its own. The bash/powershell wrappers call `refreshRuntime` **before** the disabled fallback, otherwise a mid-session `bash.enabled` edit reaches the sandbox path and throws "shell sandbox is disabled". `/sandbox on|off|toggle` is session-only; config `enabled` is durable. Linked git worktrees (`git worktree add`) mount the common `.git` directory read-write (read-only for a read-only workspace) via `linkedWorktreeCommonDir`, and `agent/bin/pi-sandbox` applies the same rule, otherwise git inside a worktree cannot see objects/refs/hooks. `toolchains.extraReadOnly`/`extraEnv` are explicit opt-ins for user libraries (`PYTHONPATH`, …); never auto-add credential paths.

## Validation workflow

```bash
cd ~/.pi
node agent/bin/pi-extensions-ci.mjs            # must end with 0 failure(s)
node agent/bin/pi-extensions-ci.mjs --offline
```

Never commit on `--no-static` (`SKIPPED`). Static checks are maximal (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `erasableSyntaxOnly`, `strictTypeChecked`, `stylisticTypeChecked`, `eslint-comments`): fix code, never relax flags or rules. Use `T | undefined`-safe indexing, bracket access on records, `??` for nullables, explicit narrowing/guards instead of `!` or `any`, and `await`/explicit `Promise` returns.

Smoke tests (no LLM call):

```bash
cd ~/.pi
printf '{"id":"1","type":"get_commands"}\n' | timeout 12 pi --mode rpc --no-session --offline
TERM=xterm-256color timeout 4 script -qec "stty cols 140 rows 30; pi --offline --no-session" /tmp/pi-tui.log
```
