// animation.ts — pure animation helpers (no pi imports, unit-testable).

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export function spinnerFrame(frame: number): string {
  const len = SPINNER_FRAMES.length;
  const i = ((Math.trunc(frame) % len) + len) % len;
  return SPINNER_FRAMES[i]!;
}

/**
 * Brightness of a moving highlight wave at a terminal column.
 * Returns 0 outside the wave, and a smooth 0..1 sine peak inside it.
 */
export function waveIntensity(column: number, phase: number, period = 28, width = 8): number {
  if (width <= 1 || period <= 0) return 0;
  const pos = (((column - phase) % period) + period) % period;
  if (pos >= width) return 0;
  return Math.sin((pos / (width - 1)) * Math.PI);
}

export function animationDelayMs(): number {
  return 80;
}
