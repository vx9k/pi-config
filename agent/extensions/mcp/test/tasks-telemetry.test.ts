import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TaskFailedError,
  TaskTimeoutError,
  parseTaskSnapshot,
  pollTask,
  supportsTasks,
  taskHandleFromResult,
} from "../tasks.ts";
import { EXT_TASKS } from "../protocol.ts";
import { setTelemetrySink, startTelemetrySpan } from "../../shared/telemetry.ts";
import { LineRingBuffer, RingBuffer } from "../../shared/ringbuffer.ts";

test("task handles are recognized in their supported shapes", () => {
  assert.deepEqual(taskHandleFromResult({ task: { taskId: "t1", pollIntervalMs: 25 } }), {
    taskId: "t1",
    pollIntervalMs: 25,
  });
  assert.deepEqual(taskHandleFromResult({ taskId: "t2" }), { taskId: "t2", pollIntervalMs: 500 });
  assert.equal(taskHandleFromResult({ content: [] }), undefined);
  assert.equal(taskHandleFromResult({ task: { taskId: 1 } }), undefined);
});

test("tasks extension capability and snapshots", () => {
  assert.equal(supportsTasks({ extensions: { [EXT_TASKS]: {} } }), true);
  assert.equal(supportsTasks({}), false);
  const snapshot = parseTaskSnapshot({
    taskId: "t",
    status: "working",
    pollIntervalMs: 10,
    inputRequests: { a: {} },
  });
  assert.ok(snapshot);
  assert.equal(snapshot.terminal, false);
  assert.equal(snapshot.pollIntervalMs, 10);
  assert.equal(
    parseTaskSnapshot({ taskId: "t", status: "done" })?.terminal,
    false,
    "unknown status stays non-terminal",
  );
  assert.equal(parseTaskSnapshot({ status: "completed" }), undefined);
});

test("pollTask returns the final result and reports every update", async () => {
  let calls = 0;
  const statuses: string[] = [];
  const result = await pollTask({
    taskId: "t",
    sleep: async () => Promise.resolve(),
    getTask: () => {
      calls += 1;
      if (calls < 3) return Promise.resolve({ taskId: "t", status: "working" });
      return Promise.resolve({
        taskId: "t",
        status: "completed",
        result: { content: [{ type: "text", text: "done" }] },
      });
    },
    onUpdate: (snapshot) => {
      statuses.push(snapshot.status);
    },
  });
  assert.equal(calls, 3);
  assert.deepEqual(statuses, ["working", "working", "completed"]);
  assert.deepEqual(result, { content: [{ type: "text", text: "done" }] });
});

test("pollTask surfaces failure, timeout and input-required states", async () => {
  await assert.rejects(
    async () =>
      await pollTask({
        taskId: "t",
        getTask: () => Promise.resolve({ taskId: "t", status: "failed", error: "boom" }),
      }),
    (err: unknown) => err instanceof TaskFailedError && err.message.includes("boom"),
  );
  await assert.rejects(
    async () =>
      await pollTask({
        taskId: "t",
        getTask: () => Promise.resolve({ taskId: "t", status: "working" }),
        timeoutMs: -1,
        sleep: async () => Promise.resolve(),
      }),
    (err: unknown) => err instanceof TaskTimeoutError,
  );
  await assert.rejects(
    async () =>
      await pollTask({
        taskId: "t",
        getTask: () => Promise.resolve({ taskId: "t", status: "input_required", inputRequests: { a: {} } }),
      }),
    /requires input/,
  );
  await assert.rejects(
    async () => await pollTask({ taskId: "t", getTask: () => Promise.resolve({ status: "working" }) }),
    /malformed/,
  );
});

test("telemetry emits spans to a sink and detaches a faulty sink", () => {
  const events: { name: string; outcome?: string; durationMs?: number }[] = [];
  const previous = setTelemetrySink((event) => {
    events.push({
      name: event.name,
      ...(event.outcome ? { outcome: event.outcome } : {}),
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
    });
  });
  try {
    const span = startTelemetrySpan("mcp.request", { server: "mock" });
    span.set({ method: "tools/call" });
    span.end("ok");
    span.end("error");
    assert.equal(events.length, 1, "a span ends at most once");
    const [first] = events;
    assert.ok(first);
    assert.equal(first.name, "mcp.request");
    assert.equal(first.outcome, "ok");
    assert.equal(typeof first.durationMs, "number");
    setTelemetrySink(() => {
      throw new Error("sink is broken");
    });
    assert.doesNotThrow(() => {
      startTelemetrySpan("lsp.request").end("error");
    });
    // The broken sink is detached, so the next span is a no-op.
    assert.doesNotThrow(() => {
      startTelemetrySpan("lsp.request").end("ok");
    });
  } finally {
    setTelemetrySink(previous);
  }
});

test("ring buffers keep readable recent diagnostics", () => {
  const ring = new RingBuffer<number>(3);
  for (const value of [1, 2, 3, 4, 5]) ring.push(value);
  assert.deepEqual(ring.toArray(), [3, 4, 5]);
  const lines = new LineRingBuffer(3, 4096);
  lines.push("one\ntwo\nthr");
  lines.push("ee\nfour\n");
  assert.deepEqual(lines.toLines(), ["two", "three", "four"]);
  lines.push("partial");
  assert.match(lines.tail(2), /four\npartial/);
  assert.equal(lines.toString().endsWith("partial"), true);
});
