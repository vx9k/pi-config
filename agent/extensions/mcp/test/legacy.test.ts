import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpStatusError, UnauthorizedError } from "../http.ts";
import { JSONRPC_METHOD_NOT_FOUND, JsonRpcError } from "../jsonrpc.ts";
import { shouldFallBackToLegacy } from "../legacy.ts";

test("method-not-found and unsupported-version fall back to the legacy handshake", () => {
  assert.equal(
    shouldFallBackToLegacy(new JsonRpcError("server/discover", { code: JSONRPC_METHOD_NOT_FOUND, message: "no" })),
    true,
  );
  assert.equal(
    shouldFallBackToLegacy(
      new JsonRpcError("server/discover", {
        code: -32022,
        message: "unsupported",
        data: { supported: ["2025-06-18", "2025-11-25"] },
      }),
    ),
    true,
  );
  assert.equal(
    shouldFallBackToLegacy(
      new JsonRpcError("server/discover", {
        code: -32022,
        message: "unsupported",
        data: { supported: ["2026-07-28"] },
      }),
    ),
    false,
  );
});

test("an inconclusive discovery falls back instead of failing the connection", () => {
  // POST-only legacy servers can answer `server/discover` with an endless SSE
  // stream, a closed stream, or a generic HTTP error; all mean "not 2026".
  assert.equal(shouldFallBackToLegacy(new Error("MCP server/discover timed out after 10000ms")), true);
  assert.equal(shouldFallBackToLegacy(new Error("MCP server/discover: stream closed before the response")), true);
  assert.equal(shouldFallBackToLegacy(new HttpStatusError(400, "", "server/discover")), true);
  assert.equal(shouldFallBackToLegacy(new HttpStatusError(404, "", "server/discover")), true);
  assert.equal(shouldFallBackToLegacy(new HttpStatusError(405, "", "server/discover")), true);
  assert.equal(shouldFallBackToLegacy(new HttpStatusError(502, "", "server/discover")), true);
  assert.equal(
    shouldFallBackToLegacy(new JsonRpcError("server/discover", { code: -32602, message: "invalid params" })),
    true,
  );
});

test("auth failures do not fall back (the legacy handshake uses the same token)", () => {
  assert.equal(shouldFallBackToLegacy(new UnauthorizedError("unauthorized", undefined, undefined)), false);
  assert.equal(shouldFallBackToLegacy(new HttpStatusError(401, "", "server/discover")), false);
  assert.equal(shouldFallBackToLegacy(new HttpStatusError(403, "", "server/discover")), false);
});
