// telemetry.ts — optional, dependency-free tracing hook shared by extensions.
//
// MCP, LSP and devtools emit structured spans (name, attributes, duration,
// outcome) through this module. With no sink registered it is a no-op that
// costs a couple of microseconds, so it is always safe to call. An
// OpenTelemetry adapter (or any other exporter) plugs in by calling
// `setTelemetrySink()`; nothing in the emitting extensions imports OTel.
//
// Spans are deliberately flat: no parent/child graph is maintained here. A
// sink that wants a hierarchy can correlate by the `traceId`-style attributes
// a caller puts on the span, keeping the core independent of any SDK.

/** Attribute values a span may carry (flat, JSON-ish, no nested objects). */
export type SpanAttributeValue = string | number | boolean;

export interface TelemetrySpanEvent {
  /** Dotted span name, e.g. "mcp.request", "lsp.request", "mcp.cache". */
  name: string;
  /** Low-cardinality attributes; callers must never put secrets here. */
  attributes: Readonly<Record<string, SpanAttributeValue>>;
  /** Wall-clock duration of the operation, when it measured one. */
  durationMs?: number;
  /** "ok" for a completed operation, "error" for a failed one. */
  outcome?: "ok" | "error";
}

export type TelemetrySink = (event: TelemetrySpanEvent) => void;

interface TelemetryBridge {
  sink?: TelemetrySink | undefined;
  dropped: number;
}

// A globalThis symbol keeps separate extension module graphs in agreement: the
// MCP and LSP extensions are loaded independently, so a module-level variable
// would give each its own sink slot.
const BRIDGE_KEY = Symbol.for("pi.telemetry.bridge");

function bridge(): TelemetryBridge {
  const scope = globalThis as { [BRIDGE_KEY]?: TelemetryBridge };
  const existing = scope[BRIDGE_KEY];
  if (existing) return existing;
  const created: TelemetryBridge = { dropped: 0 };
  scope[BRIDGE_KEY] = created;
  return created;
}

/** Install (or remove) the process-wide sink. Returns the previous sink. */
export function setTelemetrySink(sink: TelemetrySink | undefined): TelemetrySink | undefined {
  const state = bridge();
  const previous = state.sink;
  state.sink = sink;
  return previous;
}

/** Whether an exporter is currently attached. */
export function hasTelemetrySink(): boolean {
  return bridge().sink !== undefined;
}

/**
 * Emit one span. Never throws: a faulty sink is detached so a broken exporter
 * cannot break tool calls.
 */
export function emitTelemetry(event: TelemetrySpanEvent): void {
  const state = bridge();
  const sink = state.sink;
  if (!sink) return;
  try {
    sink(event);
  } catch {
    state.sink = undefined;
    state.dropped += 1;
  }
}

/** A span started by {@link startTelemetrySpan}. */
export interface TelemetrySpan {
  /** Finish the span; `attributes` and `outcome` are merged into the event. */
  end(outcome?: "ok" | "error", attributes?: Readonly<Record<string, SpanAttributeValue>>): void;
  /** Add an attribute without ending the span. */
  set(attributes: Readonly<Record<string, SpanAttributeValue>>): void;
}

/**
 * Start a span. `performance.now()` is monotonic, so concurrent spans do not
 * depend on the wall clock. The returned span ends at most once.
 */
export function startTelemetrySpan(
  name: string,
  attributes: Readonly<Record<string, SpanAttributeValue>> = {},
): TelemetrySpan {
  const started = performance.now();
  const collected: Record<string, SpanAttributeValue> = { ...attributes };
  let ended = false;
  return {
    set(extra) {
      if (ended) return;
      Object.assign(collected, extra);
    },
    end(outcome, extra) {
      if (ended) return;
      ended = true;
      if (extra) Object.assign(collected, extra);
      emitTelemetry({
        name,
        attributes: collected,
        durationMs: Math.round((performance.now() - started) * 1000) / 1000,
        ...(outcome ? { outcome } : {}),
      });
    },
  };
}

/** Cheap, allocation-free timer helper for callers that only need a duration. */
export function elapsedMs(started: number): number {
  return Math.round((performance.now() - started) * 1000) / 1000;
}
