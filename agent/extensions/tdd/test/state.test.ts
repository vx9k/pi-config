import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TDD_DIMENSIONS,
  abort,
  beginGreen,
  createTddState,
  formatTddStatus,
  recordAttempt,
  setRedFile,
  slugifySpec,
  startRed,
} from "../state.ts";
import { lockTests } from "../lock.ts";

test("4:1 state requires all four dimensions before green", () => {
  let state = startRed(createTddState(4), "Implement a safe parser", 0);
  assert.equal(state.phase, "red");
  assert.equal(slugifySpec("Implement a safe parser"), "implement-a-safe-parser");
  state = setRedFile(state, "contract", "test/tdd/x-contract.test.ts");
  state = setRedFile(state, "edge", "test/tdd/x-edge.test.ts");
  state = setRedFile(state, "failure", "test/tdd/x-failure.test.ts");
  assert.throws(() => beginGreen(state, lockTests(new Map())));
  state = setRedFile(state, "property", "test/tdd/x-property.test.ts");
  const paths = [
    "test/tdd/x-contract.test.ts",
    "test/tdd/x-edge.test.ts",
    "test/tdd/x-failure.test.ts",
    "test/tdd/x-property.test.ts",
  ];
  const lock = lockTests(new Map(paths.map((path) => [path, "test content"])));
  state = beginGreen(state, lock);
  assert.equal(state.phase, "green");
  assert.equal(formatTddStatus(state).includes("attempts 0/4"), true);
});

test("retry cap halts at maxAttempts", () => {
  let state = startRed(createTddState(2), "spec", 0);
  for (const dimension of TDD_DIMENSIONS) {
    state = setRedFile(state, dimension.id, `test/tdd/${dimension.id}.test.ts`);
  }
  state = beginGreen(
    state,
    lockTests(new Map(TDD_DIMENSIONS.map((dimension) => [`test/tdd/${dimension.id}.test.ts`, "x"]))),
  );
  const first = recordAttempt(state, false, "failed");
  assert.equal(first.halted, false);
  state = first.state;
  assert.equal(state.attempts, 1);
  const second = recordAttempt(state, false, "failed again");
  assert.equal(second.halted, true);
  assert.equal(second.state.phase, "failed");
  assert.equal(abort(second.state).phase, "idle");
});
