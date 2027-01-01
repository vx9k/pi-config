# openrouter

Request shaping and routing telemetry for every request pi sends to the
`openrouter` provider. Config: `<agentDir>/openrouter.json`. Command:
`/openrouter`.

`models.json` already covers static per-model knobs (`openRouterRouting`,
`samplingParams`, `compat`). This extension covers what is global or dynamic:
one place to set provider routing, plugins, model fallbacks, service tiers,
app attribution, response caching and server tools for all OpenRouter models,
plus visibility into what the router decided.

## What it touches

| Hook                      | Effect                                                                                                                                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `before_provider_headers` | `HTTP-Referer`, `X-OpenRouter-Title`, `X-OpenRouter-Categories`, `X-OpenRouter-App-Visibility`, `X-OpenRouter-Metadata: enabled`, `X-OpenRouter-Cache[-TTL]`, `x-session-id` (deletes it when `sessionId` is off) |
| `before_provider_request` | `provider`, `models`, `plugins`, `service_tier`, `session_id`/`prompt_cache_key`, `cache_control`, server tools in `tools` + `max_tool_calls`                                                                     |
| `after_provider_response` | captures `x-generation-id`, `x-openrouter-cache-status`, `x-openrouter-cache-age`                                                                                                                                 |
| `provider_stream_event`   | captures `openrouter_metadata` from the final stream chunk                                                                                                                                                        |

Every hook is a no-op for models whose `provider` is not `openrouter`.

## Config

```json
{
  "enabled": true,
  "app": {
    "enabled": true,
    "name": "pi",
    "referer": "https://example.com",
    "categories": ["cli-agent"],
    "visibility": "hidden"
  },
  "routing": {
    "provider": { "require_parameters": true, "data_collection": "deny" },
    "models": ["deepseek/*", "z-ai/*"],
    "byThinkingLevel": { "high": { "sort": "throughput" }, "off": { "sort": "price" } },
    "serviceTier": null,
    "fallbacks": { "enabled": true, "models": ["moonshot/kimi-k2", "z-ai/glm-5"], "sortPartitionNone": true }
  },
  "plugins": {
    "responseHealing": false,
    "contextCompression": false,
    "contextCompressionAtPercent": 85,
    "webSearch": false,
    "extra": []
  },
  "serverTools": [],
  "maxToolCalls": null,
  "sessionId": true,
  "routerMetadata": true,
  "responseCache": { "enabled": false, "ttlSeconds": 300 },
  "promptCaching": {
    "enabled": true,
    "ttl": "5m",
    "anthropic": true,
    "openaiExplicit": false,
    "cacheWrites": "auto",
    "ephemeralModels": [],
    "promptCacheKey": false
  }
}
```

- `routing.provider` is the OpenRouter `provider` object (`sort`, `order`,
  `only`, `ignore`, `quantizations`, `require_parameters`, `data_collection`,
  `zdr`, `max_price`, `preferred_min_throughput`, `preferred_max_latency`).
  It applies only to models matching `routing.models` (glob, matched against
  both `model-id` and `provider/model-id`); `byThinkingLevel` overlays it per
  pi thinking level.
- `routing.fallbacks` sends `models: [primary, ...fallbacks]`; the primary is
  never repeated in the tail. `sortPartitionNone` sorts endpoints across all
  fallback models instead of per model.
- `plugins` maps to the OpenRouter `plugins` array (`web`, `response-healing`,
  `context-compression`). `contextCompressionAtPercent` arms the
  `context-compression` plugin only once `ctx.getContextUsage().percent` reaches
  that value, so prompts that would overflow the model window are middle-out
  compressed instead of failing; `contextCompression: true` keeps it always on
  and `null` disables the net. `plugins.extra` passes raw entries through, e.g.
  `{"id":"alignment","rules":[{"rule":"…","watch":["tool_calls"]}],"mode":"audit"}`
  or `{"id":"armor","classifier_context":{…}}`. Plugins are only sent on
  `openai-completions` and `openai-responses` requests.
- `serverTools` appends OpenRouter-executed tools (`openrouter:web_search`,
  `openrouter:datetime`, `openrouter:web_fetch`, …). OpenRouter runs them
  server-side and returns the result to the model, so pi never sees the call.
- `responseCache` adds `X-OpenRouter-Cache`/`-TTL`; only successful responses
  are cached, cache hits bill zero and strip `openrouter_metadata`.
- `sessionId` pins sticky provider routing and groups generations in the Logs
  Sessions view (needs the OpenRouter privacy setting that stores sessions).
  It is clamped to OpenRouter's 256-character limit; blank ids are omitted.
- `promptCaching` adds a **top-level `cache_control: {"type":"ephemeral"}`**
  auto-breakpoint for Anthropic models (one breakpoint, below the four-explicit
  limit), with `ttl: "1h"` opt-in for long sessions. OpenAI routes cache
  automatically; `openaiExplicit: true` additionally sends the top-level
  OpenAI breakpoint. `cacheWrites: "off"` suppresses explicit breakpoints, and
  `ephemeralModels` globs (matched against `model-id` and
  `provider/model-id`) skip caching for one-shot leaf calls. Implicit providers
  (Gemini/Grok/other) are never given redundant breakpoints.
  When `sessionId` is off and `promptCacheKey` is on, a stable
  `prompt_cache_key` fallback is sent on chat/responses APIs.
- `promptCaching` mutations preserve the four prefix layers: system prompt,
  deterministic tool schemas, stable memory/repo anchor, then append-only
  history. The breakpoint is a provider field, not a message rewrite.

## Command

```
/openrouter            status incl. last route, generation id, cache hit
/openrouter last       raw route metadata as JSON
/openrouter on|off     toggle shaping for this session
/openrouter reload     re-read <agentDir>/openrouter.json
```

## Notes

- `openrouter_metadata` is additive: unknown pipeline stages are kept as
  `type:name` labels and unknown fields are ignored.
- Cache hits never carry `openrouter_metadata`, so a cache hit shows the last
  miss's route.
- Attribution creates an app page on first use. `visibility: "hidden"` keeps a
  new app out of public rankings; it cannot be changed later by a request.
