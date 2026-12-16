// animation.ts — pure animation helpers (no pi imports, unit-testable).

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export function spinnerFrame(frame: number): string {
  const len = SPINNER_FRAMES.length;
  const i = ((Math.trunc(frame) % len) + len) % len;
  return SPINNER_FRAMES[i] ?? SPINNER_FRAMES[0];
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

/** Faster tick used by the optional LOCKED IN turbo animation. */
export function lockedInDelayMs(): number {
  return 45;
}

export const LOCKED_IN_ICONS = ["⚡", "✦", "✧", "✦"] as const;

export function lockedInIcon(frame: number): string {
  const len = LOCKED_IN_ICONS.length;
  const i = ((Math.trunc(frame) % len) + len) % len;
  return LOCKED_IN_ICONS[i] ?? LOCKED_IN_ICONS[0];
}

/**
 * Double, faster highlight wave used along the editor border in LOCKED IN mode.
 * Bounded 0..1 like waveIntensity, with two peaks per 18 columns.
 */
export function turboWaveIntensity(column: number, phase: number): number {
  const first = waveIntensity(column, phase, 18, 6);
  const second = waveIntensity(column, phase + 9, 18, 5) * 0.8;
  return Math.min(1, Math.max(first, second));
}
