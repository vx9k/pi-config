// freshness.ts — stale/decay rules for epistemic nodes (pure).

import type { MemoryNode, MemoryStatus } from "./types.ts";

export interface FreshnessInput {
  currentGitSha?: string | null | undefined;
  fileHashes?: Readonly<Record<string, string>> | undefined;
  now: number;
  halfLifeDays?: number | undefined;
}

export interface FreshnessResult {
  status: MemoryStatus;
  reason: string | undefined;
  weight: number;
}

/**
 * A fact is stale when its anchored file hash changed or HEAD moved past its
 * anchor. All kinds decay with age; stale and rolled-back nodes decay harder.
 */
export function freshnessOf(node: MemoryNode, input: FreshnessInput): FreshnessResult {
  const reasons: string[] = [];
  let status = node.status;
  if (status !== "rolled_back") {
    const anchor = node.anchor;
    if (node.kind === "fact") {
      const currentHash = anchor.filePath !== undefined ? input.fileHashes?.[anchor.filePath] : undefined;
      if (anchor.fileHash !== undefined && currentHash !== undefined && currentHash !== anchor.fileHash) {
        status = "stale";
        reasons.push("file hash changed");
      }
      if (anchor.gitSha && input.currentGitSha && anchor.gitSha !== input.currentGitSha) {
        status = "stale";
        reasons.push("git HEAD advanced");
      }
    }
  }
  const ageDays = Math.max(0, input.now - node.updatedAt) / 86_400_000;
  const halfLife = Math.max(1, input.halfLifeDays ?? 30);
  let weight = node.confidence * 2 ** (-ageDays / halfLife);
  if (status === "stale") weight *= 0.25;
  if (status === "rolled_back") weight *= 0.1;
  return {
    status,
    reason: reasons.length > 0 ? reasons.join(", ") : undefined,
    weight: Math.round(weight * 1_000_000) / 1_000_000,
  };
}
