# pretty

TUI polish + a zero-token full-height workbench sidebar for pi.

## Look

- Custom editor border with model + thinking level (bottom-left) and session
  cost + context usage + cwd + git branch (bottom-right).
- Animated gradient shimmer along the top border and a braille spinner while
  pi is working (theme-aware colors).
- Animated braille spinner in the terminal title while working.
- Optional hiding of the built-in footer and working row, since that
  information moves into the border.

## Full-height split sidebar

In fullscreen mode (`tuiMode: "fullscreen"`), `pretty` wraps pi's fullscreen
layout root so the main transcript/editor/dock stays on the left and a
full-height code workbench lives on the right:

- **Draggable divider** — the 3-column divider highlights on hover; drag
  left/right to resize the sidebar. The new width is saved to `agent/pretty.json`
  on release.
- **Right column: live code panel** — shows `write` content streaming from the
  model's tool-call arguments (tail-follow while streaming, head when done),
  with line numbers and syntax highlighting. For `edit`, shows old/new pairs
  live and the final diff when done (`+adds -dels` in the header). On session
  start/resume it reconstructs the latest `write`/`edit` from the session
  branch, so it is never empty after a reload if the session has written code.
  Mouse wheel scrolls long code/diffs, with `↑/↓ ... more` hints; short previews
  show a `recent files` list in the remaining space.
- **Sidebar footer: activity tracker** — working/idle state + elapsed time and
  recent tool calls with per-tool status icons and durations. Paths and bash
  commands are shown relative to the cwd / `~` to stay compact.
- **Main chat stays compact** — `write`/`edit` tool rows become one-line
  summaries (path + line/edit count). Press `ctrl+o` to expand the normal
  built-in diff/code view in the transcript, or set `compactWriteEdit: false`.

The sidebar auto-hides below `minTerminalWidth`; regular (non-fullscreen) mode
keeps the animated editor border but has no split sidebar.

Everything is visual and local: no model tokens are spent on tracking.

## Config

`~/.pi/agent/pretty.json`:

```json
{
  "enabled": true,
  "shimmer": true,
  "titlebarSpinner": true,
  "hideFooter": true,
  "hideWorkingRow": true,
  "sidePanel": {
    "enabled": true,
    "width": 52,
    "minTerminalWidth": 100,
    "compactWriteEdit": true
  }
}
```

Commands:
- `/pretty` — show status
- `/pretty on|off` — toggle immediately
- `/pretty reload` — reload config and re-apply

## Tests

```bash
node --test test/*.test.ts
```
