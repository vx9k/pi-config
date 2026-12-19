// policy.ts — per-server/tool allow/ask/deny rules applied before a call.
//
// Patterns are `<server>:<tool>` where both sides accept `*` (any run of
// characters) and `?` (one character). Deny wins over ask, ask over allow, and
// the default decides the rest. Rules are evaluated locally, before any
// request leaves the process.

export type PolicyDecision = "allow" | "ask" | "deny";

export interface McpPolicy {
  /** Decision when no rule matches. Default: "allow". */
  default?: PolicyDecision | undefined;
  allow?: readonly string[] | undefined;
  ask?: readonly string[] | undefined;
  deny?: readonly string[] | undefined;
}

/** Glob match supporting `*` and `?`, anchored at both ends. */
export function matchGlob(pattern: string, value: string): boolean {
  let regex = "^";
  for (const char of pattern) {
    if (char === "*") regex += ".*";
    else if (char === "?") regex += ".";
    else regex += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  regex += "$";
  return new RegExp(regex, "s").test(value);
}

/** Match one rule (server:tool); a bare `*` matches every call. */
export function matchRule(rule: string, server: string, tool: string): boolean {
  const target = `${server}:${tool}`;
  if (rule === "*") return true;
  if (!rule.includes(":")) {
    // A rule without a colon names a server and reaches all of its tools.
    return matchGlob(rule, server);
  }
  return matchGlob(rule, target);
}

export function decidePolicy(policy: McpPolicy | undefined, server: string, tool: string): PolicyDecision {
  if (!policy) return "allow";
  const anyMatch = (rules: readonly string[] | undefined): boolean =>
    (rules ?? []).some((rule) => rule.trim() !== "" && matchRule(rule.trim(), server, tool));
  if (anyMatch(policy.deny)) return "deny";
  if (anyMatch(policy.ask)) return "ask";
  if (anyMatch(policy.allow)) return "allow";
  return policy.default ?? "allow";
}

/** Human-readable one-line rule summary for `/mcp status`. */
export function describePolicy(policy: McpPolicy | undefined): string {
  if (!policy) return "allow (no rules)";
  const parts: string[] = [];
  if (policy.deny?.length) parts.push(`deny: ${policy.deny.join(", ")}`);
  if (policy.ask?.length) parts.push(`ask: ${policy.ask.join(", ")}`);
  if (policy.allow?.length) parts.push(`allow: ${policy.allow.join(", ")}`);
  parts.push(`default: ${policy.default ?? "allow"}`);
  return parts.join(" · ");
}
