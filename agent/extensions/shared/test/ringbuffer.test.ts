import assert from "node:assert/strict";
import { test } from "node:test";
import { LineRingBuffer, RingBuffer } from "../ringbuffer.ts";

test("RingBuffer is bounded and clearable", () => {
  const ring = new RingBuffer<number>(2);
  ring.push(1);
  ring.push(2);
  ring.push(3);
  assert.deepEqual(ring.toArray(), [2, 3]);
  assert.equal(ring.size, 2);
  ring.clear();
  assert.equal(ring.size, 0);
  assert.deepEqual(ring.toArray(), []);
});

test("LineRingBuffer keeps complete lines and a partial tail", () => {
  const buffer = new LineRingBuffer(10, 4096);
  buffer.push("a\nb\npart");
  assert.deepEqual(buffer.toLines(), ["a", "b", "part"]);
  buffer.push("ial\n");
  assert.deepEqual(buffer.toLines(), ["a", "b", "partial"]);
  assert.equal(buffer.tail(1), "partial");
  buffer.clear();
  assert.deepEqual(buffer.toLines(), []);
  assert.equal(buffer.byteLength, 0);
});

test("LineRingBuffer handles CRLF and drops old lines by count", () => {
  const buffer = new LineRingBuffer(2, 4096);
  buffer.push("one\r\ntwo\r\nthree\r\n");
  assert.deepEqual(buffer.toLines(), ["two", "three"]);
});

test("LineRingBuffer keeps at least one line when a single line exceeds maxBytes", () => {
  const buffer = new LineRingBuffer(50, 1024);
  buffer.push("x".repeat(4096) + "\n");
  assert.equal(buffer.toLines().length, 1);
});
