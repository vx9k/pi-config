// index.ts — OpenRouter request shaping + routing telemetry for pi.
//
// pi's models.json covers static per-model knobs (openRouterRouting,
// samplingParams). This extension adds the parts that are dynamic or global:
//
//   - before_provider_headers: app attribution, router metadata opt-in,
//     response-cache opt-in, session id
//   - before_provider_request: provider routing, plugins, model fallbacks,
//     service tier, server tools
//   - after_provider_response / provider_stream_event: capture X-Generation-Id
//     and openrouter_metadata so /openrouter can explain what the router did
//
// Only requests to the `openrouter` provider are touched; every hook returns
// undefined (no-op) otherwise.
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { clearRoute, publishRoute } from "../shared/openrouter-route.ts";
import { loadConfig, type OpenRouterConfig } from "./config.ts";
import {
  PROVIDER_APIS,
  appendServerTools,
  buildBodyPatch,
  buildHeaders,
  describeRoute,
  normalizeApi,
  parseRouterMetadata,
  type ModelRef,
  type RouteInfo,
} from "./plan.ts";

const PROVIDER = "openrouter";

interface RouteState {
  route: RouteInfo | null;
  generationId: string | null;
  cacheStatus: string | null;
  cacheAge: string | null;
  requests: number;
}

function emptyState(): RouteState {
  return { route: null, generationId: null, cacheStatus: null, cacheAge: null, requests: 0 };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function headerValue(headers: Record<string, unknown>, name: string): string | null {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && typeof value === "string") return value;
  }
  return null;
}

