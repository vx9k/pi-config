// compaction.ts — model-aware auto-compaction policy. Pure functions only.
//
// The user chooses one mode; every token boundary is derived from the active
// model's window/output limits, observed turn growth, and window class. No
// fixed reserve (the old 48k) is used here.

export type AutoCompactMode = "off" | "auto" | "aggressive" | "conservative";

export const AUTO_COMPACT_MODES: readonly AutoCompactMode[] = [
  "off",
  "auto",
  "aggressive",
  "conservative",
];

export function isAutoCompactMode(value: unknown): value is AutoCompactMode {
  return typeof value === "string" && (AUTO_COMPACT_MODES as readonly string[]).includes(value);
}

export interface CompactionPlanInput {
  mode: AutoCompactMode;
  contextWindow: number;
  maxOutputTokens?: number | undefined;
  /** Latest observed prompt tokens. */
  usageTokens?: number | null | undefined;
  /** Recent prompt-token growth per turn; 0 when unknown. */
  growthTokensPerTurn?: number | undefined;
}

export interface CompactionPlan {
  mode: AutoCompactMode;
  contextWindow: number;
  /** Space kept for the model's response (and reasoning), derived from maxTokens. */
  outputReserve: number;
  /** Window available to prompt history after output reserve. */
  effectiveBudget: number;
  /** Prompt tokens at which the escalation ladder starts. */
  triggerTokens: number;
  /** Epoch-mask target: stop masking once projected usage is at/below this. */
  targetTokens: number;
  /** Summarization is attempted only when masking cannot reach this. */
  summarizeAtTokens: number;
  /** Hysteresis band; a compaction must free at least this much. */
  deadbandTokens: number;
  /** Turns to suppress auto-compaction after a pass. */
  cooldownTurns: number;
  /** Hard ceiling for large windows, before any provider pass gets huge. */
  safetyCeiling: number;
  windowClass: "small" | "medium" | "large" | "huge";
}

const MIN_CONTEXT = 8_192;
const MIN_DEADBAND = 2_048;
const MAX_COOLDOWN_TURNS = 8;
const MIN_COOLDOWN_TURNS = 2;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundTokens(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.max(1_024, Math.round(value / 1_024) * 1_024);
}

function windowClass(window: number): CompactionPlan["windowClass"] {
  if (window <= 64_000) return "small";
  if (window <= 256_000) return "medium";
  if (window <= 1_000_000) return "large";
  return "huge";
}

/** Ratios are intentionally small and explicit; all final values are token-derived. */
function modeRatios(mode: Exclude<AutoCompactMode, "off">): { trigger: number; target: number } {
  switch (mode) {
    case "aggressive":
      return { trigger: 0.58, target: 0.34 };
    case "conservative":
      return { trigger: 0.9, target: 0.72 };
    case "auto":
      return { trigger: 0.76, target: 0.54 };
  }
}

/** Tighter headroom on small windows; a hard latency/cost ceiling on huge ones. */
function windowAdjustments(window: number, windowKind: CompactionPlan["windowClass"]): {
  triggerDelta: number;
  targetDelta: number;
  maxTrigger: number;
} {
  switch (windowKind) {
    case "small":
      return { triggerDelta: -0.08, targetDelta: -0.04, maxTrigger: window * 0.82 };
    case "medium":
      return { triggerDelta: 0, targetDelta: 0, maxTrigger: window * 0.84 };
    case "large":
      // A 1M window must never wait for ~850k: cap the summarization pass.
      return { triggerDelta: 0, targetDelta: 0, maxTrigger: Math.min(window * 0.42, 320 * 1_024) };
    case "huge":
      return { triggerDelta: 0, targetDelta: 0, maxTrigger: Math.min(window * 0.36, 384 * 1_024) };
  }
}

/**
 * Derive output reserve from the model's declared max output. Small windows get
 * a proportional floor so a tiny model still leaves room for history; models
 * that declare an enormous output share are capped at a quarter of the window.
 */
