import assert from "node:assert/strict";
import { test } from "node:test";
import {
  emitTelemetry,
  elapsedMs,
  hasTelemetrySink,
  setTelemetrySink,
  startTelemetrySpan,
  type TelemetrySpanEvent,
} from "../telemetry.ts";

test("telemetry is a no-op without a sink", () => {
  setTelemetrySink(undefined);
  assert.equal(hasTelemetrySink(), false);
  assert.doesNotThrow(() => {
    emitTelemetry({ name: "test.noop", attributes: {} });
  });
});

test("spans emit once with merged attributes and outcome", () => {
  const seen: TelemetrySpanEvent[] = [];
  setTelemetrySink((event) => {
    seen.push(event);
  });
  const span = startTelemetrySpan("test.span", { a: 1 });
  span.set({ b: "two" });
  span.end("ok", { c: true });
  span.end("error", { ignored: true });
  assert.equal(seen.length, 1);
  const event = seen[0];
  assert.ok(event);
  assert.equal(event.name, "test.span");
  assert.deepEqual(event.attributes, { a: 1, b: "two", c: true });
  assert.equal(event.outcome, "ok");
  assert.ok((event.durationMs ?? -1) >= 0);
  setTelemetrySink(undefined);
});

test("a throwing sink is detached and cannot break later calls", () => {
  setTelemetrySink(() => {
    throw new Error("exporter down");
  });
  assert.doesNotThrow(() => {
    emitTelemetry({ name: "test.throwing", attributes: {} });
  });
  assert.equal(hasTelemetrySink(), false);
  assert.doesNotThrow(() => {
    emitTelemetry({ name: "test.after", attributes: {} });
  });
});

test("setTelemetrySink returns the previous sink", () => {
  const first = () => undefined;
  const second = () => undefined;
  setTelemetrySink(first);
  assert.equal(setTelemetrySink(second), first);
  assert.equal(setTelemetrySink(undefined), second);
  assert.ok(elapsedMs(performance.now()) >= 0);
});
