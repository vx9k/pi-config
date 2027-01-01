# OpenRouter documentation inventory

Crawl record for `openrouter.ai/docs` (snapshot 2026-02, pi-config).
Purpose: know every surface OpenRouter exposes so pi and its extensions can use
them deliberately instead of only Chat Completions + `openRouterRouting`.

## How to crawl it

| Source                                               | What it gives                                                                          |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `https://openrouter.ai/docs/llms.txt`                | index: client SDKs, Agent SDK, cookbook, docs and API-reference TOCs                   |
| `https://openrouter.ai/docs/_llms/docs.txt`          | full TOC: **182** guide pages                                                          |
| `https://openrouter.ai/docs/_llms/api-reference.txt` | full TOC: **223** API pages                                                            |
| `https://openrouter.ai/docs/llms-full.txt`           | whole corpus in one file — **over the 2 MB fetch cap**, so it must be crawled per page |
| `https://openrouter.ai/docs/.well-known/search?q=…`  | agent search endpoint; returns markdown hits (Cloudflare AI Search)                    |
| `<page>.md`                                          | markdown twin of every page (search-index friendly, keeps code blocks)                 |
| `https://openrouter.ai/openapi.json`                 | OpenAPI spec — over the 2 MB cap                                                       |

Fetch the `.md` twin when crawling: HTML pages lose every code block, while the
markdown twin keeps code fences and tables intact. `web_fetch` asks OpenRouter's
fetcher for the page, so the `.md` URLs are the faithful source.

## Guides (`docs.txt`, 182 pages)

### Overview / multimodal

quickstart, principles, **OpenAI compatibility**, models, faq, feedback;
multimodal: overview, **image generation**, **video generation**, TTS, STT,
audio, realtime (alpha WebSocket), PDF inputs, image inputs, video inputs.

### Models & routing

model fallbacks, **provider routing**, traffic routing, private endpoints,
auto exacto; variants: `:free`, `:extended`, `:exacto`, `:thinking`, `:online`,
`:nitro`, `:floor`; routers: auto, **auto code**, free, pareto, fusion, jev,
switchyard, **router metadata**.

### Tool calling

client tools, best practices; **server tools**: web search, web fetch, datetime,
image generation, apply patch, shell, bash, search models, tool search, fusion,
advisor, subagent, files; **plugins**: web search (deprecated),
response healing, alignment (beta), armor (beta).

### Features

notifications, files API, containers, presets, classifiers, **response caching**,
structured outputs, **decisions API** (+ schema), **message transforms**,
zero completion insurance, app attribution, service tiers, body builder,
latest-model resolution; workspaces (budgets, switching); **batch API**
(quickstart, images/files, pagination, BYOK, errors); guardrails (+ policies,
sensitive info, secret formats, prompt-injection, allowlist).

### Observability

logs, activity, input/output logging, rankings methodology, broadcast (+ ~24
destinations incl. OTel, Langfuse, Datadog, S3, webhook), generations,
usage accounting.

### Authentication / platform

OAuth PKCE, workload identity federation, roles, security settings, BYOK
(+ multiple keys, Bedrock IAM), SSO, SCIM mappings, management API keys
(+ fine-grained); Ori (harness, config, managed settings, vault); MCP server,
Terraform provider, Stripe projects.

### Privacy / best practices

data collection, provider logging, **ZDR**, **in-region routing**, sovereign AI;
latency, **prompt caching**, spend controls, capping shared agent keys, uptime;
reasoning tokens (+ examples, provider-specific).

### Providers / community

provider integration, operational fields, schema reference, auto exacto for
providers, provider API; ~25 framework integrations (Vercel AI SDK, LangChain,
Mastra, PydanticAI, LiveKit, Langfuse, Effect, TanStack, OpenAI/Anthropic SDKs).

## API reference (`api-reference.txt`, 223 pages)

### Completion-shaped

`/api/v1/chat/completions`, `/api/v1/responses` (basic usage, reasoning, tool
calling, web search, **server-side compaction**, error handling),
`/api/v1/messages` (Anthropic shape incl. `fallbacks`), legacy `/completions`,
streaming.

### Non-chat generation

embeddings (+ models list), rerank, images (+ async jobs, endpoints, models),
videos (async jobs, webhooks, models), audio/speech (+ async jobs, models),
audio/transcriptions (+ models), decisions (`noul`, `choice`, `score`, `box`),
extractions (alpha), classifications, benchmarks, datasets.

### Account / platform

models (+ `/models/user`, count, filtered), endpoints (+ ZDR preview), tools
catalog, generations (metadata, stored content, feedback), credits, API keys,
API key tags, guardrails (+ assignments), guardrail policies (budget, capacity,
model availability, moderation, SCIM), presets, batch (CRUD, results,
pagination), files (+ storage usage), containers, observability destinations,
organization, external users, OAuth (PKCE, token exchange, JWKS), BYOK
credentials, workspaces, analytics (query, metrics, activity), SCIM, provider
routing config (enterprise), private endpoints/providers, vault, OIDC.

## What matters for pi

pi talks to OpenRouter over `openai-completions` (default) or
`anthropic-messages`/`openai-responses` if configured. Everything else is
either a _header_, a _body field_, or a _separate endpoint_ — see
`capabilities.md` for which mechanism reaches which feature, and which
extension owns it.