export function calculateOutputReserve(contextWindow: number, maxOutputTokens?: number): number {
  const window = Math.max(MIN_CONTEXT, contextWindow);
  const floor = Math.max(1_024, Math.floor(window * 0.02));
  const ceiling = Math.max(floor, Math.floor(window * 0.25));
  const declared =
    typeof maxOutputTokens === "number" && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
      ? maxOutputTokens
      : Math.floor(window * 0.12);
  return roundTokens(clamp(declared, floor, ceiling));
}

export function calculateCompactionPlan(input: CompactionPlanInput): CompactionPlan | undefined {
  if (!Number.isFinite(input.contextWindow) || input.contextWindow < MIN_CONTEXT) return undefined;
  const window = Math.floor(input.contextWindow);
  const kind = windowClass(window);
  const outputReserve = calculateOutputReserve(window, input.maxOutputTokens);
  const effectiveBudget = Math.max(MIN_CONTEXT, window - outputReserve);
  if (input.mode === "off") {
    return {
      mode: input.mode,
      contextWindow: window,
      outputReserve,
      effectiveBudget,
      triggerTokens: window,
      targetTokens: window,
      summarizeAtTokens: window,
      deadbandTokens: 0,
      cooldownTurns: 0,
      safetyCeiling: window,
      windowClass: kind,
    };
  }

  const ratios = modeRatios(input.mode);
  const adjust = windowAdjustments(window, kind);
  const safetyCeiling = roundTokens(Math.min(effectiveBudget * 0.94, adjust.maxTrigger));
  const rawTrigger = effectiveBudget * (ratios.trigger + adjust.triggerDelta);
  const triggerTokens = roundTokens(
    clamp(rawTrigger, Math.max(MIN_CONTEXT, outputReserve + MIN_DEADBAND), safetyCeiling),
  );
  const rawTarget = effectiveBudget * (ratios.target + adjust.targetDelta);
  const rawDeadband = Math.max(MIN_DEADBAND, Math.min(triggerTokens * 0.12, window * 0.08));
  const targetCeiling = Math.max(outputReserve + MIN_DEADBAND, triggerTokens - rawDeadband);
  const targetTokens = roundTokens(clamp(rawTarget, outputReserve + MIN_DEADBAND, targetCeiling));
  const deadbandTokens = roundTokens(
    Math.max(MIN_DEADBAND, Math.min(triggerTokens - targetTokens, window * 0.08)),
  );
  const growth = Math.max(0, input.growthTokensPerTurn ?? 0);
  const cooldownTurns = clamp(
    Math.ceil((triggerTokens - targetTokens) / Math.max(1_024, growth)),
    MIN_COOLDOWN_TURNS,
    MAX_COOLDOWN_TURNS,
  );
  const summarizeAtTokens = roundTokens(
    Math.min(triggerTokens, targetTokens + Math.max(MIN_DEADBAND, deadbandTokens)),
  );

  return {
    mode: input.mode,
    contextWindow: window,
    outputReserve,
    effectiveBudget,
    triggerTokens,
    targetTokens,
    summarizeAtTokens,
    deadbandTokens,
    cooldownTurns,
    safetyCeiling,
    windowClass: kind,
  };
}

/** Pre-flight: projected usage includes the observed growth for the next turn. */
export function projectedTokens(
  usageTokens: number,
  growthTokensPerTurn: number,
  planningHorizon = 1,
): number {
  return Math.max(0, usageTokens) + Math.max(0, growthTokensPerTurn) * Math.max(0, planningHorizon);
}

export interface PressureDecision {
  triggered: boolean;
  reason: "off" | "unknown" | "below-trigger" | "cooldown" | "triggered";
  projected: number;
  cooldownRemaining: number;
}

