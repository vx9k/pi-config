// tdd-status.ts — TUI status snapshot for the strict TDD workflow.

import { createGlobalBridge } from "./bridge.ts";

export type TddStatusPhase = "idle" | "red" | "locked" | "green" | "refactor" | "failed" | "done";

export interface TddStatus {
  phase: TddStatusPhase;
  locked: number;
  attempts: number;
  maxAttempts: number;
  violations: number;
  active: boolean;
}

const bridge = createGlobalBridge<TddStatus>(Symbol.for("pi.tdd.status"));

export function setTddStatus(status: TddStatus): void {
  bridge.set(status);
}

export function getTddStatus(): TddStatus | undefined {
  return bridge.get();
}
