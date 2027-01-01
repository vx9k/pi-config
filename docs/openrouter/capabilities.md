# OpenRouter capabilities → pi extensions

How each OpenRouter feature can be reached from pi, which extension should own
it, and what is already done. Status legend: **done**, **next**, **later**,
**skip**.

## Mechanisms available to an extension

| Mechanism                                                            | Reach                                                                                                                        |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `before_provider_headers`                                            | add/override/delete request headers (attribution, cache, metadata, session id)                                               |
| `before_provider_request`                                            | rewrite the full provider payload (`provider`, `plugins`, `models`, `service_tier`, `session_id`, `tools`, `max_tool_calls`) |
| `after_provider_response`                                            | status + response headers (`x-generation-id`, cache status)                                                                  |
| `provider_stream_event`                                              | earliest parsed stream data (`openrouter_metadata`, usage)                                                                   |
| `models.json` `compat.openRouterRouting` / `samplingParams`          | static per-model body fields                                                                                                 |
| `ctx.modelRegistry.getProviderAuth("openrouter")`                    | API key + base URL for REST calls from a tool                                                                                |
| `ctx.modelRegistry.classify()` / `generateImages()` / `findOfType()` | decision + image models                                                                                                      |
| `pi.registerProvider` / `registerVirtualModel`                       | custom provider, per-request model routing in pi                                                                             |
| `pi.appendUsage`                                                     | record out-of-session usage (batch jobs, subagents)                                                                          |

## Status matrix

### Tool backends — `tools` + `sandbox` (**done**)

| Built-in                     | Backend                             | Extra surface                                                                                                     |
| ---------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `grep`                       | `rg --json`                         | context/before/after, multiline, `type`, case modes, `fixed`, `output: files\|count`, `hidden`, `noIgnore`, globs |
| `find`                       | `fd` (+ `fzf --filter` for `query`) | `type`, `extension`, `maxDepth`, `minSize`, `changedWithin`, `exclude`, `hidden`, `follow`, fuzzy ranking         |
| `ls`                         | `eza`                               | `long`, `tree`+`level`, `gitStatus`, `ignored`, `sort`, `all`, `dirsFirst`                                        |
| `read`/`edit`/`write`/`bash` | pi built-ins (sandbox-guarded)      | unchanged on purpose (read handles image blocks; bat adds only colour)                                            |

pi rejects duplicate tool names between extensions, so the backends live in
`tools/` and are called by the `sandbox` overrides that already own those
names; any failure returns `null` and pi's own implementation runs.

### Request shaping — `openrouter` extension (**done**)

| Feature                                                                                                                                                       | How                                                                                            | Notes                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Provider routing (`sort`, `order`, `only`, `ignore`, `quantizations`, `require_parameters`, `data_collection`, `zdr`, `max_price`, throughput/latency floors) | `provider` body object, glob-scoped per model, overlaid per thinking level                     | `routing.*` in `agent/openrouter.json`                                                     |
| Model fallbacks                                                                                                                                               | `models: [primary, …]`, `sort.partition: "none"`                                               | Anthropic Messages uses `fallbacks` (max 3, cannot combine with `models`)                  |
| Service tiers / fast mode                                                                                                                                     | `service_tier: default\|flex\|priority\|ultrafast`                                             | `:nitro`/`:floor` are the variant shortcuts                                                |
| Plugins                                                                                                                                                       | `plugins: [{id:…}]`                                                                            | `web`, `response-healing`, `context-compression`, plus raw `extra` for `alignment`/`armor` |
| Server tools                                                                                                                                                  | `tools: [{type:"openrouter:*"}]`, `max_tool_calls`                                             | executed by OpenRouter; pi never sees the tool call                                        |
| App attribution                                                                                                                                               | `HTTP-Referer`, `X-OpenRouter-Title`, `X-OpenRouter-Categories`, `X-OpenRouter-App-Visibility` | hidden by default                                                                          |
| Session pinning                                                                                                                                               | `session_id` body + `x-session-id` header                                                      | sticky provider routing + Logs sessions                                                    |
| Router metadata                                                                                                                                               | `X-OpenRouter-Metadata: enabled` → `openrouter_metadata`                                       | captured by `/openrouter last`                                                             |
| Response caching                                                                                                                                              | `X-OpenRouter-Cache[-TTL]`, `-Clear`                                                           | hits bill zero and strip metadata                                                          |
| Zero-completion insurance, ZDR, in-region routing                                                                                                             | account/guardrail settings; `provider.zdr`, `provider.data_collection`                         | no code needed                                                                             |