export function evaluatePressure(input: {
  plan: CompactionPlan | undefined;
  usageTokens: number | null | undefined;
  growthTokensPerTurn?: number | undefined;
  turnIndex: number;
  lastCompactionTurn: number | null;
  cooldownOverride?: number | undefined;
}): PressureDecision {
  const plan = input.plan;
  if (!plan || plan.mode === "off") {
    return { triggered: false, reason: "off", projected: input.usageTokens ?? 0, cooldownRemaining: 0 };
  }
  if (typeof input.usageTokens !== "number" || !Number.isFinite(input.usageTokens)) {
    return { triggered: false, reason: "unknown", projected: 0, cooldownRemaining: 0 };
  }
  const cooldown = input.cooldownOverride ?? plan.cooldownTurns;
  const cooldownRemaining =
    input.lastCompactionTurn === null
      ? 0
      : Math.max(0, input.lastCompactionTurn + cooldown - input.turnIndex);
  if (cooldownRemaining > 0) {
    return {
      triggered: false,
      reason: "cooldown",
      projected: projectedTokens(input.usageTokens, input.growthTokensPerTurn ?? 0),
      cooldownRemaining,
    };
  }
  const projected = projectedTokens(input.usageTokens, input.growthTokensPerTurn ?? 0);
  return {
    triggered: projected >= plan.triggerTokens,
    reason: projected >= plan.triggerTokens ? "triggered" : "below-trigger",
    projected,
    cooldownRemaining,
  };
}

export interface EscalationInput {
  plan: CompactionPlan;
  projected: number;
  /** Tokens that epoch masking is expected to free (from deterministic edits). */
  maskableTokens: number;
}

export type EscalationAction = "none" | "mask" | "summarize";

/**
 * Strict ladder: mask first, summarize only if the projected post-mask value is
 * still above the summarize threshold. The caller executes the action.
 */
export function planEscalation(input: EscalationInput): {
  action: EscalationAction;
  afterMaskTokens: number;
  reachedTarget: boolean;
} {
  const afterMaskTokens = Math.max(0, input.projected - Math.max(0, input.maskableTokens));
  if (input.projected < input.plan.triggerTokens) {
    return { action: "none", afterMaskTokens: input.projected, reachedTarget: true };
  }
  if (input.maskableTokens > 0 && afterMaskTokens <= input.plan.summarizeAtTokens) {
    return { action: "mask", afterMaskTokens, reachedTarget: afterMaskTokens <= input.plan.targetTokens };
  }
  if (input.maskableTokens > 0) {
    return { action: "summarize", afterMaskTokens, reachedTarget: false };
  }
  return {
    action: input.projected > input.plan.summarizeAtTokens ? "summarize" : "none",
    afterMaskTokens: input.projected,
    reachedTarget: input.projected <= input.plan.targetTokens,
  };
}

/** Instructions passed to the native summarizer; prefix layers stay untouched. */
export const COMPACTION_INSTRUCTIONS = [
  "Compact only the oldest unanchored conversational history.",
  "Do not rewrite or summarize the static system prompt, tool schemas, or the memory/repo-map anchor sections.",
  "Preserve the active todo/plan state, open TDD failures, exact file:line pointers, and the most recent tool errors verbatim.",
  "Keep decisions, rejected alternatives, and verification outcomes; drop superseded command output and exploratory noise.",
  "End with the current objective, next action, and any blockers so work can resume without re-reading the transcript.",
].join("\n");

function formatK(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 10_000) return `${Math.round(tokens / 1_000)}k`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

export function formatCompactionPlan(plan: CompactionPlan | undefined): string {
  if (!plan) return "autoCompact: model context window unknown";
  if (plan.mode === "off") return "autoCompact: off (manual /compact only)";
  return (
    `autoCompact: ${plan.mode} · ${plan.windowClass} window · trigger ${formatK(plan.triggerTokens)} ` +
    `→ target ${formatK(plan.targetTokens)} (summarize only below ${formatK(plan.summarizeAtTokens)})`
  );
}
