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
- **LOCKED IN mode** (`lockedIn: true` or `/lockedin`): data-driven turbo
  working animation. While working it tracks live streaming deltas and
  provider `usage.output`, showing estimated output tok/s (actual token growth
  when available, otherwise ~4 chars/token), a rolling sparkline
  (`▁▂▃▄▅▆▇█`), and the current phase (`waiting` / `thinking` / `streaming` /
  `tool call` / active tool name + elapsed). The tick interval adapts to the
  live rate (90ms waiting, 70ms tool, 45ms→20ms as tok/s climbs), and the
  border shimmer wave advances proportionally to tok/s, so the whole border
  visibly accelerates while the model is streaming and calms down while
  waiting on a tool. Intensity escalates with live tok/s: `LOCKED IN` (calm) →
  `LOCKED IN!` (active/streaming) → `LOCKED THE HELL IN` (20+ tok/s) →
  `LOCKED THE FUCK IN` (55+ tok/s, hotter error/warning pulse + up to six
  `≫` arrows). Top border shows `⚡ <phrase> · <activity>`, the terminal title
  mirrors it (throttled to 100ms), and the sidebar footer shows
  `⚡ <phrase> ≫≫… · <sparkline> · <activity> · <elapsed>` with cycling colors.
  Idle appearance is unchanged.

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
- **Stage colour** — while working, the editor border shows a lowercase stage
  label next to the spinner, coloured per stage: `thinking` (warning/amber),
  `writing` (success/green), `reading` (accent/cyan) and `tool` (muted). The
  sidebar status line repeats it as `reading · 4s`. Stage detection is pure
  (`phases.ts`): stream phase first, then the active tool name decides reading
  vs writing. Set `phaseColors: false` for a single accent colour. Minimal by
  design: no brand mark while working, no `working` word, no thinking label in
  the footer when the level is `off`.
- **OpenRouter route line** — when the `openrouter` extension captures router
  telemetry, the footer's first line shows what the router actually did:
  `⇄ together · fallback · attempt 2 · byok · eu · cache HIT · web-search`
  (selected provider, strategy, fallback attempt, BYOK, region, response-cache
  status, and pipeline stages that changed the request). The editor's bottom
  border gets a compact marker (`⇄together#2·HIT·+`). Fed by the shared
  `shared/openrouter-route.ts` bridge, so `pretty` does not import the
  `openrouter` extension; `showRoute: false` hides it. A cache hit carries no
  `openrouter_metadata`, so it shows the previous miss's route.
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
  "lockedIn": false,
  "showRoute": true,
  "phaseColors": true,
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
- `/pretty lockedin` (alias `/pretty locked`) or `/lockedin` — toggle LOCKED IN
  turbo mode immediately and persist it in `pretty.json`

## Tests

```bash
node --test test/*.test.ts
```
