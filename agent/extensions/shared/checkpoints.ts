// checkpoints.ts — tiny process-wide pointer to the latest checkpoint.
//
// Memory writes created after a checkpoint are tagged with this id; a rollback
// marks them unverified. Keeping just one pointer avoids coupling checkpointing
// to the memory implementation.

export interface ActiveCheckpoint {
  id: string;
  label: string;
  at: number;
  gitSha: string | null;
}

interface Bridge {
  current?: ActiveCheckpoint | undefined;
}

const KEY = Symbol.for("pi.checkpoints.current");

function bridge(): Bridge {
  const scope = globalThis as { [KEY]?: Bridge };
  const existing = scope[KEY];
  if (existing) return existing;
  const created: Bridge = {};
  scope[KEY] = created;
  return created;
}

export function setCurrentCheckpoint(checkpoint: ActiveCheckpoint | undefined): void {
  bridge().current = checkpoint;
}

export function getCurrentCheckpoint(): ActiveCheckpoint | undefined {
  return bridge().current;
}
