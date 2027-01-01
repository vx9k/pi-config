import assert from "node:assert/strict";
import test from "node:test";
import { orchestratorsToActivate, requiredOrchestrator } from "../orchestrators.ts";

test("deferred and codemode exposures name their orchestrator", () => {
  assert.equal(requiredOrchestrator("deferred"), "tool_search");
  assert.equal(requiredOrchestrator("codemode"), "codemode");
  assert.equal(requiredOrchestrator("direct"), undefined);
  assert.equal(requiredOrchestrator("hidden"), undefined);
  assert.equal(requiredOrchestrator("model-only"), undefined);
  assert.equal(requiredOrchestrator(undefined), undefined);
});

test("only registered, inactive orchestrators are activated", () => {
  assert.deepEqual(orchestratorsToActivate(["deferred"], ["tool_search"], []), ["tool_search"]);
  assert.deepEqual(orchestratorsToActivate(["codemode"], ["codemode"], []), ["codemode"]);
  assert.deepEqual(orchestratorsToActivate(["deferred"], [], []), []);
  assert.deepEqual(orchestratorsToActivate(["deferred"], ["tool_search"], ["tool_search"]), []);
  assert.deepEqual(orchestratorsToActivate(["direct", "hidden"], ["tool_search", "codemode"], []), []);
});

test("orchestrators are deduplicated across many tools", () => {
  assert.deepEqual(
    orchestratorsToActivate(["deferred", "codemode", "deferred", "codemode"], ["tool_search", "codemode"], []),
    ["tool_search", "codemode"],
  );
});
