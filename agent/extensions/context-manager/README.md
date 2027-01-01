# context-manager

Context-management extension for pi: persistent memory, a model-aware
auto-compaction engine, and `/stats` accounting.

1. **Persistent memory** — project/global notes in `~/.pi/agent/memory/`
   injected as a `<memory>` system-prompt section. Managed with the `memory`
   tool and `/memory` command.
2. **Auto-compaction** — one toggle (`autoCompact`) selects the policy; all
   token thresholds, output reserve, epoch-mask target, cooldown and escalation
   decisions are derived from the active model and observed turn growth.
3. **`/stats`** — context usage, the computed compaction plan, escalation
   counters, token/cost/cache accounting, memory counts, and file paths.

## Files

- `index.ts` — extension entry (events, tools, commands)
- `compaction.ts` — dynamic threshold/cooldown/escalation policy (pure)
- `config.ts` — config parser + legacy migration warnings (pure)
- `mask.ts` — deterministic observation-masking planner (pure)
- `prune.ts` — legacy zero-LLM placeholder planner (pure)
- `memory.ts` — note store + prompt formatting (pure)
- `session-usage.ts` — token/cost/cache aggregation + formatting (pure)
- `test/` — `node --test` suites

## Config

Optional JSON at `~/.pi/agent/context-manager.json` (defaults shown):

```json
{
  "autoCompact": "auto",
  "memory": {
    "enabled": true,
    "maxNoteChars": 1200,
    "maxNotesPerScope": 50,
    "maxInjectedChars": 3500
  }
}
```

### `autoCompact`

| Value          | Behavior                                                                  |
| -------------- | ------------------------------------------------------------------------- |
| `off`          | Manual `/compact` only; no automatic masking or summarization.            |
| `auto`         | Default. Escalate when projected usage reaches the model-derived trigger. |
| `aggressive`   | Compact earlier to reduce spend/latency on long sessions.                 |
| `conservative` | Keep raw context longer; compact only near the safety ceiling.            |

No token numbers are configured. For the active model:

- `output_reserve` comes from `model.maxTokens`, clamped to 2–25% of the
  window (a proportional fallback when metadata is missing).
- `effective_budget = contextWindow - output_reserve`.
- Trigger/target ratios depend on the mode **and** window class: small windows
  (≤64k) get tighter headroom; large windows (≥512k) get an explicit latency/
  cost ceiling so a 1M window never waits until ~850k for one huge pass.
- The trigger/target are rounded to 1k tokens.
- `cooldownTurns` is derived from the gap and recent prompt-token growth
  (bounded 2–8 turns), preventing back-to-back passes and cache thrash.

`/stats auto off|auto|aggressive|conservative` updates the file in place.

### Legacy keys

Existing `prune.*` keys (`atPercent`, `maxPerTurn`, `keepRecentToolResults`,
`minChars`, `maxPrunedChars`, `enabled`) and `mask.*` caps remain readable. When
`autoCompact` is absent they produce a one-time migration warning in `/stats`;
once `autoCompact` is present they are honored only as masking/pruning caps.
No memory paths or caps are rewritten.

## Escalation ladder

At `turn_end`, projected usage includes one turn of observed growth:

1. **Mask** — one epoch batch replaces superseded read/grep/bash/find results
   with deterministic 1-line tombstones, down to the computed target. Recent
   turns, active errors, user/assistant text, and already-edited targets are
   protected. A legacy prune pass may run in the same batch for other bulky
   results.
2. **Summarize** — only if the projected post-mask value still exceeds
   `summarizeAtTokens`; calls `ctx.compact()` with preservation instructions
   for static prefix layers, active todos/TDD failures, `path:line` pointers,
   and recent errors.
3. **Stop** as soon as usage is at/below the target deadband.

Before summarization a hidden-ref checkpoint
(`refs/pi/checkpoints/<worktree>/<id>`) is created when the workspace is a git
repository. It never touches HEAD, the index, or the branch. Compaction failures
open a circuit breaker with exponential cooldown; concurrent passes are blocked
until `session_compact`/`session_compact_failed`.

Observation masking is deterministic: stable tombstone strings, no timestamps
or PIDs, and content-addressed targets from the session projection.

## Commands

- `/stats` (alias `/context`) — context/cost/cache accounting, computed plan,
  escalation stats (`masked_batches`, `llm_compactions`, `tokens_saved`,
  `compaction_cost_usd`), memory counts, config path, migration warnings.
- `/stats auto <mode>` — change `autoCompact` without editing JSON.
- `/memory` — list notes; `add`, `replace`, `forget`; prefix `--global`.
- Epistemic memory: `/memory status|search|stale|prune|export`.

The TUI status line shows the active mode and computed
`trigger → target` next to context usage (via the shared compaction-status
bridge; `pretty` renders it when installed).

## Accounting

`/stats` reports prompt-cache effectiveness from branch usage records:

```
Context usage: 41,208 / 300,000 tokens (13.7%)
Tokens: 18 requests · 1.2M prompt · 84k output · 1.3M billed
Cost: $2.104 total (input $0.412, output $1.692)
Cache: 68% of prompt tokens from cache · 812k read / 96k written · saved ~$0.51
autoCompact: auto · medium window · trigger 139k → target 97k (summarize only below 115k)
Compaction stats: 2 mask batch(es), 1 LLM compaction(s), ~48k tokens saved, $0.0031 compaction cost
```

Cache savings compare cache-read tokens with the registry's uncached input
price, minus the billed cache-read cost. Unpriceable models are skipped rather
than over-claimed.

The native pi trigger (`compaction.reserveTokens` in `settings.json`) remains
only as a last-resort fallback; `agent/settings.json` sets it to `0` so early
escalation is owned by this extension. Native `keepRecentTokens` still bounds
the final summarization slice.

## Tests

```bash
node --test test/*.test.ts
```

Covers small/medium/large window plans, mode ordering, no `48k` constant,
projected growth, cooldown, mask-before-summarize escalation, deterministic
tombstones, config migration, and token/cost accounting.
