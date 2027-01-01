import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_HEADER_BYTES, encodeLspMessage, LspMessageParser } from "../protocol.ts";

test("encode and parse a single message", () => {
  const parser = new LspMessageParser();
  const encoded = encodeLspMessage({ jsonrpc: "2.0", id: 1, result: { ok: true } });
  assert.match(encoded.subarray(0, 24).toString("ascii"), /^Content-Length: \d+\r\n/);
  const messages = parser.push(encoded);
  assert.deepEqual(messages, [{ jsonrpc: "2.0", id: 1, result: { ok: true } }]);
  assert.equal(parser.bufferedBytes, 0);
});

test("parser handles partial headers, bodies and multiple messages", () => {
  const parser = new LspMessageParser();
  const a = encodeLspMessage({ jsonrpc: "2.0", method: "a", params: { text: "héllo" } });
  const b = encodeLspMessage({ jsonrpc: "2.0", id: 2, result: null });
  const combined = Buffer.concat([a, b]);
  assert.deepEqual(parser.push(combined.subarray(0, 5)), []);
  assert.deepEqual(parser.push(combined.subarray(5, a.length + 3)), [
    { jsonrpc: "2.0", method: "a", params: { text: "héllo" } },
  ]);
  assert.deepEqual(parser.push(combined.subarray(a.length + 3)), [{ jsonrpc: "2.0", id: 2, result: null }]);
});

test("parser rejects missing/invalid/oversized headers", () => {
  assert.throws(() => new LspMessageParser(10).push(Buffer.from("X: 1\r\n\r\n{}")), /missing Content-Length/);
  assert.throws(
    () => new LspMessageParser(10).push(Buffer.from("Content-Length: abc\r\n\r\n{}")),
    /invalid Content-Length/,
  );
  assert.throws(() => new LspMessageParser(10).push(Buffer.from("Content-Length: 100\r\n\r\n{}")), /too large/);
  assert.throws(() => new LspMessageParser().push(Buffer.from("Content-Length: 2\r\n\r\n{x")), /invalid JSON/);
});

test("parser rejects oversized headers without a terminator", () => {
  const parser = new LspMessageParser();
  assert.throws(() => parser.push(Buffer.alloc(MAX_HEADER_BYTES + 16, 0x41)), /header exceeds/);
});
