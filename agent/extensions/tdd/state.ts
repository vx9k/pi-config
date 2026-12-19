// state.ts — strict 4:1 TDD phase machine. Pure.

import type { TestLock } from "./lock.ts";

export type TddPhase = "idle" | "red" | "locked" | "green" | "refactor" | "failed" | "done";

export const TDD_DIMENSIONS = [
  { id: "contract", title: "Contract & Happy Path" },
  { id: "edge", title: "Edge Cases & Boundaries" },
  { id: "failure", title: "Failure, Error & Invariant Paths" },
  { id: "property", title: "Property / Fuzz / Regression Scenarios" },
] as const;

export type TddDimensionId = (typeof TDD_DIMENSIONS)[number]["id"];

export interface TddState {
  phase: TddPhase;
  spec: string;
  slug: string;
  startedAt: number;
  /** Populated after Red verification. */
  lock: TestLock | undefined;
  /** Files authored by the four red agents, in dimension order. */
  redFiles: Record<TddDimensionId, string | undefined> | undefined;
  attempts: number;
  maxAttempts: number;
  violations: number;
  lastFailure: string | undefined;
}

export function createTddState(maxAttempts = 4): TddState {
  return {
    phase: "idle",
    spec: "",
    slug: "",
    startedAt: 0,
    lock: undefined,
    redFiles: undefined,
    attempts: 0,
    maxAttempts: Math.max(1, Math.min(10, Math.trunc(maxAttempts))),
    violations: 0,
    lastFailure: undefined,
  };
}

export function slugifySpec(spec: string): string {
  const slug = spec
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug === "" ? "task" : slug;
}

export function startRed(state: TddState, spec: string, now: number): TddState {
  const trimmed = spec.trim();
  if (trimmed === "") throw new Error("tdd: spec/task description is required.");
  return {
    ...state,
    phase: "red",
    spec: trimmed,
    slug: slugifySpec(trimmed),
    startedAt: now,
    lock: undefined,
    redFiles: { contract: undefined, edge: undefined, failure: undefined, property: undefined },
    attempts: 0,
    violations: 0,
    lastFailure: undefined,
  };
}

export function setRedFile(state: TddState, dimension: TddDimensionId, path: string): TddState {
  if (state.phase !== "red") throw new Error("tdd: test authors are only allowed during the red phase.");
  const redFiles = state.redFiles ?? {
    contract: undefined,
    edge: undefined,
    failure: undefined,
    property: undefined,
  };
  return { ...state, redFiles: { ...redFiles, [dimension]: path } };
}

export function allDimensionsPresent(state: TddState): boolean {
  return TDD_DIMENSIONS.every((dimension) => state.redFiles?.[dimension.id] !== undefined);
}

/** Red → green requires exactly four verified files plus their lock. */
export function beginGreen(state: TddState, lock: TestLock): TddState {
  if (state.phase !== "red") throw new Error("tdd: beginGreen requires the red phase.");
  if (!allDimensionsPresent(state)) throw new Error("tdd: all four red dimensions must produce a test file.");
  if (lock.paths.length < TDD_DIMENSIONS.length) {
    throw new Error("tdd: lock must include all four red test files.");
  }
  return { ...state, phase: "green", lock, attempts: 0 };
}

export interface AttemptResult {
  state: TddState;
  /** True once the retry cap is exhausted. */
  halted: boolean;
}

export function recordAttempt(state: TddState, ok: boolean, failure?: string): AttemptResult {
  if (state.phase !== "green" && state.phase !== "refactor") {
    return { state, halted: false };
  }
  if (ok) {
    return {
      state: { ...state, attempts: 0, lastFailure: undefined },
      halted: false,
    };
  }
  const attempts = state.attempts + 1;
  const halted = attempts >= state.maxAttempts;
  return {
    state: {
      ...state,
      attempts,
      lastFailure: failure?.slice(0, 800),
      ...(halted ? { phase: "failed" as const } : {}),
    },
    halted,
  };
}

export function recordViolation(state: TddState): TddState {
  return { ...state, violations: state.violations + 1 };
}

export function beginRefactor(state: TddState): TddState {
  if (state.phase !== "green" && state.phase !== "failed") {
    throw new Error("tdd: refactor requires a green/failed implementation phase.");
  }
  return { ...state, phase: "refactor" };
}

export function finish(state: TddState): TddState {
  return { ...state, phase: "done" };
}

export function abort(state: TddState): TddState {
  return { ...state, phase: "idle", lock: undefined, redFiles: undefined, attempts: 0, lastFailure: undefined };
}

export function canMutateTests(state: TddState): boolean {
  return state.phase === "red";
}

export function formatTddStatus(state: TddState): string {
  if (state.phase === "idle") return "TDD: idle (use /tdd start <spec>)";
  const locked = state.lock?.paths.length ?? 0;
  const dimensions = TDD_DIMENSIONS.map((dimension) => {
    const path = state.redFiles?.[dimension.id];
    return `${dimension.id}=${path ? "✓" : "·"}`;
  }).join(" ");
  return (
    `TDD: ${state.phase} · ${state.slug} · attempts ${String(state.attempts)}/${String(state.maxAttempts)} · ` +
    `locked ${String(locked)} · violations ${String(state.violations)} · ${dimensions}`
  );
}
