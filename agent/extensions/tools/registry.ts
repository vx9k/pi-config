// registry.ts — binary detection and the external-vs-builtin decision.
//
// The point of the tools extension is "efficient tool first, pi's built-in
// second": every override is only registered when the preferred binary is
// actually installed, so a machine without ripgrep/fd keeps pi's behaviour
// instead of a broken tool.

import type { Implementation } from "./config.ts";

export interface Binaries {
  rg: string | null;
  fd: string | null;
  fzf: string | null;
  eza: string | null;
}

export type ActiveImplementation = "external" | "builtin";

/** Resolve the binaries we care about through an injected finder. */
export function detectBinaries(find: (name: string) => string | undefined): Binaries {
  const probe = (name: string): string | null => find(name) ?? null;
  return { rg: probe("rg"), fd: probe("fd"), fzf: probe("fzf"), eza: probe("eza") };
}

/**
 * Decide which implementation a tool should use.
 * `builtin` never overrides; `external` asks for the binary even when the probe
 * failed (it may live in a mount the probe cannot see), so the run-time path
 * can still try and fall back on failure.
 */
export function chooseImplementation(mode: Implementation, binary: string | null): ActiveImplementation {
  if (mode === "builtin") return "builtin";
  if (mode === "external") return "external";
  return binary ? "external" : "builtin";
}

/** Human label for the active implementation of a tool. */
export function describeImplementation(
  tool: "grep" | "find" | "ls",
  active: ActiveImplementation,
  binaries: Binaries,
): string {
  if (active === "builtin") {
    return tool === "grep" ? "builtin (ripgrep backend if pi finds it)" : "builtin";
  }
  const binary = tool === "grep" ? binaries.rg : tool === "find" ? binaries.fd : binaries.eza;
  return binary ? `external (${binary})` : "external (not detected — falls back at run time)";
}
