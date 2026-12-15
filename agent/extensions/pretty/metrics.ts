// metrics.ts — data-driven telemetry helpers for the pretty LOCKED IN animation.
// Pure Node (no pi imports) so node --test can import it directly.

export type LockInPhase = "waiting" | "thinking" | "streaming" | "toolcall" | "tool";

export type LockInDegree = 0 | 1 | 2 | 3;

/** Escalating phrases as the stream rate climbs. */
export const LOCKED_IN_PHRASES: readonly string[] = [
  "LOCKED IN",
  "LOCKED IN!",
  "LOCKED THE HELL IN",
  "LOCKED THE FUCK IN",
];

export function lockedInPhrase(degree: LockInDegree): string {
  return LOCKED_IN_PHRASES[degree] ?? LOCKED_IN_PHRASES[0]!;
}

/**
 * Degree 0: waiting/calm (<"locked in"), 1: active low rate, 2: >=20 tok/s
 * ("locked the hell in"), 3: >=55 tok/s ("locked the fuck in").
 */
export function lockInDegree(tps: number, phase: LockInPhase): LockInDegree {
  const rate = Number.isFinite(tps) ? Math.max(0, tps) : 0;
  if (rate >= 55) return 3;
  if (rate >= 20) return 2;
  if (rate > 0 || phase !== "waiting") return 1;
  return 0;
}

export interface DeltaSample {
  at: number;
  chars?: number;
  tokens?: number;
}

export interface RateWindow {
  samples: DeltaSample[];
  startedAt: number;
  windowMs: number;
}

export function createRateWindow(startedAt: number, windowMs = 1500): RateWindow {
  return { samples: [], startedAt, windowMs: Math.max(100, Math.trunc(windowMs)) };
}

/** Record a stream delta (characters) and/or an absolute provider output-token count. */
export function addDeltaSample(window: RateWindow, sample: DeltaSample): void {
  const at = Number.isFinite(sample.at) ? sample.at : window.startedAt;
  const chars =
    typeof sample.chars === "number" && Number.isFinite(sample.chars) ? Math.max(0, sample.chars) : 0;
  const tokens =
    typeof sample.tokens === "number" && Number.isFinite(sample.tokens)
      ? Math.max(0, sample.tokens)
      : undefined;
  if (chars <= 0 && tokens === undefined) return;
  window.samples.push({
    at,
    ...(chars > 0 ? { chars } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
  });
  const cutoff = at - window.windowMs;
  while (window.samples.length > 0 && window.samples[0]!.at < cutoff) window.samples.shift();
  if (window.samples.length > 240) window.samples.splice(0, window.samples.length - 240);
}

/**
 * Live output tokens/sec. Prefers provider `usage.output` growth when at least
 * two samples are available, otherwise estimates from streamed characters
 * (~4 chars/token) over the rolling window (min 250ms to avoid early spikes).
 */
export function estimateTokensPerSecond(window: RateWindow, nowMs: number): number {
  const cutoff = nowMs - window.windowMs;
  const recent = window.samples.filter((s) => s.at >= cutoff && s.at <= nowMs + 1000);
  if (recent.length === 0) return 0;
  const tokenSamples = recent.filter(
    (s): s is DeltaSample & { tokens: number } => typeof s.tokens === "number" && s.tokens > 0,
  );
  if (tokenSamples.length >= 2) {
    const first = tokenSamples[0]!;
    const last = tokenSamples[tokenSamples.length - 1]!;
    const dt = (last.at - first.at) / 1000;
    const delta = last.tokens - first.tokens;
    if (dt > 0.01 && delta > 0) return Math.min(100_000, delta / dt);
  }
  const chars = recent.reduce((sum, s) => sum + (s.chars ?? 0), 0);
  if (chars <= 0) return 0;
  const elapsedMs = Math.max(250, Math.min(window.windowMs, nowMs - window.startedAt));
  return Math.min(100_000, chars / 4 / (elapsedMs / 1000));
}

/** Adaptive animation interval: faster ticks while tokens are actually flowing. */
export function lockInTickMs(tps: number, phase: LockInPhase): number {
  if (phase === "waiting") return 90;
  const base = phase === "tool" || phase === "toolcall" ? 70 : 45;
  const boost = Math.min(25, Math.floor(Math.max(0, tps) / 4));
  return Math.max(20, base - boost);
}

export interface ActivityLabelOptions {
  tps?: number;
  toolName?: string;
  elapsed?: string;
}

function formatTps(tps: number): string {
  const value = Math.max(0, tps);
  if (!Number.isFinite(value) || value <= 0) return "";
  const text = value >= 10 ? String(Math.round(value)) : value.toFixed(1);
  return `${text} tok/s`;
}

/** Short activity label synced to the current phase/rate for border/sidebar/title. */
export function lockInActivityLabel(phase: LockInPhase, options: ActivityLabelOptions = {}): string {
  const tps = formatTps(options.tps ?? 0);
  if (phase === "tool") {
    const name = options.toolName?.trim() || "tool";
    return options.elapsed ? `${name} ${options.elapsed}` : name;
  }
  if (phase === "toolcall") return tps ? `tool call · ${tps}` : "tool call";
  if (phase === "thinking") return tps ? `thinking · ${tps}` : "thinking";
  if (phase === "streaming") return tps || "streaming";
  return tps || "waiting";
}

const SPARK_BARS = "▁▂▃▄▅▆▇█";

export function pushSparkSample(samples: readonly number[], value: number, max = 12): number[] {
  const limit = Math.max(1, Math.trunc(max));
  const v = Number.isFinite(value) && value > 0 ? value : 0;
  return [...samples.slice(-(limit - 1)), v];
}

/** Tiny unicode sparkline scaled to the peak sample (0..1 -> ▁..█). */
export function sparkline(samples: readonly number[], width = 8): string {
  const slice = samples.slice(-Math.max(1, Math.trunc(width)));
  if (slice.length === 0) return "";
  const max = Math.max(1, ...slice);
  return slice
    .map((v) => {
      const idx = Math.min(7, Math.max(0, Math.round((Math.max(0, v) / max) * 7)));
      return SPARK_BARS[idx]!;
    })
    .join("");
}
