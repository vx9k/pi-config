// tasks.ts — `io.modelcontextprotocol/tasks` extension support (2026-07-28).
//
// Tasks moved out of core into an official extension. A server may answer a
// tool call with a task handle instead of a result; the client polls
// `tasks/get` until the task reaches a terminal state and then uses the
// result. The shapes are parsed defensively: an unknown status or an
// unadvertised extension degrades to "no task" rather than a protocol error.

import { isRecord } from "./jsonrpc.ts";
import { EXT_TASKS, type McpServerCapabilities } from "./protocol.ts";

export interface TaskHandle {
  taskId: string;
  /** Poll interval requested by the server. */
  pollIntervalMs: number;
}

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled" | "expired" | "unknown";

const TERMINAL: ReadonlySet<TaskStatus> = new Set<TaskStatus>(["completed", "failed", "cancelled", "expired"]);

/** Whether the server advertises the tasks extension. */
export function supportsTasks(capabilities: McpServerCapabilities): boolean {
  return capabilities.extensions !== undefined && EXT_TASKS in capabilities.extensions;
}

function statusOf(value: unknown): TaskStatus {
  switch (value) {
    case "working":
    case "input_required":
    case "completed":
    case "failed":
    case "cancelled":
    case "expired":
      return value;
    default:
      return "unknown";
  }
}

/**
 * Extract a task handle from a tool result. Accepts `{ task: {...} }`,
 * `{ taskId, pollIntervalMs? }` and the legacy `{ task: { taskId } }` shape.
 */
export function taskHandleFromResult(result: Record<string, unknown>): TaskHandle | undefined {
  const nested = result["task"];
  const candidate = isRecord(nested) ? nested : result;
  const taskId = candidate["taskId"];
  if (typeof taskId !== "string" || taskId === "") return undefined;
  const interval = candidate["pollIntervalMs"];
  return {
    taskId,
    pollIntervalMs: typeof interval === "number" && interval >= 0 ? interval : 500,
  };
}

export interface TaskSnapshot {
  taskId: string;
  status: TaskStatus;
  terminal: boolean;
  /** Final result body when the task completed. */
  result: Record<string, unknown> | undefined;
  /** Error text when the task failed. */
  error: string | undefined;
  /** Further input the server needs (MRTR-style inputRequests). */
  inputRequests: Record<string, unknown> | undefined;
  pollIntervalMs: number | undefined;
}

/** Parse a `tasks/get` result. */
export function parseTaskSnapshot(value: unknown): TaskSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  const taskId = value["taskId"];
  if (typeof taskId !== "string" || taskId === "") return undefined;
  const status = statusOf(value["status"]);
  const pollIntervalMs = typeof value["pollIntervalMs"] === "number" ? value["pollIntervalMs"] : undefined;
  const result = isRecord(value["result"]) ? value["result"] : undefined;
  const errorValue = value["error"];
  const error =
    typeof errorValue === "string"
      ? errorValue
      : isRecord(errorValue) && typeof errorValue["message"] === "string"
        ? errorValue["message"]
        : undefined;
  const inputRequests = isRecord(value["inputRequests"]) ? value["inputRequests"] : undefined;
  return {
    taskId,
    status,
    terminal: TERMINAL.has(status),
    result,
    error,
    inputRequests,
    pollIntervalMs,
  };
}

export interface PollTaskOptions {
  taskId: string;
  getTask: (taskId: string) => Promise<Record<string, unknown>>;
  signal?: AbortSignal | undefined;
  initialIntervalMs?: number | undefined;
  timeoutMs?: number | undefined;
  maxAttempts?: number | undefined;
  /** Called for each poll result (UI/status). */
  onUpdate?: ((snapshot: TaskSnapshot) => void) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

export class TaskTimeoutError extends Error {
  constructor(taskId: string, timeoutMs: number) {
    super(`MCP task ${taskId} did not finish within ${Math.round(timeoutMs / 1000)}s`);
    this.name = "TaskTimeoutError";
  }
}

export class TaskFailedError extends Error {
  readonly taskId: string;

  constructor(taskId: string, detail: string) {
    super(`MCP task ${taskId} failed: ${detail}`);
    this.name = "TaskFailedError";
    this.taskId = taskId;
  }
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Poll `tasks/get` until the task reaches a terminal state. Returns the final
 * `result` object (an empty object for a cancelled/expired task).
 */
export async function pollTask(options: PollTaskOptions): Promise<Record<string, unknown>> {
  const sleep = options.sleep ?? sleepDefault;
  const deadline = Date.now() + (options.timeoutMs ?? 10 * 60 * 1000);
  const maxAttempts = options.maxAttempts ?? 600;
  let interval = options.initialIntervalMs ?? 500;
  const signal = options.signal;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (signal?.aborted) throw new Error("MCP task polling aborted", { cause: signal.reason });
    const snapshot = parseTaskSnapshot(await options.getTask(options.taskId));
    if (!snapshot) throw new Error(`MCP task ${options.taskId}: malformed tasks/get result`);
    options.onUpdate?.(snapshot);
    if (snapshot.status === "completed") return snapshot.result ?? {};
    if (snapshot.status === "failed") {
      throw new TaskFailedError(options.taskId, snapshot.error ?? "no error detail");
    }
    if (snapshot.status === "cancelled" || snapshot.status === "expired") return {};
    if (snapshot.inputRequests && Object.keys(snapshot.inputRequests).length > 0) {
      throw new Error(
        `MCP task ${options.taskId} requires input (${Object.keys(snapshot.inputRequests).join(", ")}); ` +
          "resolve it with tasks/update before polling again",
      );
    }
    if (Date.now() > deadline) throw new TaskTimeoutError(options.taskId, options.timeoutMs ?? 10 * 60 * 1000);
    interval = snapshot.pollIntervalMs ?? interval;
    await sleep(interval);
  }
  throw new TaskTimeoutError(options.taskId, options.timeoutMs ?? 10 * 60 * 1000);
}
