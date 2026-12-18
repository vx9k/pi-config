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
3. **`/context`** — shows usage, projection/tool-result stats, token/cost/cache
   accounting, memory counts, pruning settings, and file paths.

## Files

- `index.ts` — extension entry (events, tool, commands)
- `config.ts` — config parser (pure)
- `memory.ts` — note store + prompt formatting (pure)
- `prune.ts` — pruning planner (pure)
- `session-usage.ts` — session token/cost/cache aggregation + formatting (pure)
- `test/` — `node --test` suites

## Config

Optional JSON at `~/.pi/agent/context-manager.json` (defaults shown):

```json
{
  "memory": {
    "enabled": true,
    "maxNoteChars": 1200,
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

- `/context` — context usage, plugin stats, and session cost/cache accounting:
- `/memory` — list notes
- `/memory add <text>` — add project note
- `/memory replace <id> <text>` — update project note
- `/memory forget <id>` — remove project note (falls back to global)
- Prefix any editing command with `--global` to target global notes.

`/context` reports prompt-cache effectiveness from the branch's usage records:

```
Context usage: 41,208 / 300,000 tokens (13.7%)
Tokens: 18 requests · 1.2M prompt · 84k output · 1.3M billed
Cost: $2.104 total (input $0.412, output $1.692)
Cache: 68% of prompt tokens from cache · 812k read / 96k written · saved ~$0.51
```

The saved figure compares cache-read tokens against the model's uncached input
price from the registry, minus what they were billed, summed across every model
used on the branch. Models the registry cannot price are skipped (savings then
read `unknown` rather than over-claiming). OpenRouter's own `cache_discount` is
not needed for this.

For prompts that would otherwise overflow the window, the `openrouter`
extension's `contextCompressionAtPercent` safety net is the last line of
defence above this extension's pruning.

## Tests

```bash
node --test test/*.test.ts
```
