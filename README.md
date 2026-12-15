# π config

> Personal [pi](https://pi.dev) configuration: settings, extensions, and a small
> zero-token workbench for the terminal.

This repository *is* `~/.pi`. Pi auto-discovers extensions from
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
│   ├── devtools.json          git/checks/diagnostics/review tuning
│   ├── mcp.json               curated MCP server config (empty/disabled by default)
│   ├── bin/pi-sandbox         bubblewrap filesystem sandbox wrapper (whole pi process)
│   ├── bin/pi-mcp-sandbox     bubblewrap sandbox wrapper for stdio MCP servers
│   ├── bin/pi-extensions-ci   auto-discovers and validates all extensions
│   └── extensions/
│       ├── guard.ts           bash network guard
│       ├── shared/            shared sandbox runtime/path helpers (not auto-discovered)
│       ├── context-manager/   memory + stale tool-result pruning
│       ├── pretty/            TUI polish + live code side panel
│       ├── sandbox/           bubblewrap bash sandbox + file-tool path guard
│       ├── lsp/               sandboxed multi-language LSP tool
│       ├── devtools/          git, checks, diagnostics, review/diff tools
│       └── settings-menu/     immersive categorized /config TUI menu
└── README.md
```

## Extensions

| Extension | What it does |
|---|---|
| **guard.ts** | Blocks direct network tools in `bash` (`curl`, `wget`, `nc`, …) so web access goes through the pi-web gateway. Also intercepts `!` commands. |
| **context-manager** | Persistent project/global memory injected as a `<memory>` prompt section; prunes stale bulky tool results via `context_edit` placeholders; `/context` stats. |
| **pretty** | Animated editor border/shimmer, terminal title spinner, full-height draggable split sidebar in fullscreen mode that streams `write`/`edit` code live, activity tracker, and compact write/edit rows in the main chat. |
| **sandbox** | Runs `bash` (tool + `!` commands) in a network-isolated bubblewrap sandbox with cleared env and masked secrets; path-guards `read`/`write`/`edit`/`ls`/`grep`/`find` to the workspace + readable roots and denies `~/.pi` credentials/sessions. |
| **lsp** | Sandboxed multi-language language servers (C/C++ `clangd`, Rust, Python, JS/TS, CSS, HTML, Markdown, Bash, Nix) with one `lsp` tool for diagnostics, hover, definition, references, symbols, rename, code actions, format and completion. |
| **devtools** | Sandbox-aware `git` (status/diff/log/show/branches/add/unstage/commit), structured `checks` runner (auto-detected tests/typecheck/lint/build + custom commands), `diagnostics` aggregator (LSP + parsed check output), and `review` diff/risk/test helper. |
| **settings-menu** | Immersive `/config` (alias `/preferences`) TUI menu: category hub, submenus with search, clickable options in fullscreen, per-option explanations, immediate safe persistence to `agent/*.json`. (`/settings` remains built-in.) |

`~/.pi` is a monorepo for small extensions. Heavier projects with a service or
NixOS module stay in their own repos; **pi-web** lives in
`github.com/vx9k/pi-web` and is loaded from `agent/settings.json` as a git
package (`"packages": ["git:github.com/vx9k/pi-web"]`), cached under the
ignored `agent/git/`. No local checkout is needed. The pi-web extension
contributes `web_search`, `web_fetch`, and `/web`; its gateway runs as the
`pi-web` systemd service configured from `~/.nixos`.

### Handy commands

| Command | Result |
|---|---|
| `/context` | Context usage, tool-result stats, memory counts, pruning config |
| `/memory [list]` | List persistent notes |
| `/memory add <text>` | Add a project note (prefix `--global` for global) |
| `/memory replace <id> <text>` | Update a note |
| `/memory forget <id>` | Remove a note |
| `/pretty [on\|off\|reload\|status]` | Toggle/reload the TUI polish + side panel |
| `/sandbox [status\|reload]` | Show/reload the tool sandbox policy |
| `/lsp [status\|reload\|restart [server]]` | Show/manage sandboxed LSP servers |
| `/devtools` | Show git/checks/diagnostics/review config |
| `/config` or `/preferences` | Open the immersive clickable settings menu |
| `/web` | pi-web gateway status |

The `pretty` border also shows session cost next to context usage (e.g.
`$0.377 · ctx 44%/1M`). The model also gets a `memory` tool for durable notes.
Pushing `ctrl+o` expands
compact `write`/`edit` tool rows in the transcript. In fullscreen mode the
right-hand sidebar is a full-height split panel with a draggable divider (its
width is saved on release); code streams in live from the model's tool-call
arguments, follows the tail while generating, scrolls with the mouse wheel, and
reconstructs the latest written file when a session is reloaded.

## Sandbox

`pi-sandbox` runs the whole pi process inside a [bubblewrap](https://github.com/containers/bubblewrap)
filesystem sandbox, so tools and commands cannot write outside the current
workspace (except pi's own config dir):

```bash
cd ~/some-project    # or any project
pi-sandbox           # normal pi arguments work
```

Inside the sandbox:
- **minimal read-only root**: only `/nix`, `/etc`, `/run/current-system`,
  `/run/wrappers`, DNS resolver sockets, `/sys`, and `/run/pi-web` are exposed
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
add `pkgs.bubblewrap` to your system/profile for a stable install.

All process-spawning extension tools use the same shared runtime
(`agent/extensions/shared/sandbox.ts`): LSP servers, git/checks commands,
review commands, and the MCP wrapper below. They inherit `sandbox.json`
allow/deny/mask policy and run network-isolated by default.

## Language servers (LSP)

The `lsp` extension auto-detects servers by file extension with presets for
C/C++ (`clangd`), Rust (`rust-analyzer`), Python (`pyright-langserver` /
`basedpyright-langserver`), JS/TS (`typescript-language-server`), CSS
(`vscode-css-language-server`), HTML (`vscode-html-language-server`),
Markdown (`marksman`), Bash (`bash-language-server`), and Nix (`nixd` / `nil`).
Install the server packages in your NixOS profile; `/lsp status` shows which
are available. Each server is spawned through `bwrap` with cleared env, private
home/tmp, workspace bind, path masks, no network by default, and no further
user namespaces. Rename/format edits are validated inside the workspace and
applied via `withFileMutationQueue`; server-initiated edits are rejected.

`agent/lsp.json` can override server commands/args or add new languages; see
`agent/extensions/lsp/README.md`.

## Devtools

- `git` tool: sandboxed structured status/diff/log/show/branches/add/unstage/commit with path validation (no escapes, option injection, or pathspec magic). Network isolated by default; set `git.network: true` in `agent/devtools.json` only when needed. Signed commits require SSH key/agent mounts or deliberate `sign: false`; hooks that need network can run with `network: true` or `skipHooks`.
- `checks` tool: auto-discovers package scripts, Cargo, pytest, Nix flake check, and Makefile check targets; custom commands live under `checks.commands` in `agent/devtools.json`; runs sequentially in the sandbox with timeouts and truncated structured output.
- `diagnostics` tool: aggregates LSP diagnostics (via the `lsp` tool) and parsed check output (TypeScript, Rust, clang/gcc, pyright, mypy, flake8/ruff, eslint, generic lines) into sorted structured diagnostics with summaries.
- `review` tool: diff summary + patch for working tree/staged/branch comparison, risks (added secrets, sensitive filenames, large changes), lockfiles, and tests touched.

## MCP

Pi's built-in MCP support reads `agent/mcp.json` (`/mcp`, `pi mcp add/list`).
`agent/mcp.json` includes a curated, **disabled** GitHub remote MCP entry;
enable it in `/mcp` and complete OAuth sign-in to use it. OAuth tokens are
stored in ignored `agent/mcp-auth.json`; logs in ignored `agent/mcp.log*`.

Local stdio MCP servers are third-party code and would otherwise run on the
host with full user permissions. Wrap them with `agent/bin/pi-mcp-sandbox`:

```json
{
  "mcpServers": {
    "git": {
      "command": "pi-mcp-sandbox",
      "args": ["--workspace", ".", "--", "uvx", "mcp-server-git", "--repository", "."],
      "enabled": false
    }
  }
}
```

`pi-mcp-sandbox` options: `--network` (default isolated), `--workspace DIR`,
`--ro PATH`, `--rw PATH`, `--env NAME` (repeatable); equivalent env vars are
`MCP_SANDBOX_NETWORK`, `MCP_SANDBOX_WORKSPACE`, `MCP_SANDBOX_RO`,
`MCP_SANDBOX_RW`, `MCP_SANDBOX_ENV`. It mounts a minimal read-only root, private
`$HOME`/tmp, clears the environment (only explicitly named vars forward), drops
capabilities, sets `--disable-userns`, masks pi secrets if reachable, and refuses
`/` or `$HOME` as workspace. Prefer remote HTTP MCP servers with OAuth for
credential-bearing services (e.g. GitHub), and keep `exposure: "deferred"` or
`codemode` so large tool sets do not bloat every prompt.

## Config

- `agent/settings.json` — model levels, TUI settings, package list (npm, git,
  or local paths; relative local paths resolve from this file). The pi-web git
  package is cloned/updated by pi under ignored `agent/git/`.
- `agent/context-manager.json` — memory caps and stale-result pruning threshold
  (`atPercent`, recent results kept, max chars, max edits per turn).
- `agent/pretty.json` — shimmer/titlebar/footer/working-row toggles and the
  side panel (`enabled`, `width`, `minTerminalWidth`, `compactWriteEdit`).
- `agent/sandbox.json` — tool sandbox toggles, bash network/extra mounts,
  file-tool readable/writable/denied paths. Paths support `~`, `$VAR`, `${VAR}`.
- `agent/lsp.json` — LSP server overrides/additions and timeout/diagnostics wait.
- `agent/devtools.json` — git/checks/diagnostics/review settings and custom checks.
- `agent/mcp.json` — curated MCP server configuration (`$schema` included).
- `agent/memory/` — runtime memory notes (ignored, not committed).

## Tests

Pure modules avoid importing pi packages so they run directly on Node 22+:

```bash
# auto-discover and validate every current and future extension
agent/bin/pi-extensions-ci

# individual extension tests
cd agent/extensions/context-manager && node --test test/*.test.ts
cd agent/extensions/pretty && node --test test/*.test.ts
cd agent/extensions/sandbox && node --test test/*.test.ts
cd agent/extensions/lsp && node --test test/*.test.ts
cd agent/extensions/devtools && node --test test/*.test.ts
cd agent/extensions/settings-menu && node --test test/*.test.ts
```

`agent/bin/pi-extensions-ci` automatically discovers all extension directories,
runs their tests, checks shell script syntax, validates JSON configs,
loads all extensions through RPC, and optionally typechecks when
`PI_TYPECHECK_NODE_MODULES` points at a node_modules with pi types. Each
extension also has a `package.json` with an `npm test` script and a
`pi.extensions` manifest.

## Ignored / private

Never commit `agent/auth.json`, `agent/models-store.json`, `agent/mcp-auth.json`,
`agent/mcp.log*`, sessions, memory notes, `.env*`, keys, `node_modules`, or
caches. See `.gitignore`.
