// events.ts — typed cross-module pipeline events (verification, checkpoints).
//
// Modules stay independent: the verifier emits episodes, checkpoints emit
// save/rollback events, and epistemic memory subscribes. The bridge uses a
// globalThis symbol so separate extension module graphs share one bus.

export interface RepoScope {
  namespace: string;
  worktreeId: string;
  gitSha: string | null;
}

export interface VerificationEvent {
  type: "verification";
  at: number;
  repo: RepoScope;
  checkId: string;
  command: string;
  ok: boolean;
  attempt: number;
  files: string[];
  summary: string;
  durationMs: number;
}

export interface CheckpointEvent {
  type: "checkpoint";
  at: number;
  repo: RepoScope;
  checkpointId: string;
  action: "save" | "rollback";
  label: string;
  /** Creation time of the checkpoint being rolled back/created. */
  checkpointAt?: number | undefined;
}

export type PipelineEvent = VerificationEvent | CheckpointEvent;

export type PipelineListener = (event: PipelineEvent) => void;

interface EventBridge {
  listeners: Set<PipelineListener>;
}

const BRIDGE_KEY = Symbol.for("pi.pipeline.events");

function bridge(): EventBridge {
  const scope = globalThis as { [BRIDGE_KEY]?: EventBridge };
  const existing = scope[BRIDGE_KEY];
  if (existing) return existing;
  const created: EventBridge = { listeners: new Set() };
  scope[BRIDGE_KEY] = created;
  return created;
}

/** Subscribe to pipeline events. Returns an unsubscribe function. */
export function onPipelineEvent(listener: PipelineListener): () => void {
  const state = bridge();
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

/** Emit an event; listener failures are isolated. */
export function emitPipelineEvent(event: PipelineEvent): void {
  for (const listener of [...bridge().listeners]) {
    try {
      listener(event);
    } catch {
      // A broken consumer must not break verification or checkpointing.
    }
  }
}
