// bridge.ts — typed, process-wide state for cross-extension status bridges.
//
// Extensions are separate module graphs. A globalThis symbol keyed by a stable
// Symbol.for() name lets independently loaded copies (reload, separate
// bundling) share one snapshot and listener set without importing each other.
// Pure: no pi imports.

export interface GlobalBridgeOptions<T> {
  /** Equality used by publish(); defaults to Object.is. */
  equals?: (a: T, b: T) => boolean;
}

export interface GlobalBridge<T> {
  get(): T | undefined;
  /** Always assign and notify subscribers. */
  set(value: T): void;
  /** Assign only when the value changed; returns whether listeners ran. */
  publish(value: T): boolean;
  /** Drop the snapshot; notifies only when a value existed. */
  clear(): void;
  /** Subscribe to changes; returns an idempotent unsubscribe function. */
  subscribe(listener: (value: T | undefined) => void): () => void;
}

interface BridgeState<T> {
  value: T | undefined;
  listeners: Set<(value: T | undefined) => void>;
  dropped: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBridgeState<T>(value: unknown): value is BridgeState<T> {
  return isRecord(value) && value["listeners"] instanceof Set && "value" in value;
}

/**
 * Migrate a slot written by an older module graph. Raw status objects (the
 * pre-generic compaction/TDD bridges) become the current value; the old route
 * shape kept `snapshot` plus a listeners Set. A fresh state is used for any
 * malformed value so one bad reload cannot wedge extension startup.
 */
function adoptState<T>(existing: unknown): BridgeState<T> {
  if (isBridgeState<T>(existing)) return existing;
  if (isRecord(existing)) {
    const listeners = existing["listeners"];
    if (listeners instanceof Set) {
      const legacyValue = "value" in existing ? existing["value"] : existing["snapshot"];
      return {
        value: legacyValue as T | undefined,
        listeners: listeners as Set<(value: T | undefined) => void>,
        dropped: 0,
      };
    }
    return { value: existing as T, listeners: new Set(), dropped: 0 };
  }
  return { value: undefined, listeners: new Set(), dropped: 0 };
}

/**
 * Create or attach to the bridge stored at `key`. Callers should use a
 * registered `Symbol.for("pi.<domain>.<name>")` so independently loaded module
 * copies agree on the slot.
 */
export function createGlobalBridge<T>(key: symbol, options: GlobalBridgeOptions<T> = {}): GlobalBridge<T> {
  const existing: unknown = Reflect.get(globalThis, key);
  const current = adoptState<T>(existing);
  if (current !== existing) Reflect.set(globalThis, key, current);

  const notify = (value: T | undefined): void => {
    // Snapshot: listeners may unsubscribe themselves or each other.
    for (const listener of [...current.listeners]) {
      try {
        listener(value);
      } catch (_error) {
        // A broken status consumer must never break the producer. Count the
        // failure instead of logging (status bridges run in render paths).
        current.dropped += 1;
      }
    }
  };

  const equals = options.equals ?? Object.is;

  return {
    get() {
      return current.value;
    },
    set(value) {
      current.value = value;
      notify(value);
    },
    publish(value) {
      if (current.value !== undefined && equals(current.value, value)) return false;
      current.value = value;
      notify(value);
      return true;
    },
    clear() {
      if (current.value === undefined) return;
      current.value = undefined;
      notify(undefined);
    },
    subscribe(listener) {
      current.listeners.add(listener);
      return () => {
        current.listeners.delete(listener);
      };
    },
  };
}
