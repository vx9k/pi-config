// format.ts — pure label formatting helpers for the pretty extension.

export interface UsageLike {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) {
    const m = Math.round((n / 1_000_000) * 10) / 10;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(Math.round(n));
}

export function formatCwd(cwd: string, home = process.env.HOME): string {
  if (home && (cwd === home || cwd.startsWith(`${home}/`))) {
    return `~${cwd.slice(home.length)}`;
  }
  return cwd;
}

export function formatContextLabel(usage: UsageLike | undefined | null): string {
  if (!usage) return "ctx ?";
  const window = formatCompactTokens(usage.contextWindow);
  const pct = usage.percent !== null && usage.percent !== undefined ? `${Math.round(usage.percent)}%` : "?";
  return `ctx ${pct}/${window}`;
}

export function formatThinking(level: string): string {
  return level === "off" ? "off" : level;
}

export function formatCost(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.000";
  if (amount < 0.001) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(3)}`;
}

export function formatModelLabel(model: { provider: string; id: string } | undefined): string {
  return model ? `${model.provider}/${model.id}` : "no model";
}