export default function openrouterExtension(pi: ExtensionAPI): void {
  let config: OpenRouterConfig = loadConfig(getAgentDir());
  let sessionEnabled = config.enabled;
  let state = emptyState();

  const active = (ctx: ExtensionContext): boolean =>
    config.enabled && sessionEnabled && ctx.model?.provider === PROVIDER;

  const modelRef = (ctx: ExtensionContext): ModelRef | null => {
    const model = ctx.model;
    if (!model) return null;
    return { id: model.id, provider: model.provider, api: (model as { api?: string }).api };
  };

  pi.on("session_start", () => {
    state = emptyState();
    clearRoute();
  });

  // Mirror the captured route into the shared bridge so other extensions (the
  // pretty sidebar) can render it without importing this extension.
  const publish = (): void => {
    const route = state.route;
    publishRoute({
      requested: route?.requested ?? "",
      strategy: route?.strategy ?? "",
      provider: route?.provider ?? null,
      attempt: route?.attempt ?? 0,
      byok: route?.isByok ?? false,
      region: route?.region ?? null,
      pipeline: route?.pipeline ?? [],
      generationId: state.generationId,
      cache: state.cacheStatus === "HIT" ? "HIT" : state.cacheStatus === "MISS" ? "MISS" : null,
      cacheAge: state.cacheAge,
    });
  };

  pi.on("before_provider_headers", (event, ctx) => {
    if (!active(ctx)) return;
    const sessionId = ctx.sessionManager.getSessionId();
    for (const [name, value] of Object.entries(buildHeaders(config, sessionId))) {
      event.headers[name] = value;
    }
    // pi sends x-session-id to OpenRouter by default; honor an explicit opt-out
    // so disabled sessions are not pinned to a sticky provider.
    if (!config.sessionId) event.headers["x-session-id"] = null;
  });

  pi.on("before_provider_request", (event, ctx) => {
    const model = modelRef(ctx);
    if (!active(ctx) || !model) return;
    const payload = asRecord(event.payload);
    const api = normalizeApi(model.api);
    let changed = false;

    const patch = buildBodyPatch({
      config,
      model,
      thinkingLevel: ctx.thinkingLevel ?? null,
      sessionId: ctx.sessionManager.getSessionId(),
      contextPercent: ctx.getContextUsage()?.percent ?? null,
    });

    if (patch["provider"]) {
      payload["provider"] = { ...asRecord(payload["provider"]), ...asRecord(patch["provider"]) };
      changed = true;
    }
    for (const key of ["models", "plugins", "service_tier", "session_id", "prompt_cache_key", "cache_control"]) {
      if (patch[key] !== undefined) {
        payload[key] = patch[key];
        changed = true;
      }
    }

    if (config.serverTools.length > 0 && PROVIDER_APIS.has(api)) {
      const tools = appendServerTools(payload["tools"], config.serverTools);
      if (tools) {
        payload["tools"] = tools;
        changed = true;
      }
      if (config.maxToolCalls !== null && payload["max_tool_calls"] === undefined) {
        payload["max_tool_calls"] = Math.min(30, Math.max(1, config.maxToolCalls));
        changed = true;
      }
    }

    if (!changed) return;
    state.requests++;
    return payload;
  });

  pi.on("after_provider_response", (event, ctx) => {
    if (!active(ctx)) return;
    const headers = asRecord(event.headers);
    const generationId = headerValue(headers, "x-generation-id");
    const cacheStatus = headerValue(headers, "x-openrouter-cache-status");
    const cacheAge = headerValue(headers, "x-openrouter-cache-age");
    if (generationId) state.generationId = generationId;
    if (cacheStatus) state.cacheStatus = cacheStatus;
    if (cacheAge) state.cacheAge = cacheAge;
    if (generationId || cacheStatus) publish();
  });

  pi.on("provider_stream_event", (event, ctx) => {
    if (!active(ctx)) return;
    const route = parseRouterMetadata(event.data);
    if (route) {
      state.route = route;
      publish();
    }
  });

  const status = (ctx: ExtensionContext): string => {
    const lines = [
      `openrouter: ${config.enabled ? "enabled" : "disabled in config"}${
        sessionEnabled ? "" : " (session off)"
      }`,
      `model: ${ctx.model?.provider ?? "?"}/${ctx.model?.id ?? "?"} api=${normalizeApi(
        (ctx.model as { api?: string } | undefined)?.api,
      )}`,
      `routing.provider: ${JSON.stringify(config.routing.provider)} on ${config.routing.models.join(",")}`,
      `byThinkingLevel: ${Object.keys(config.routing.byThinkingLevel).join(",") || "none"}`,
      `serviceTier: ${config.routing.serviceTier ?? "default"}`,
      `fallbacks: ${
        config.routing.fallbacks.enabled
          ? (config.routing.fallbacks.models.join(" > ") || "(none listed)")
          : "off"
      }`,
      `plugins: ${
        [
          config.plugins.webSearch ? "web" : "",
          config.plugins.responseHealing ? "response-healing" : "",
          config.plugins.contextCompression ? "context-compression" : "",
          ...config.plugins.extra.map((plugin) => (typeof plugin["id"] === "string" ? plugin["id"] : "?")),
        ]
          .filter(Boolean)
          .join(", ") || "none"
      }${
        config.plugins.contextCompressionAtPercent !== null
          ? ` (compression armed at >=${config.plugins.contextCompressionAtPercent}% ctx)`
          : ""
      }`,
      `serverTools: ${config.serverTools.join(", ") || "none"}${
        config.maxToolCalls !== null ? ` (max_tool_calls=${config.maxToolCalls})` : ""
      }`,
      `attribution: ${
        config.app.enabled ? `${config.app.name} ${config.app.referer} (${config.app.visibility})` : "off"
      }`,
      `promptCaching: ${
        config.promptCaching.enabled
          ? `${config.promptCaching.ttl} · anthropic=${config.promptCaching.anthropic ? "on" : "off"} · openaiExplicit=${
              config.promptCaching.openaiExplicit ? "on" : "off"
            } · writes=${config.promptCaching.cacheWrites}${
              config.promptCaching.ephemeralModels.length > 0
                ? ` · ephemeral=${config.promptCaching.ephemeralModels.join(",")}`
                : ""
            }`
          : "off"
      }`,
      `sessionId: ${config.sessionId ? "on" : "off"} • promptCacheKey: ${
        config.promptCaching.promptCacheKey ? "on" : "off"
      } • routerMetadata: ${
        config.routerMetadata ? "on" : "off"
      } • responseCache: ${
        config.responseCache.enabled ? `${config.responseCache.ttlSeconds}s` : "off"
      }`,
      `last route: ${state.route ? describeRoute(state.route) : "none captured"}`,
      `generation: ${state.generationId ?? "?"}${
        state.cacheStatus ? ` • cache ${state.cacheStatus}${state.cacheAge ? ` (${state.cacheAge}s)` : ""}` : ""
      } • shaped requests: ${state.requests}`,
    ];
    return lines.join("\n");
  };

  pi.registerCommand("openrouter", {
    description: "OpenRouter request shaping: status, last route, on/off, reload config",
    getArgumentCompletions: (prefix: string) =>
      ["status", "last", "on", "off", "reload", "help"]
        .filter((value) => value.startsWith(prefix))
        .map((value) => ({ value, label: value })),
    handler: (args, ctx) => {
      const sub = args.trim().toLowerCase();
      if (sub === "on" || sub === "off") {
        sessionEnabled = sub === "on";
        ctx.ui.notify(`openrouter shaping ${sessionEnabled ? "enabled" : "disabled"} for this session`, "info");
        return Promise.resolve();
      }
      if (sub === "reload") {
        config = loadConfig(getAgentDir());
        sessionEnabled = config.enabled;
        ctx.ui.notify(`openrouter config reloaded (${config.enabled ? "enabled" : "disabled"})`, "info");
        return Promise.resolve();
      }
      if (sub === "last") {
        const payload = {
          route: state.route,
          generationId: state.generationId,
          cache: state.cacheStatus ? { status: state.cacheStatus, age: state.cacheAge } : null,
        };
        ctx.ui.notify(JSON.stringify(payload, null, 2), "info");
        return Promise.resolve();
      }
      if (sub === "help") {
        ctx.ui.notify(
          [
            "/openrouter            status",
            "/openrouter last       last captured route metadata",
            "/openrouter on|off     toggle request shaping for this session",
            "/openrouter reload     re-read <agentDir>/openrouter.json",
            "Config keys: routing.{provider,models,byThinkingLevel,serviceTier,fallbacks},",
            "plugins.{responseHealing,contextCompression,webSearch,extra}, serverTools,",
            "maxToolCalls, app.{enabled,name,referer,categories,visibility},",
            "sessionId, routerMetadata, responseCache.{enabled,ttlSeconds},",
            "promptCaching.{enabled,ttl,anthropic,openaiExplicit,cacheWrites,ephemeralModels,promptCacheKey}",
          ].join("\n"),
          "info",
        );
        return Promise.resolve();
      }
      ctx.ui.notify(status(ctx), "info");
      return Promise.resolve();
    },
  });
}
