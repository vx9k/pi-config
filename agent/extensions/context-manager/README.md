# context-manager

Context-management extension for pi. Three features that complement built-in
compaction:

1. **Persistent memory** — project-scoped and global notes in
   `~/.pi/agent/memory/`, injected as a `<memory>` system-prompt section.
   Managed by the `memory` tool (LLM) and `/memory` command (you).
2. **Stale tool-result pruning** — when context usage reaches a threshold, old
   bulky tool results are replaced with short placeholders via branch-local
   `context_edit` entries. The original results stay in the session file and
   TUI transcript; only future model context is trimmed.
3. **`/context`** — shows usage, projection/tool-result stats, memory counts,
   pruning settings, and file paths.

## Files

- `index.ts` — extension entry (events, tool, commands)
- `config.ts` — config parser (pure)
- `memory.ts` — note store + prompt formatting (pure)
- `prune.ts` — pruning planner (pure)
- `test/` — `node --test` suites

## Config

Optional JSON at `~/.pi/agent/context-manager.json` (defaults shown):

```json
{
  "memory": {
    "enabled": true,
    "maxNoteChars": 600,
    "maxNotesPerScope": 50,
    "maxInjectedChars": 3500
  },
  "prune": {
    "enabled": true,
    "atPercent": 60,
    "keepRecentToolResults": 6,
    "minChars": 1200,
    "maxPrunedChars": 320,
    "maxPerTurn": 6
  }
}
```

Invalid or missing fields fall back to defaults. Reload pi (or `/reload`) to
pick up config edits.

## Commands

- `/context` — context usage and plugin stats
- `/memory` — list notes
- `/memory add <text>` — add project note
- `/memory replace <id> <text>` — update project note
- `/memory forget <id>` — remove project note (falls back to global)
- Prefix any editing command with `--global` to target global notes.

## Tests

```bash
node --test test/*.test.ts
```
