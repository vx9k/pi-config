// mrtr.ts — Multi Round-Trip Requests (2026-07-28 MRTR, SEP-2322).
//
// A server that needs more input returns `resultType: "input_required"` with
// `inputRequests` instead of sending a server-initiated JSON-RPC request. The
// client resolves each request through a typed handler registry and retries
// the original call with `inputResponses` and the opaque `requestState`.
// A round cap stops a server (or a handler bug) from looping forever; a
// handler that cannot answer fails the call with a precise message.

import { parseInputRequiredResult, type McpInputRequest, type McpInputRequiredResult } from "./protocol.ts";

/** Result body returned by a handler for one input request. */
export type InputHandlerResult = Record<string, unknown>;

/**
 * Handler registry keyed by input request method (`roots/list`,
 * `sampling/createMessage`, `elicitation/create`, or an extension method).
 * A handler returns the response object, or undefined to decline.
 */
export type InputHandler = (request: McpInputRequest, context: InputContext) => Promise<InputHandlerResult | undefined>;

export interface InputContext {
  /** Server name, for messages and telemetry. */
  server: string;
  /** The method being retried (`tools/call`, `resources/read`, `prompts/get`). */
  method: string;
  /** Round index, starting at 1. */
  round: number;
  /** Abort signal of the original call. */
  signal?: AbortSignal | undefined;
}

export class InputRequiredError extends Error {
  readonly method: string;
  readonly requests: Record<string, McpInputRequest>;

  constructor(method: string, requests: Record<string, McpInputRequest>, detail: string) {
    super(`MCP ${method} needs client input (${Object.keys(requests).join(", ") || "none"}): ${detail}`);
    this.name = "InputRequiredError";
    this.method = method;
    this.requests = requests;
  }
}

export class MrtrLimitError extends Error {
  readonly maxRounds: number;

  constructor(method: string, maxRounds: number) {
    super(`MCP ${method} still requested input after ${maxRounds} round-trip(s); aborting`);
    this.name = "MrtrLimitError";
    this.maxRounds = maxRounds;
  }
}

export interface MrtrOptions {
  server: string;
  method: string;
  maxRounds: number;
  handlers: Readonly<Record<string, InputHandler | undefined>>;
  signal?: AbortSignal | undefined;
  /** Called after each round, for status/telemetry. */
  onRound?: ((round: number, input: McpInputRequiredResult) => void) | undefined;
}

/** Extra params the retry carries. */
export interface InputResponseParams {
  inputResponses: Record<string, InputHandlerResult>;
  requestState?: string;
}

/**
 * Drive the MRTR loop. `send` performs one attempt with optional extra params;
 * it returns the raw result object. The function returns the first
 * `resultType: "complete"` result.
 */
export async function resolveInputRequired(
  send: (extra: InputResponseParams | undefined) => Promise<Record<string, unknown>>,
  options: MrtrOptions,
): Promise<Record<string, unknown>> {
  const maxRounds = Math.max(1, options.maxRounds);
  let extra: InputResponseParams | undefined;
  for (let round = 1; round <= maxRounds; round += 1) {
    if (options.signal?.aborted) throw new Error("MCP request aborted", { cause: options.signal.reason });
    const result = await send(extra);
    const input = parseInputRequiredResult(result);
    if (!input) return result;
    options.onRound?.(round, input);
    const keys = Object.keys(input.inputRequests);
    if (keys.length === 0) {
      if (input.requestState === undefined) {
        throw new InputRequiredError(options.method, input.inputRequests, "no inputRequests and no requestState");
      }
      // Load-shedding interim result: retry with the opaque state.
      extra = { inputResponses: {}, requestState: input.requestState };
      continue;
    }
    const responses: Record<string, InputHandlerResult> = {};
    for (const key of keys) {
      const request = input.inputRequests[key];
      if (!request) continue;
      const handler = options.handlers[request.method];
      if (!handler) {
        throw new InputRequiredError(
          options.method,
          input.inputRequests,
          `no handler registered for ${request.method}`,
        );
      }
      if (options.signal?.aborted) throw new Error("MCP request aborted", { cause: options.signal.reason });
      const response = await handler(request, {
        server: options.server,
        method: options.method,
        round,
        signal: options.signal,
      });
      if (!response) {
        throw new InputRequiredError(
          options.method,
          input.inputRequests,
          `${request.method} was declined`,
        );
      }
      responses[key] = response;
    }
    extra = {
      inputResponses: responses,
      ...(input.requestState !== undefined ? { requestState: input.requestState } : {}),
    };
  }
  throw new MrtrLimitError(options.method, maxRounds);
}
