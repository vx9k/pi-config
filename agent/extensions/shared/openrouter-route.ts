// openrouter-route.ts — cross-extension bridge for routing telemetry.
//
// The openrouter extension captures what OpenRouter's router did on the last
// request (`openrouter_metadata`, X-Generation-Id, cache status); pretty wants
// to render it. State lives in the shared globalThis bridge so independently
// loaded extension graphs agree.

import { createGlobalBridge } from "./bridge.ts";

export interface RouteSnapshot {
  /** Model slug the client asked for (may be a `~latest` alias). */
  requested: string;
  /** Routing strategy: direct, auto, fallback, alias, latest, ... */
  strategy: string;
  /** Provider slug that actually served the request, when reported. */
  provider: string | null;
  /** 1-indexed winning attempt; >1 means earlier providers failed. */
  attempt: number;
  /** Request ran on a Bring-Your-Own-Key provider credential. */
  byok: boolean;
  /** Edge region that handled the request, when reported. */
  region: string | null;
  /** Pipeline stages that materially changed the request/response. */
  pipeline: string[];
  /** `x-generation-id` of the latest response (new id on every cache hit). */
  generationId: string | null;
  /** `x-openrouter-cache-status`: HIT (free, metadata stripped) or MISS. */
  cache: "HIT" | "MISS" | null;
  /** `x-openrouter-cache-age` in seconds, on a hit. */
  cacheAge: string | null;
  /** Epoch ms of the last update, for staleness checks. */
  updatedAt: number;
}

export function emptyRoute(): RouteSnapshot {
  return {
    requested: "",
    strategy: "",
    provider: null,
    attempt: 0,
    byok: false,
    region: null,
    pipeline: [],
    generationId: null,
    cache: null,
    cacheAge: null,
    updatedAt: 0,
  };
}

function sameRoute(a: RouteSnapshot, b: RouteSnapshot): boolean {
  return (
    a.requested === b.requested &&
    a.strategy === b.strategy &&
    a.provider === b.provider &&
    a.attempt === b.attempt &&
    a.byok === b.byok &&
    a.region === b.region &&
    a.pipeline.join(",") === b.pipeline.join(",") &&
    a.generationId === b.generationId &&
    a.cache === b.cache &&
    a.cacheAge === b.cacheAge
  );
}

const routeBridge = createGlobalBridge<RouteSnapshot>(Symbol.for("pi.openrouter.route.v1"), {
  equals: sameRoute,
});

/**
 * Merge a partial update into the shared snapshot and notify listeners when
 * something actually changed. Returns true when listeners were notified.
 */
export function publishRoute(patch: Partial<RouteSnapshot>): boolean {
  const current = routeBridge.get();
  const next: RouteSnapshot = {
    ...emptyRoute(),
    ...current,
    ...patch,
    updatedAt: Date.now(),
  };
  return routeBridge.publish(next);
}

export function getRoute(): RouteSnapshot | undefined {
  return routeBridge.get();
}

/** Clear the snapshot (new session) and notify listeners. */
export function clearRoute(): void {
  routeBridge.clear();
}

/** Subscribe to route changes; returns the unsubscribe function. */
export function onRouteChange(
  listener: (route: RouteSnapshot | undefined) => void,
): () => void {
  return routeBridge.subscribe(listener);
}
