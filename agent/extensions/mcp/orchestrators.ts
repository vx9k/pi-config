// orchestrators.ts — keep deferred/codemode MCP tools reachable.
//
// pi's built-in MCP support activates the orchestrator a server needs when it
// connects (`codemode` for codemode exposure, `tool_search` for deferred). This
// extension registers tools itself, so it must do the same: otherwise a
// deferred server whose tool_search entry is missing from `defaultTools` is
// registered but unreachable.

/** Built-in orchestrator tools MCP exposures rely on. */
export type OrchestratorTool = "tool_search" | "codemode";

/**
 * The orchestrator that makes an exposure reachable, or undefined when the
 * model reaches the tool without one. `direct` tools are declared themselves;
 * `hidden` tools are unreachable by design.
 */
export function requiredOrchestrator(exposure: string | undefined): OrchestratorTool | undefined {
  if (exposure === "deferred") return "tool_search";
  if (exposure === "codemode") return "codemode";
  return undefined;
}

/**
 * Orchestrators that are required by at least one exposure, registered, and not
 * active. Unknown or unregistered orchestrators are skipped, so a disabled
 * built-in extension (or a custom orchestrator name) never enters the active
 * set.
 */
export function orchestratorsToActivate(
  exposures: Iterable<string | undefined>,
  registered: readonly string[],
  active: readonly string[],
): OrchestratorTool[] {
  const available = new Set(registered);
  const activeSet = new Set(active);
  const missing = new Set<OrchestratorTool>();
  for (const exposure of exposures) {
    const orchestrator = requiredOrchestrator(exposure);
    if (orchestrator !== undefined && available.has(orchestrator) && !activeSet.has(orchestrator)) {
      missing.add(orchestrator);
    }
  }
  return [...missing];
}