### Existing extensions — refactor backlog

| Extension                        | Change                                                                                                                                                                                                                                                                                                   | Priority  |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `pretty`                         | route line in the sidebar footer (`⇄ provider · strategy · attempt N · byok · region · cache HIT · pipeline`) and a compact border marker, via `shared/openrouter-route.ts`; `showRoute` toggle                                                                                                          | **done**  |
| `context-manager`                | `/context` now reports token/cost/cache accounting (share from cache, read/written tokens, estimated savings at each model's input rate); the compression safety net is armed by `openrouter` at `contextCompressionAtPercent` (default 85%) above `prune.atPercent`                                     | **done**  |
| `guard` / `sandbox` / `devtools` | Armor plugin rules so destructive tool calls are blocked before execution (hard-deny credential exfil, force-push, curl\|bash; soft-deny history rewrite, broad deletes) — ready-to-paste config and caveats in `docs/openrouter/armor-rules.md`; opt-in because it adds a classifier call per tool call | **ready** |
| `memory`                         | semantic recall via `/api/v1/embeddings` (+ rerank), replacing substring matching for large note sets                                                                                                                                                                                                    | **later** |
| `devtools` (`checks`, `review`)  | route summaries are useful in review output; batch API for repo-wide checks                                                                                                                                                                                                                              | **later** |
| `settings-menu`                  | a `openrouter.json` category (routing, plugins, attribution, cache toggles) instead of hand-editing JSON                                                                                                                                                                                                 | **later** |
| `lsp`                            | no OpenRouter surface; leave alone                                                                                                                                                                                                                                                                       | skip      |

### New capability candidates

| Idea                                                                           | OpenRouter feature                                                  | Value                                                                       |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Fallback chain per model class (fast vs deep) without pi-level model switching | `models` fallbacks + `sort.partition:none`                          | removes "provider down" stalls; keeps pi's prompt cache only on the primary |
| Auto-approve classifier for risky tool calls                                   | Decisions API (`noul`/`score`) or Armor                             | typed, calibrated verdicts instead of regex heuristics                      |
| Long-context sessions that never hard-fail                                     | `context-compression` plugin                                        | workaround when compaction reserve is exhausted                             |
| Cheapest-adequate provider selection                                           | `:floor` variant / `:nitro` variant per model in `models.json`      | cost/latency without config surgery                                         |
| Grounded answers (web extension)                                               | `openrouter:web_search` / `openrouter:web_fetch` server tools       | the repo's only web path (ZDR/IRR caveats)                                  |
| Bulk repo operations (audit N files)                                           | Batch API (~half price, 24 h)                                       | genuine cost win for non-interactive jobs                                   |
| Image/audio outputs                                                            | `/images/generations`, `/audio/speech`, STT                         | new tool surfaces, not chat-bound                                           |
| Mid-run second opinion                                                         | `openrouter:advisor` / `openrouter:fusion` / `subagent` server tool | no client implementation                                                    |
| Provider/cost analytics                                                        | `/api/v1/analytics`, `/generations`, `/credits`                     | session cost reconciliation                                                 |

## Risks / caveats

- **Server tools and plugins are beta.** Alignment rejects regional hostnames
  (`eu.`/`us.`), HIPAA workspaces, and non-admitted workspaces; Armor adds a
  classifier hop of latency; both cost extra model calls.
- **Server tools run outside ZDR's inference boundary** (sandbox tools and
  Files storage are explicitly exempt). Do not enable them for ZDR-enforced
  workloads without review.
- **Plugins are not sent on `anthropic-messages`** by this extension: only
  `openai-completions`/`openai-responses` are documented for `plugins`.
- **Fallbacks defeat pi's prompt cache** on the retry: the fallback model has
  no cache for the prefix. Prefer fallbacks for cheap/leaf calls, not for the
  main coding loop.
- **Response caching** keys on the exact body; any nondeterministic field
  (timestamps, changing `session_id`) turns it into a permanent miss.
- **`models` vs `fallbacks`** are mutually exclusive; mixing returns 400.
- **Attribution creates an app page.** `visibility: "hidden"` only applies at
  creation time and cannot be reversed by a request.

## Validation

```bash
cd ~/.pi && agent/bin/pi-extensions-ci          # all extensions + JSON configs
cd ~/.pi/agent/extensions/openrouter && npm test
```
