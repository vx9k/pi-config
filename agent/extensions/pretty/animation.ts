// animation.ts — pure spinner helpers (no pi imports, unit-testable).

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export function spinnerFrame(frame: number): string {
  const len = SPINNER_FRAMES.length;
  const i = ((Math.trunc(frame) % len) + len) % len;
  return SPINNER_FRAMES[i] ?? SPINNER_FRAMES[0];
}

/** One tick per spinner frame. The spinner only runs while the agent is working. */
export function animationDelayMs(): number {
  return 80;
}
