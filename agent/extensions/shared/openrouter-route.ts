// openrouter-route.ts — tiny cross-extension bridge for routing telemetry.
//
// The openrouter extension captures what OpenRouter's router did on the last
// request (`openrouter_metadata`, X-Generation-Id, cache status); pretty wants
// to render it. Extensions are separate module graphs, so state lives on
// `globalThis` under a registered symbol and is shared no matter how many times
// a module instance is loaded (reload, separate bundling, ...).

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

interface RouteBridge {
  snapshot: RouteSnapshot | undefined;
  listeners: Set<(route: RouteSnapshot | undefined) => void>;
}

const BRIDGE_KEY = Symbol.for("pi.openrouter.route.v1");

function bridge(): RouteBridge {
  const holder = globalThis as unknown as Record<symbol, RouteBridge | undefined>;
  let current = holder[BRIDGE_KEY];
  if (!current) {
    current = { snapshot: undefined, listeners: new Set() };
    holder[BRIDGE_KEY] = current;
  }
  return current;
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

function sameRoute(a: RouteSnapshot | undefined, b: RouteSnapshot | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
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

/**
 * Merge a partial update into the shared snapshot and notify listeners when
 * something actually changed. Returns true when listeners were notified.
 */
export function publishRoute(patch: Partial<RouteSnapshot>): boolean {
  const store = bridge();
  const next: RouteSnapshot = {
    ...emptyRoute(),
    ...store.snapshot,
    ...patch,
    updatedAt: Date.now(),
  };
  if (sameRoute(store.snapshot, next)) return false;
  store.snapshot = next;
  for (const listener of store.listeners) {
    try {
      listener(next);
    } catch {
      // A broken listener must not break request shaping.
    }
  }
  return true;
}

export function getRoute(): RouteSnapshot | undefined {
  return bridge().snapshot;
}

/** Clear the snapshot (new session) and notify listeners. */
export function clearRoute(): void {
  const store = bridge();
  if (!store.snapshot) return;
  store.snapshot = undefined;
  for (const listener of store.listeners) {
    try {
      listener(undefined);
    } catch {
      // ignore
    }
  }
}

/** Subscribe to route changes; returns the unsubscribe function. */
export function onRouteChange(
  listener: (route: RouteSnapshot | undefined) => void,
): () => void {
  const store = bridge();
  store.listeners.add(listener);
  return () => store.listeners.delete(listener);
}
