// compaction-status.ts — process-wide snapshot of the auto-compaction engine.

import { createGlobalBridge } from "./bridge.ts";

export type CompactionMode = "off" | "auto" | "aggressive" | "conservative";

export interface CompactionStatus {
  mode: CompactionMode;
  triggerTokens: number | undefined;
  targetTokens: number | undefined;
  usageTokens: number | undefined;
  contextWindow: number | undefined;
  maskedBatches: number;
  llmCompactions: number;
  tokensSaved: number;
  compactionCostUsd: number;
  lastAction: "none" | "mask" | "summarize" | "cooldown" | "failed";
}

const bridge = createGlobalBridge<CompactionStatus>(Symbol.for("pi.compaction.status"));

export function setCompactionStatus(status: CompactionStatus): void {
  bridge.set(status);
}

export function getCompactionStatus(): CompactionStatus | undefined {
  return bridge.get();
}
