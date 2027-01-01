# settings-menu extension

An immersive, mouse- and keyboard-friendly settings browser for pi, available as `/config` and `/preferences`.

> The built-in `/settings` command is reserved by Pi's interactive TUI and cannot be overridden by extension commands, so this menu uses `/config`.

## Features

- **Category hub** instead of one giant scroll list: Models/thinking/retries, Interaction/terminal, Sandbox, Context manager, Pretty TUI, LSP, Devtools, and MCP servers.
- **Submenus with search** (`type to search` in both the hub and each category), scroll indicators, and value cycling with Enter/Space.
- **Clickable** in fullscreen mode: `SettingsList` handles mouse press/click/wheel; the wrapper adjusts row offsets for the header.
- **Explanations**: every category and option has a concise description shown beneath the selection.
- **Immediate persistence** to `~/.pi/agent/*.json` using `withFileMutationQueue`; safe merges with existing file content.
- Handles invalid/missing JSON gracefully (missing → defaults; malformed → clear error notification).
- Status line reports saved values or errors.

## Commands

- `/config` — open the immersive settings menu
- `/preferences` — alias

## Configuration files edited

`agent/settings.json`, `agent/sandbox.json` (including the deny-by-default
permission settings and `windows.backend`), `agent/platform.json`,
`agent/context-manager.json`, `agent/pretty.json`, `agent/lsp.json`,
`agent/devtools.json`, and `agent/mcp.json`. Missing files are created on
first save; unrelated keys are preserved.

- `agent/settings.json` — model/thinking/retry/compaction/interaction/terminal settings
- `agent/sandbox.json` — sandbox toggles (network allowlist/host/isolated modes)
- `agent/context-manager.json` — memory + pruning
- `agent/pretty.json` — shimmer/spinner/footer/sidebar
- `agent/lsp.json` — LSP enabled/autoDiscover/timeouts and per-server enabled flags
- `agent/devtools.json` — git/gh/checks/diagnostics/review
- `agent/mcp.json` — per-server enabled flags for the curated MCP servers

Some changes take effect on the next tool call (sandbox, lsp, devtools), others after `/pretty reload` or `/reload` (noted in the option descriptions).

## Tests

```bash
cd agent/extensions/settings-menu && node --test test/*.test.ts
```
