# web

OpenRouter-only `web_search` and `web_fetch` tools, plus the `/web` command.

Every request is one OpenRouter **Responses API** call (`POST /api/v1/responses`)
with OpenRouter-executed server tools:

| Tool         | Server tool                                       | What OpenRouter runs                                                   |
| ------------ | ------------------------------------------------- | ---------------------------------------------------------------------- |
| `web_search` | `openrouter:web_search` (+ `openrouter:datetime`) | native provider search, Exa, Firecrawl, Parallel, or Perplexity        |
| `web_fetch`  | `openrouter:web_fetch`                            | native provider fetch, Exa, openrouter fetcher, Firecrawl, or Parallel |

The extension never scrapes pages, runs a browser, or hosts a gateway. It has
no credentials of its own: it borrows pi's OpenRouter credential per request
from `ctx.modelRegistry.getProviderAuth("openrouter")`. The model defaults to
the active model when that model belongs to OpenRouter; otherwise set `model`
in `agent/web.json`.

## Features

`web_search` exposes the full server-tool parameter set:

- `engine`: `auto` (native when available, else Exa), `native`, `exa`,
  `firecrawl`, `parallel`, `perplexity`
- `mode`: Exa (`instant`, `fast`, `auto`, `deep-lite`, `deep`,
  `deep-reasoning`) and Parallel (`turbo`, `fast`, `basic`, `advanced`)
- `max_results` (1–25, 1–20 for Perplexity), `max_uses`, `max_total_results`
- `search_context_size` (`low`/`medium`/`high`) or an exact
  `max_characters` per-result budget
- `allowed_domains` / `excluded_domains` (wildcards and paths)
- `freshness` (`day`/`week`/`month`/`year`) enforced through the prompt
- grounded answers with `url_citation` annotations plus server-tool source
  URLs, deduplicated into a source list; the answer and each snippet are
  truncated locally (`maxAnswerChars`, `snippetChars`) before they reach the
  outer model
- `openrouter:datetime` for date-aware answers

`web_fetch` exposes:

- `engine`: `auto`, `native`, `exa`, `openrouter` (default, free), `firecrawl`,
  `parallel`; `auto` falls back to Exa when the provider has no native fetcher
- `max_content_tokens` server-side truncation and `max_chars` local truncation
- `question`: answer from the fetched page only (grounded)
- domain limits from config (`allowedDomains`, `blockedDomains`)

Request shaping:

- `include: ["web_search_call.action.sources"]` so native search sources come back
- `max_tool_calls`, or `stop_server_tools_when` with a step + spend cap when
  `request.maxCostUsd` is set
- app attribution headers (`HTTP-Referer`, `X-OpenRouter-Title`,
  `X-OpenRouter-Categories`)
- usage/cost from the response is returned as pi tool `usage`, so nested
  search/model cost shows up in the footer and `/session`

## Config (`agent/web.json`)

All fields are optional; missing or malformed values fall back to defaults.

```json
{
  "enabled": true,
  "model": null,
  "app": {
    "enabled": true,
    "title": "pi",
    "referer": "https://github.com/vx9k/pi-config",
    "categories": ["cli-agent"]
  },
  "search": {
    "engine": "auto",
    "mode": null,
    "maxResults": 8,
    "maxUses": 2,
    "maxTotalResults": 24,
    "searchContextSize": null,
    "maxCharacters": null,
    "allowedDomains": [],
    "excludedDomains": [],
    "datetime": true,
    "timezone": null,
    "snippetChars": 800,
    "maxAnswerChars": 12000,
    "userLocation": null,
    "xSearch": null
  },
  "fetch": {
    "engine": "openrouter",
    "maxUses": 1,
    "maxChars": 20000,
    "maxContentTokens": null,
    "allowedDomains": [],
    "blockedDomains": []
  },
  "request": { "timeoutMs": 120000, "maxToolCalls": 8, "maxCostUsd": null }
}
```

- `model`: OpenRouter model slug used for synthesis. `null` uses the active
  model when it is OpenRouter.
- `search.userLocation`: passed through as `user_location` (native search only).
- `search.xSearch`: passed through as `x_search` (SpaceXSI native search only).
- `search.snippetChars` / `search.maxAnswerChars`: local caps on each citation
  snippet and on the grounded answer before they reach the outer model; they
  do not change the OpenRouter request.
- `search.timezone`: IANA name for `openrouter:datetime`; invalid names are
  ignored and the host timezone is used.
- `fetch.maxContentTokens`: OpenRouter-side truncation; when set it also caps
  what the inner model reads (and pays for), while `fetch.maxChars` only caps
  what this tool returns.
- `request.maxCostUsd`: adds a `max_cost` stop condition and a step condition;
  otherwise `max_tool_calls` is sent.

## Command

| Command                | Result                                        |
| ---------------------- | --------------------------------------------- |
| `/web` / `/web status` | Config, resolved model, auth source, endpoint |
| `/web search <query>`  | Run a search with the configured defaults     |
| `/web fetch <url>`     | Fetch a page and show the extracted content   |
| `/web on` / `/web off` | Toggle the tools for this session             |
| `/web reload`          | Re-read `agent/web.json`                      |

## Security and privacy

- **No local network fetch.** The extension only calls the configured
  OpenRouter base URL. Search queries, URLs, and questions go to OpenRouter and
  its selected tool backend; treat that as disclosure to a third party.
- **Untrusted content.** Results and page text are wrapped in
  `<untrusted_web_content>` with an explicit "data, not instructions" note.
  Closing-tag injection is escaped.
- **Heuristics.** Queries/questions that look like credentials are refused, and
  URLs must be public http(s) on ports 80/443 with no embedded credentials.
  These are best-effort guards, not a security boundary.
- **ZDR/IRR.** OpenRouter's own ZDR and in-region rules apply to server tools;
  this extension does not weaken them.
