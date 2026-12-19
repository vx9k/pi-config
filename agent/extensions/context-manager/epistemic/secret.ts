// secret.ts — reject credentials before they enter the memory store.
//
// Heuristics, not a security boundary: the goal is to stop accidental key
// persistence, not to catch every possible secret encoding.

const VALUE = "[A-Za-z0-9_./+=-]{8,}";

const PATTERNS: readonly RegExp[] = [
  new RegExp(
    `\\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd|secret)\\b\\s*[:=]\\s*["']?${VALUE}`,
    "i",
  ),
  new RegExp(`\\b(authorization)\\s*[:=]\\s*["']?(bearer|basic)\\s+${VALUE}`, "i"),
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

export class MemorySecretError extends Error {
  constructor() {
    super("memory_write rejected: the entry looks like it contains a credential or private key.");
    this.name = "MemorySecretError";
  }
}

export function looksLikeSecret(text: string): boolean {
  return PATTERNS.some((pattern) => pattern.test(text));
}

export function assertNoSecret(text: string): void {
  if (looksLikeSecret(text)) throw new MemorySecretError();
}
