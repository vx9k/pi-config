# π config

> Personal [pi](https://pi.dev) configuration: settings, extensions, and a small
> zero-token workbench for the terminal.

This repository _is_ `~/.pi`. Pi auto-discovers extensions from
`agent/extensions/`, reads `agent/settings.json`, and keeps sessions under
`agent/sessions/` (ignored). Reload with `/reload` after changing extensions or
settings.

```text
~/.pi/
├── agent/
│   ├── settings.json          pi settings + package entries
│   ├── context-manager.json   context-manager tuning
│   ├── pretty.json            pretty/workbench tuning
│   ├── sandbox.json           tool sandbox tuning
│   ├── lsp.json               LSP server overrides/options
│   ├── devtools.json          git/gh/checks/diagnostics/review tuning
│   ├── web.json               OpenRouter web tools tuning
│   ├── mcp.json               curated MCP server config (read-only GitHub server enabled)
│   ├── mcp-client.json        optional MCP client tuning (policy, cache, OAuth, spill)
│   ├── bin/pi-sandbox         whole-process sandbox launcher (Linux bwrap; WSL on Windows)
│   ├── bin/pi-mcp-sandbox     bubblewrap sandbox wrapper for stdio MCP servers
│   ├── bin/pi-extensions-ci   cross-platform validator (node, works on Windows too)
│   └── extensions/
│       ├── guard.ts           bash network guard
│       ├── shared/            platform/permissions/sandbox runtime helpers (not auto-discovered)
│       ├── context-manager/   memory + stale tool-result pruning
│       ├── pretty/            TUI polish + live code side panel
│       ├── sandbox/           permission guard + platform process sandbox (bwrap/seatbelt/policy/WSL)
│       ├── platform/          OS detection + clipboard/open/reveal/drives/WSL actions
│       ├── lsp/               sandboxed multi-language LSP tool (pull+push diagnostics)
│       ├── mcp/               dual-mode MCP client (2026-07-28 + 2025-11-25 fallback)
│       ├── devtools/          git, checks, diagnostics, review/diff tools
│       ├── web/               OpenRouter web_search + web_fetch tools
│       └── settings-menu/     immersive categorized /config TUI menu
└── README.md
```

## Extensions

| Extension           | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **guard.ts**        | Blocks direct network tools in `bash` (`curl`, `wget`, `nc`, …) so web access goes through the `web_search`/`web_fetch` tools. Also intercepts `!` commands.                                                                                                                                                                                                                                                                                                                                   |
| **context-manager** | Persistent project/global memory injected as a `<memory>` prompt section; model-aware `autoCompact` escalation (epoch masking → summarization); `/stats` and `/context`.                                                                                                                                                                                                                                                                                                                       |
| **tdd**             | Harness-enforced 4:1 TDD: four isolated red test authors, SHA-256 test lock, anti-cheat diff gate, retry cap, strict finish pipeline.                                                                                                                                                                                                                                                                                                                                                          |
| **pretty**          | Phase-driven editor border/spinner/status, terminal title spinner, full-height draggable split sidebar in fullscreen mode that streams `write`/`edit` code live, activity tracker, and compact main-chat rows for write/edit plus checks/diagnostics/review summaries.                                                                                                                                                                                                                         |
| **sandbox**         | Deny-by-default permissions (folder trust + per-path prompts) and a platform-selected process sandbox: bubblewrap on Linux, Seatbelt on macOS, policy/WSL on Windows. Path-guards `read`/`write`/`edit`/`ls`/`grep`/`find`.                                                                                                                                                                                                                                                                    |
| **platform**        | OS detection plus platform-exclusive actions: clipboard, open/reveal, drive listing, WSL distribution listing (Windows), `pbpaste`/`open` (macOS), `wl-copy`/`xdg-open` (Linux).                                                                                                                                                                                                                                                                                                               |
| **lsp**             | Sandboxed multi-language language servers (C/C++ `clangd`, Rust, Zig, Python, JS/TS, CSS, HTML, Markdown, Bash, Nix) with one `lsp` tool for compact diagnostics (pull+push, deduped/ranked), hover, definition, references, symbols, call hierarchy, rename (dry-run/apply), code actions, format, completion, inlay hints, signature help and logs. Edits surface newly introduced errors in the tool result; idle/crashed servers are reaped/restarted.                                     |
| **mcp**             | Dual-mode MCP client that replaces `builtin:mcp`: stateless `2026-07-28` (`server/discover`, per-request `_meta`, `Mcp-Method`/`Mcp-Name`, MRTR, `subscriptions/listen`, cache hints, structured output, tasks) with an isolated `2025-11-25` fallback. Sandboxed stdio, allowlisted env, `server:tool` policy gate, OAuth 2.1 with keychain storage, deterministic tool schemas and spill-to-disk output. `/mcp status\|connect\|disconnect\|refresh\|tools\|resources\|prompts\|logs\|auth`. |
| **devtools**        | Sandbox-aware `git` and `gh` tools (structured common actions plus full-CLI `run`/`help`/`version` passthrough), a `checks` runner (auto-detected root/monorepo tests/typecheck/lint/build with streaming and optional concurrency), a `diagnostics` aggregator (LSP + JSON/SARIF/text parsing with custom patterns), and a `review` diff/risk/test helper (untracked files, no-commit repos, `base: "auto"`).                                                                                 |
| **settings-menu**   | Immersive `/config` (alias `/preferences`) TUI menu: category hub, submenus with search, clickable options in fullscreen, per-option explanations, immediate safe persistence to `agent/*.json`. (`/settings` remains built-in.)                                                                                                                                                                                                                                                               |
| **web**             | OpenRouter-only `web_search` and `web_fetch` tools built on `openrouter:web_search` (+ `openrouter:datetime`) and `openrouter:web_fetch` server tools: engine/mode choice, context and result caps, domain filters, freshness, citations, page extraction, grounded answers, and `/web status\|search\|fetch`. No gateway or local fetch; borrows pi's OpenRouter credential per request.                                                                                                      |

`~/.pi` is a monorepo for small extensions; every feature is a local extension
under `agent/extensions/`, so there is no package to clone or service to run.
The `web` extension is the only web path: it calls OpenRouter's Responses API
with server tools and never scrapes pages itself. `agent/skills/web-research/`
is the matching research workflow skill.

### Handy commands

| Command                                                                                              | Result                                                                                    |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `/context`                                                                                           | Context usage, tool-result stats, memory counts, pruning config                           |
| `/memory [list]`                                                                                     | List persistent notes                                                                     |
| `/memory add <text>`                                                                                 | Add a project note (prefix `--global` for global)                                         |
| `/memory replace <id> <text>`                                                                        | Update a note                                                                             |
| `/memory forget <id>`                                                                                | Remove a note                                                                             |
| `/pretty [on\|off\|reload\|status]`                                                                  | Toggle/reload the TUI polish + side panel                                                 |
| `/sandbox [status\|reload]`                                                                          | Show/reload the sandbox policy: backend, shell, trust, grant count                        |
| `/permissions [list\|allow\|revoke\|remember\|trust\|reset]`                                         | Manage path grants and folder trust                                                       |
| `/platform`                                                                                          | Show detected OS, shells, sandbox backend, and desktop integrations                       |
| `/lsp [status\|reload\|restart [server]\|diagnostics [path]\|logs [server]]`                         | Show/manage sandboxed LSP servers                                                         |
| `/mcp [status\|connect\|disconnect\|refresh\|tools\|resources\|apps\|prompts\|logs\|selftest\|auth]` | Inspect/manage MCP servers, save/open MCP Apps, run a live report, OAuth sign-in and logs |
| `/devtools`                                                                                          | Show git/checks/diagnostics/review config                                                 |
| `/config` or `/preferences`                                                                          | Open the immersive clickable settings menu                                                |
| `/web [status\|search <query>\|fetch <url>\|on\|off\|reload]`                                        | Show or exercise the OpenRouter web tools                                                 |

The `pretty` border also shows session cost next to context usage (e.g.
`$0.377 · ctx 44%/1M`). The model also gets a `memory` tool for durable notes.
Pushing `ctrl+o` expands
compact `write`/`edit` tool rows in the transcript. In fullscreen mode the
right-hand sidebar is a full-height split panel with a draggable divider (its
width is saved on release); code streams in live from the model's tool-call
arguments, follows the tail while generating, scrolls with the mouse wheel, and
reconstructs the latest written file when a session is reloaded.

## Platform support

Every extension detects the host at runtime and uses the matching backend —
nothing is hardcoded to one OS.

| Concern                | Linux                               | macOS                           | Windows                                                                  |
| ---------------------- | ----------------------------------- | ------------------------------- | ------------------------------------------------------------------------ |
| Process sandbox        | `bubblewrap` (+ systemd user scope) | `sandbox-exec` Seatbelt profile | `policy` (cleared env + trust gate) or `wsl` delegation                  |
| Process limits/cleanup | process group + optional cgroup     | process group                   | `taskkill /T /F`                                                         |
| Executable lookup      | PATH                                | PATH                            | PATH + `PATHEXT` + `cmd.exe /d /s /c` for `.cmd` shims                   |
| Path semantics         | POSIX, case-sensitive               | POSIX, case-insensitive         | drive letters, UNC, `\\?\`, reserved names, ADS, case-insensitive        |
| Shell                  | `bash`/`zsh`/`sh`                   | `bash`/`zsh`/`sh`               | Git Bash for `bash`, `pwsh` → `powershell` 5.1 for the `powershell` tool |
| Clipboard              | `wl-copy`/`xclip`/`xsel`            | `pbcopy`/`pbpaste`              | `clip.exe`/`Get-Clipboard`                                               |
| Open/reveal            | `xdg-open`                          | `open` / `open -R`              | `explorer.exe` / `rundll32`                                              |
| Drives                 | `df -kP`                            | `df -kP`                        | `Get-PSDrive`                                                            |
| Whole-process sandbox  | `pi-sandbox` (bwrap)                | — (per-tool Seatbelt only)      | `pi-sandbox.cmd` (WSL delegation)                                        |
| CI                     | `pi-extensions-ci`                  | `pi-extensions-ci`              | `pi-extensions-ci.cmd`                                                   |

Windows notes:

- Pi runs natively with Git Bash for the `bash` tool (see pi's own Windows
  guide) and also exposes a sandboxed `powershell` tool
  (`defaultTools: ["+powershell"]`). Install Git for Windows; PowerShell 7 is
  optional and detected by execution probe (Store installs are invisible to
  filesystem checks).
- Native Windows has **no** bubblewrap equivalent for arbitrary child
  processes. The default `windows.backend: "policy"` clears the environment,
  uses a private temp directory, and enforces folder trust, but child
  filesystem access is only _advisory_. Set `windows.backend: "wsl"` in
  `agent/sandbox.json` to run sandboxed commands inside a real Linux VM.
- File tools (`read`/`write`/`edit`) keep full deny-by-default enforcement
  everywhere, including Windows path-shape hardening.
- `pi-extensions-ci.cmd` and `pi-sandbox.cmd` are the Windows entry points;
  the `.mjs` implementations are shared across platforms (on macOS,
  `pi-sandbox` explains that the whole-process wrapper is Linux/WSL only).

## Sandbox

`pi-sandbox` runs the whole pi process inside a [bubblewrap](https://github.com/containers/bubblewrap)
filesystem sandbox on Linux, and inside WSL on Windows. **macOS has no
whole-process wrapper**: the per-tool Seatbelt sandbox from
`agent/extensions/sandbox` still applies to bash, file tools, git, checks, and
LSP, but pi itself is not process-isolated. Use a VM/container if you need
process-wide isolation on macOS. The details below describe the Linux backend;
see `agent/extensions/sandbox/README.md` for the per-tool backends.

```bash
cd ~/some-project    # or any project
pi-sandbox           # normal pi arguments work
```

Inside the sandbox:

- **minimal read-only root**: `/etc`, `/usr`, `/bin`, `/lib*`, `/sbin`,
  DNS resolver sockets, `/sys`, and optional distro roots (`/nix`,
  `/run/current-system`, `/run/wrappers`, …) when they exist
  (host `/root`, `/var`, other `/run` sockets, etc. are not mounted)
- **private namespaces**: user, mount, pid, ipc, uts, cgroup; network is shared
  for model provider calls; nested user namespaces stay available for the
  per-bash sandbox in the `sandbox` extension
- **cleared environment**: no SSH agent, provider keys, tokens, or host secrets
  are inherited; only a small safe allowlist (TERM/LANG/PATH/HOME/pi overrides)
- no capabilities (`CapEff=0`), `NoNewPrivs=1`, `--die-with-parent`, `--new-session`
- `$HOME` is a private tmpfs: dotfiles, credentials, and unrelated projects are hidden
- the current workspace is bound read-write at the same path
- `~/.pi` is bound read-write for settings/sessions/memory
- `~/.gitconfig` and `~/.config/git` are read-only convenience mounts
- `/dev` is a minimal devtmpfs; `/tmp`, `/var/tmp`, `/dev/shm` are private tmpfs

It refuses to run with `/` or `$HOME` as the workspace. Tune with
`PI_SANDBOX_WORKSPACE=/path`, `PI_SANDBOX_RO=~/path1:~/path2` (extra read-only),
`PI_SANDBOX_RW=~/path` (extra read-write), or
`PI_SANDBOX_ENV=VAR1:VAR2` to forward selected environment variables. Network
stays available so pi can reach model providers; `guard.ts` blocks common
network tools and the `sandbox` extension runs bash in its own network-isolated
bubblewrap sandbox. Auth files inside `~/.pi` remain readable by the sandboxed
pi process (extensions trusted; the `sandbox` file-tool guard and inner bash
sandbox deny/mask them), so do not expose extra secrets unless needed; git SSH
push signing needs explicit `SSH_AUTH_SOCK`/`/run/user` forwarding.

If `bwrap` is not on `PATH`, the script falls back to a Nix store bubblewrap;
install bubblewrap with your package manager for a stable install.

All process-spawning extension tools use the same shared runtime
(`agent/extensions/shared/sandbox.ts`): LSP servers, git/checks commands,
review commands, and the MCP wrapper below. They inherit `sandbox.json`
allow/deny/mask policy and run network-isolated by default.

## Language servers (LSP)

The `lsp` extension auto-detects servers by file extension with presets for
C/C++ (`clangd`), Rust (`rust-analyzer`), Zig (`zls`), Python
(`pyright-langserver` / `basedpyright-langserver`), JS/TS
(`typescript-language-server`), CSS (`vscode-css-language-server`), HTML
(`vscode-html-language-server`), Markdown (`marksman`), Bash
(`bash-language-server`), and Nix (`nixd` / `nil`). The Rust preset enables
rust-analyzer cargo build-scripts/proc-macros and mounts `~/.cargo`/`~/.rustup`
read-only; the Zig preset enables modern ZLS semantic tokens/snippets. The C/C++
preset enables clang-tidy, project `.clangd` config, detailed completion,
IWYU header insertion and in-memory PCHs, and points clangd at
`build/`/`builddir/compile_commands.json` when CMake or Meson generates it. The
tool also supports inlay hints and signature help.
Install the server packages with your platform package manager; `/lsp status` shows which
are available. Each server is spawned through `bwrap` with cleared env, private
home/tmp, workspace bind, path masks, no network by default, and no further
user namespaces. Rename/format edits are validated inside the workspace and
applied via `withFileMutationQueue`; server-initiated edits are rejected.

`agent/lsp.json` can override server commands/args or add new languages; see
`agent/extensions/lsp/README.md`.

## Devtools

- `git` tool: sandboxed structured status/diff/log/show/branches/add/unstage/commit/fetch/pull/push/checkout/tag/stash with path validation (no escapes, option injection, or pathspec magic), plus `run` (omit `command` for full argv), `help`, and `version` for the installed CLI. Network is isolated by default; set `git.network: true` in `agent/devtools.json` when needed. Signed commits require SSH key/agent mounts or deliberate `sign: false`; hooks that need network can run with `network: true` or `skipHooks`.
- `gh` tool: structured auth/repo/PR/issue/Actions/API actions, plus `run`/`help`/`version` passthrough for the full installed CLI. Host auth is injected only into the sandboxed invocation; `repo_view` falls back to `git remote` when `gh` is absent. See `/devtools status` for cached version/auth probes.
- `checks` tool: auto-discovers root and nested monorepo package scripts plus Cargo, Go, Swift, Maven/Gradle, Ruby, Zig, CMake, Meson, Ninja, Makefile targets, pytest, .NET, Pester and Nix flake; custom commands live under `checks.commands` in `agent/devtools.json`. Runs are sandboxed with timeouts, streamed output tails, optional bounded `concurrency` (default sequential), `changed=true` package scoping, and missing-executable markers.
- `diagnostics` tool: aggregates LSP diagnostics (via the `lsp` tool) and parsed check output into sorted structured diagnostics. Recognizes JSON/SARIF/ESLint/LSP/Ruff/golangci-lint and common compiler text automatically; `diagnostics.patterns` adds regex parsers for new tools.
- `review` tool: diff summary + patch for working tree/staged/branch comparison (`base: "auto"` resolves upstream/default branches), includes untracked files, works in repositories without commits, and reports risks (added secrets, sensitive filenames, large changes), lockfiles, and tests touched.

## MCP

`agent/extensions/mcp` replaces pi's built-in MCP support (the built-in is
disabled in `settings.json` with `extensions: ["-builtin:mcp"]`). It reads
`agent/mcp.json` plus a trusted project `.pi/mcp.json`, negotiates the stateless
`2026-07-28` revision with `server/discover`, and falls back to an isolated
`2025-11-25` adapter only when a server does not implement it. `/mcp` shows the
negotiated mode, capabilities and cache stats.

`agent/mcp.json` ships two enabled servers:

- **github** — the hosted server at `https://api.githubcopilot.com/mcp/x/all`,
  every toolset, **read-only**. It authenticates with `"hostAuth": "gh-cli"`,
  which takes the bearer token from the same host discovery as the `gh` tool
  (`GH_TOKEN`/`GITHUB_TOKEN`, otherwise `gh auth token`) and never persists it —
  that server publishes no OAuth metadata, so `"oauth": {}` would only time out.
  `X-MCP-Readonly` hides the write tools; drop that header to expose them. Its
  ~100 tools use `deferred` exposure, so the model reaches them through the
  built-in `tool_search` (enabled in `agent/settings.json`).
- **context7** — up-to-date library documentation (`resolve-library-id`,
  `query-docs`) at `https://mcp.context7.com/mcp/oauth`, which keeps API
  hallucination down for coding work. It uses OAuth with dynamic client
  registration, so authorize once with `/mcp auth context7` and no secret ever
  lands in this repo. Its two tools are registered `direct`, so they are always
  declared and need no `tool_search`.

`/mcp status` shows the negotiated revision and tool counts, and `/mcp tools`
lists what is exposed. MCP OAuth tokens are stored in the OS keychain; a 0600
encrypted file is used only with `oauth.allowFileStore: true` and lives in
ignored `agent/mcp/`.

Local stdio servers are third-party code. The extension spawns them inside the
shared process sandbox automatically (private `$HOME`/tmp, cleared env, network
off, workspace rw); no wrapper is needed:

```json
{
  "mcpServers": {
    "git": {
      "command": "uvx",
      "args": ["mcp-server-git", "--repository", "."],
      "network": false,
      "sandbox": true
    }
  }
}
```

Set `sandbox: false` only for a server that cannot run sandboxed, `network:
true` for servers that need outbound access, and add `env` entries explicitly
(host variables are not inherited except the `envAllowlist`). `server:tool`
`allow`/`ask`/`deny` globs live in `policy` in `agent/mcp-client.json`.
Oversized results spill to 0600 files under ignored `agent/mcp/spill/`.

`agent/bin/pi-mcp-sandbox` remains available for manually launched servers:
`--network` (default isolated), `--workspace DIR`, `--ro PATH`, `--rw PATH`,
`--env NAME` (repeatable); equivalent env vars are `MCP_SANDBOX_NETWORK`,
`MCP_SANDBOX_WORKSPACE`, `MCP_SANDBOX_RO`, `MCP_SANDBOX_RW`, `MCP_SANDBOX_ENV`.
It mounts a minimal read-only root, private `$HOME`/tmp, clears the environment,
drops capabilities and masks pi secrets. See `agent/extensions/mcp/README.md`
for the protocol, security defaults, configuration and limitations (including
that shell `pi mcp …` still uses the built-in implementation).

## Config

- `agent/settings.json` — model levels, TUI settings, resource list (npm, git,
  or local paths; relative local paths resolve from this file).
- `agent/mcp-client.json` — optional MCP client tuning: auto-connect, idle TTL,
  MRTR/page caps, cache/subscriptions, spill thresholds, env allowlist,
  `server:tool` policy, MCP Apps mode (`save` by default; `open` runs apps in
  the browser), and OAuth store/CIMD settings.
- `agent/web.json` — OpenRouter web tools: model override, search/fetch
  engines and limits, domain filters, datetime, spend/timeout caps.
- `agent/context-manager.json` — `autoCompact` mode (off/auto/aggressive/conservative) and memory caps; legacy prune/mask keys are read with a migration warning
- `agent/tdd.json` — optional TDD policy: retry cap, red model, explicit test/typecheck/lint/format commands.
  (`atPercent`, recent results kept, max chars, max edits per turn).
- `agent/pretty.json` — titlebar/footer/working-row/phase-colour toggles and the
  side panel (`enabled`, `width`, `minTerminalWidth`, `compactWriteEdit`).
- `agent/sandbox.json` — permissions (trust prompt, prompts, persistence,
  grant cap), Windows backend, bash network/extra mounts, file-tool
  deny/writable paths, SSH forwarding, network policy, process limits. User
  paths are empty by default; grants live in ignored
  `agent/permissions-state.json`.
- `agent/platform.json` — platform tool gates (clipboard/open/reveal/drives/wsl)
  and command timeout.
- `agent/lsp.json` — LSP server overrides/additions and timeout/diagnostics wait.
- `agent/devtools.json` — git/checks/diagnostics/review settings and custom checks.
- `agent/mcp.json` — curated MCP server configuration (`$schema` included).
- `agent/memory/` — runtime memory notes (ignored, not committed).

## Tests

Pure modules avoid importing pi packages so they run directly on Node 22+:

```bash
# auto-discover and validate every current and future extension (any OS)
node agent/bin/pi-extensions-ci.mjs

# individual extension tests
cd agent/extensions/context-manager && node --test test/*.test.ts
cd agent/extensions/pretty && node --test test/*.test.ts
cd agent/extensions/sandbox && node --test test/*.test.ts
cd agent/extensions/platform && node --test test/*.test.ts
cd agent/extensions/lsp && node --test test/*.test.ts
cd agent/extensions/devtools && node --test test/*.test.ts
cd agent/extensions/settings-menu && node --test test/*.test.ts
```

`agent/bin/pi-extensions-ci.mjs` (Node, cross-platform; `pi-extensions-ci` and
`pi-extensions-ci.cmd` are thin shims) discovers all extension directories,
runs their tests, checks bash/PowerShell script syntax, validates tracked JSON
configs, loads all extensions through RPC, then typechecks (`tsconfig.json`)
and lints (`eslint.config.mjs`) with the pinned toolchain from `agent/ci/`
(auto-installed into ignored `agent/.cache/pi-extensions-ci/`). It resolves
`PATH`/`PATHEXT`, wraps `.cmd` shims through `cmd.exe`, and uses junctions for
the scratch root on Windows. Each extension also has a `package.json` with an
`npm test` script and a `pi.extensions` manifest.

## Ignored / private

Never commit `agent/auth.json`, `agent/models-store.json`, `agent/mcp-auth.json`,
`agent/mcp.log*`, sessions, memory notes, `.env*`, keys, `node_modules`, or
caches. See `.gitignore`.
