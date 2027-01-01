# pretty

TUI polish + a zero-token full-height workbench sidebar for pi.

## Look

Everything in the chrome is derived from the live agent state — no fake
turbo mode, no decorative shimmer.

- Custom editor border with model + thinking level (bottom-left) and session
  cost + context usage + cwd + git branch (bottom-right).
- While working, the top border shows a braille spinner plus the actual stage:
  `waiting`, `thinking`, `writing`, `reading <tool>`, or `tool <name>`, in the
  stage colour. Idle shows the static `✦ π` mark.
- The same snapshot drives the terminal title (`⠋ reading main.ts · π - …`),
  the sidebar status line (`reading main.ts · 4s`), the working indicator, and
  the per-tool activity icons. The ticker runs only while the agent is working
  and stops on `agent_settled`.
- Optional hiding of the built-in footer/working row, since that information
  moves into the border.

There is no `lockedIn` mode, no shimmer, no sparkline, and no made-up tok/s.
`phaseColors: false` collapses stages to the accent colour while keeping the
same labels.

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
keeps the phase-driven editor border but has no split sidebar.

Everything is visual and local: no model tokens are spent on tracking.

## Config

`~/.pi/agent/pretty.json`:

```json
{
  "enabled": true,
  "titlebarSpinner": true,
  "hideFooter": true,
  "hideWorkingRow": true,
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

## Tests

```bash
node --test test/*.test.ts
```

## Highlighting and diff routing

`shared/highlight.ts` is the only place that decides _what_ gets painted and
_when_ it is invalidated. It does **not** own the palette: pi's `highlightCode`
already builds a cli-highlight theme from the active `Theme`
(`buildCliHighlightTheme`), so mapping classes onto colours here would be a
second renderer.

| Surface                   | Owner             | Notes                                                          |
| ------------------------- | ----------------- | -------------------------------------------------------------- |
| Markdown fenced blocks    | pi                | `getMarkdownTheme()` wires `codeBlockHighlight: highlightCode` |
| `renderDiff` blocks       | pi                | jsdiff word-level diff, inverse on changed tokens              |
| Sidebar preview code      | here              | `highlightBlock()`: whole block, one cache entry               |
| Sidebar `+`/`-` lines     | here              | tone on changed words, dim on unchanged                        |
| Tool output / diagnostics | pi tool renderers | already themed                                                 |

Consequences worth knowing:

- **Block, never line.** Highlighting line-by-line breaks multiline constructs
  (block comments, template strings), so the sidebar joins the code lines, paints
  once, and splits again. The joined string is also the cache unit: a 200-line
  preview costs one highlighter run per distinct block, not 200 per frame.
- **Theme identity is the `Theme` instance.** `onThemeChange` is not exported by
  pi, and a theme _name_ survives a live edit of the theme file, so a new
  instance bumps the cache generation and drops the previous palette.
- **Why `renderDiff` is not reused in the sidebar.** It is string-in/strings-out
  for its own component and carries no per-line metadata; the sidebar needs
  `kind`/`lineNumber` per line to drive scroll accounting (`total`/`start`/
  `maxStart`), so reuse would mean dropping the scroll model.
- **Long context collapses, changes never do.** `fold.ts` replaces a run of
  unchanged diff context with `… N unchanged lines …`, keeping one line at each
  edge so the hunk still has shape. Folding happens before pagination, so
  `total`, `maxStart` and the `↑ N above / ↓ N more` hint describe what is
  actually on screen. A run is only folded when that removes at least one line
  (so a fold never hides just one), and only `ctx` lines are eligible —
  additions, removals and `@@` headers always survive, which is what keeps the
  +/- pairing intact. Streaming previews are left unfolded: a run that is still
  growing would fold and unfold under the reader on every frame.
- **Intra-line emphasis is a column splice, not a re-render.** `+`/`-` runs are
  painted like any other block (so a hunk keeps its syntax colours, and a
  multiline construct opened inside a hunk stays accurate), then
  `inline-emphasis.ts` converts the changed spans into _visible-column_ ranges
  and wraps exactly those columns with `theme.inverse`. Slicing by column via
  pi-tui's `sliceByColumn` (not by character offset) is what keeps wide
  characters and already-emitted escapes intact. It works because painted code
  carries foreground-only sequences (`\x1b[38;…m` … `\x1b[39m`) and never a full
  `\x1b[0m`, so an open inverse survives the inner codes - asserted both in unit
  tests and against the real `highlightCode` output.

## Terminal protocol (VT) layer

`shared/vt.ts` owns the optional sequences pi-tui does **not** provide — `OSC 133`
command markers, `OSC 9;4` progress, `OSC 7` cwd, `OSC 2` titles, `OSC 9`
notifications, DECSCUSR cursor shapes and `OSC 8` links — and gates every one on
a probe. DEC 2026 synchronized output, the Kitty keyboard protocol, bracketed
paste, OSC 52, the APC cursor **and all image placement** stay owned by
`pi-tui`; nothing here re-emits them.

Image previews (`image-render.ts`) therefore build on pi-tui's `Image`
component: it picks kitty vs iTerm2, allocates the image id, sizes the placement
and falls back to a text line when the terminal has no graphics. What this repo
owns is the decision — is the path a previewable image (`image-preview.ts`),
may we draw at all (the user's `kittyGraphics` override wins over a capable
terminal), and the cleanup of the ids _we_ placed via `deleteKittyImage`, so
teardown never deletes pi's own conversation images. The sidebar's line helper
skips padding/truncation for zero-visible-width lines, because padding a
graphics sequence as text would shift or corrupt the placement.

`OSC 8` hyperlinks are the one overlap: `pi-tui` exports `hyperlink(text, url)`,
and `shared/vt.ts` emits byte-identical ST-terminated framing because it is a pure
module that cannot import pi-tui. The wrapper adds what pi-tui does not — an
opener-scheme allowlist and control-character stripping — and is gated on the
`osc8` capability, so the sidebar path becomes a clickable `file://…/x.ts#L42`
link only where the terminal forwards it.

Override per feature in `agent/pretty.json`:

```json
{ "terminal": { "vt": "auto" } }
{ "terminal": { "vt": "off" } }
{ "terminal": { "vt": { "osc133": true, "kittyGraphics": false } } }
```

Detection order: the headless guard first (`!isTTY`, `--mode rpc|print|json`,
`TERM=dumb`, `CI` all force everything off, overriding the config), then `off`,
then the env heuristics (`TERM_PROGRAM`, `KITTY_WINDOW_ID`, `WEZTERM_PANE`,
`GHOSTTY_RESOURCES_DIR`, `TMUX`, `ZELLIJ`). A multiplexer suppresses what it does
not forward (image graphics, focus reporting, OSC 133/9;4) unless a per-feature
override re-enables it.

The snapshot is published into the `Symbol.for("pi.vt.state")` registry, so
devtools and the bash tool gate on the same answer instead of each probing.

- **Progress** — indeterminate while thinking or a tool runs, measured for batch
  work, error briefly on a failed tool, cleared when the turn settles.
- **Focus** (`focus.ts`) — attaches a passive stdin listener for `CSI I`/`CSI O`
  only when `dec1004` is enabled and stdin is a TTY, publishes `focused` to the
  shared registry, and removes the listener plus disables DEC 1004 on shutdown and
  `/reload` so listeners never stack.
- **Teardown** — `session_shutdown` clears `OSC 9;4`, restores DEC 1004 and
  deletes any graphics placement.
