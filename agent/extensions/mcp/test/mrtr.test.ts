import assert from "node:assert/strict";
import { test } from "node:test";
import { InputRequiredError, MrtrLimitError, resolveInputRequired, type InputHandler } from "../mrtr.ts";

const resolved = <T>(value: T): Promise<T> => Promise.resolve(value);

const elicitation = {
  method: "elicitation/create",
  params: { message: "email?", requestedSchema: { type: "object", properties: { email: { type: "string" } } } },
};

test("MRTR sends inputResponses and requestState on the retry", async () => {
  const attempts: (Record<string, unknown> | undefined)[] = [];
  const handler: InputHandler = (request, context) => {
    assert.equal(context.round, 1);
    assert.equal(request.method, "elicitation/create");
    return resolved({ action: "accept", content: { email: "pi@example.com" } });
  };
  const result = await resolveInputRequired(
    (extra) => {
      attempts.push(extra ? { ...extra } : undefined);
      if (attempts.length === 1) {
        return resolved({
          resultType: "input_required",
          requestState: "opaque-state",
          inputRequests: { q: elicitation },
        });
      }
      return resolved({ resultType: "complete", content: [{ type: "text", text: "done" }] });
    },
    {
      server: "mock",
      method: "tools/call",
      maxRounds: 8,
      handlers: { "elicitation/create": handler },
    },
  );
  assert.equal(result["resultType"], "complete");
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], {
    inputResponses: { q: { action: "accept", content: { email: "pi@example.com" } } },
    requestState: "opaque-state",
  });
});

test("MRTR handles load-shedding interim results that only carry requestState", async () => {
  let calls = 0;
  const result = await resolveInputRequired(
    (extra) => {
      calls += 1;
      if (calls === 1) return resolved({ resultType: "input_required", requestState: "s1" });
      assert.deepEqual(extra, { inputResponses: {}, requestState: "s1" });
      return resolved({ resultType: "complete", ok: true });
    },
    { server: "mock", method: "tools/call", maxRounds: 8, handlers: {} },
  );
  assert.equal(result["ok"], true);
});

test("MRTR stops at the configured round cap", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      resolveInputRequired(
        () => {
          calls += 1;
          return resolved({ resultType: "input_required", inputRequests: { q: elicitation } });
        },
        {
          server: "mock",
          method: "tools/call",
          maxRounds: 3,
          handlers: { "elicitation/create": () => resolved({ action: "decline" }) },
        },
      ),
    (err: unknown) => err instanceof MrtrLimitError && err.maxRounds === 3,
  );
  assert.equal(calls, 3);
});

test("MRTR fails clearly when no handler is registered or the handler declines", async () => {
  await assert.rejects(
    () =>
      resolveInputRequired(() => resolved({ resultType: "input_required", inputRequests: { q: elicitation } }), {
        server: "mock",
        method: "tools/call",
        maxRounds: 2,
        handlers: {},
      }),
    (err: unknown) =>
      err instanceof InputRequiredError && err.message.includes("no handler registered for elicitation/create"),
  );
  let calls = 0;
  await assert.rejects(
    () =>
      resolveInputRequired(
        () => {
          calls += 1;
          return resolved({ resultType: "input_required", inputRequests: { q: { method: "sampling/createMessage" } } });
        },
        { server: "mock", method: "tools/call", maxRounds: 2, handlers: { "sampling/createMessage": undefined } },
      ),
    (err: unknown) => err instanceof InputRequiredError,
  );
  assert.equal(calls, 1);
});

test("MRTR aborts when the caller signal is aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () =>
      resolveInputRequired(() => resolved({ resultType: "complete" }), {
        server: "mock",
        method: "tools/call",
        maxRounds: 2,
        handlers: {},
        signal: controller.signal,
      }),
    /aborted/,
  );
});
