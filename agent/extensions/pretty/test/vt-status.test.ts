import assert from "node:assert/strict";
import { test } from "node:test";
import { createVtStatus, readToolProgress } from "../vt-status.ts";
import { createVtWriter, VT_OFF, type VtCapabilities } from "../../shared/vt.ts";

const READY: VtCapabilities = {
  osc133: true,
  osc9_4: true,
  osc7: true,
  dec1004: true,
  kittyGraphics: true,
  title: true,
  notify: true,
  cursor: true,
  osc8: true,
};

function harness(caps: VtCapabilities = READY): { written: string[]; status: ReturnType<typeof createVtStatus> } {
  const written: string[] = [];
  const writer = createVtWriter({ caps, write: (text) => written.push(text) });
  return { written, status: createVtStatus({ writer }) };
}

test("thinking and tool phases share one indeterminate indicator", () => {
  const { written, status } = harness();
  status.phase("thinking");
  status.phase("tool");
  assert.deepEqual(written, ["\u001b]9;4;3\u0007"], "no duplicate progress traffic per phase change");
});

test("a failure shows the error state and idle clears it", () => {
  const { written, status } = harness();
  status.phase("error");
  status.phase("idle");
  assert.deepEqual(written, ["\u001b]9;4;2\u0007", "\u001b]9;4;0\u0007"]);
});

test("measurable progress reports a clamped percentage", () => {
  const { written, status } = harness();
  status.progress(3, 10);
  assert.deepEqual(written, ["\u001b]9;4;1;30\u0007"]);
  status.progress(20, 10);
  assert.equal(written.at(-1), "\u001b]9;4;1;100\u0007");
});

test("an unmeasurable total falls back to indeterminacy", () => {
  const { written, status } = harness();
  status.progress(0, 0);
  status.progress(-3, Number.NaN);
  assert.deepEqual(written, ["\u001b]9;4;3\u0007"], "indeterminate is emitted once");
});

test("cwd and title are emitted once per distinct value", () => {
  const { written, status } = harness();
  status.cwd("/home/vx/.pi");
  status.cwd("/home/vx/.pi");
  status.title("pi · pi-config:main");
  status.title("pi · pi-config:main");
  status.title("pi · pi-config:dev");
  assert.deepEqual(written, [
    "\u001b]7;file:///home/vx/.pi\u0007",
    "\u001b]2;pi · pi-config:main\u0007",
    "\u001b]2;pi · pi-config:dev\u0007",
  ]);
});

test("an empty title is ignored rather than clearing the window", () => {
  const { written, status } = harness();
  status.title("   ");
  assert.deepEqual(written, []);
});

test("nothing is emitted when the capability probe says off", () => {
  const { written, status } = harness(VT_OFF);
  status.phase("thinking");
  status.phase("error");
  status.phase("idle");
  status.progress(1, 2);
  status.cwd("/tmp");
  status.title("pi");
  assert.deepEqual(written, [], "headless runs must stay byte-clean");
});

test("idle only clears once, and only after work happened", () => {
  const { written, status } = harness();
  status.phase("idle");
  assert.deepEqual(written, [], "nothing to clear before the first turn");
  status.phase("thinking");
  status.phase("idle");
  status.phase("idle");
  assert.deepEqual(written, ["\u001b]9;4;3\u0007", "\u001b]9;4;0\u0007"]);
});

test("tool progress payloads are read defensively", () => {
  assert.deepEqual(readToolProgress({ progress: { done: 2, total: 5 } }), { done: 2, total: 5 });
  assert.equal(readToolProgress({}), undefined);
  assert.equal(readToolProgress(null), undefined);
  assert.equal(readToolProgress({ progress: { done: 2 } }), undefined);
  assert.equal(readToolProgress({ progress: { done: "2", total: 5 } }), undefined);
  assert.equal(readToolProgress({ progress: { done: 2, total: 0 } }), undefined, "a zero total cannot divide");
  assert.equal(readToolProgress({ progress: { done: 2, total: Number.NaN } }), undefined);
});

test("progress is also read from a tool result envelope", () => {
  assert.deepEqual(readToolProgress({ content: [], details: { progress: { done: 3, total: 4 } } }), {
    done: 3,
    total: 4,
  });
});
