/**
 * `ask_user_question` contract: strict validation, normalization and the
 * non-interactive fallbacks. Pure on purpose — no pi or TUI imports, so the
 * whole contract is testable without a terminal.
 */

export interface AskOption {
  label: string;
  description?: string;
  value?: string;
}

export interface AskQuestionInput {
  id: string;
  header: string;
  question: string;
  options: AskOption[];
  multiSelect?: boolean;
  allowOther?: boolean;
}

export interface AskUserQuestionInput {
  questions: AskQuestionInput[];
  contextNote?: string;
  timeoutMs?: number;
}

export type AskAnswerSource = "option" | "other" | "none";

export interface AskAnswer {
  selected: string[];
  otherText?: string;
  source: AskAnswerSource;
}

export type AskStatus = "answered" | "cancelled" | "timeout" | "unsupported";

export interface AskUserQuestionResult {
  status: AskStatus;
  answers: Record<string, AskAnswer>;
  reason?: string;
}

/**
 * Hard sanity ceiling. The real limit is `ASK_COST_BUDGET`: a batch is rejected
 * on total cost, so a five-question single-select batch is fine while three
 * multi-selects are not (each one loops through a toggle view and a confirm).
 */
export const MAX_QUESTIONS = 8;
/** Total elicitation cost allowed per call. */
export const ASK_COST_BUDGET = 5;
/** A multi-select question costs double: it loops instead of stopping at one pick. */
export const MULTI_SELECT_COST = 2;

export function questionCost(question: AskQuestionInput): number {
  return question.multiSelect === true ? MULTI_SELECT_COST : 1;
}

export function askBatchCost(input: AskUserQuestionInput): number {
  return input.questions.reduce((total, question) => total + questionCost(question), 0);
}
export const MAX_HEADER_LENGTH = 16;
/** Default cap so a forgotten `timeoutMs` cannot hang a turn forever. */
export const DEFAULT_TIMEOUT_MS = 300_000;

export type ParseResult = { ok: true; value: AskUserQuestionInput } | { ok: false; error: string };

const fail = (error: string): ParseResult => ({ ok: false, error });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function parseOption(raw: unknown, where: string): AskOption | string {
  if (!isRecord(raw)) return `${where}: option must be an object`;
  if (!nonEmptyString(raw["label"])) return `${where}: option label must be a non-empty string`;
  const value = raw["value"];
  if (value !== undefined && !nonEmptyString(value)) return `${where}: option value must be a non-empty string`;
  const description = raw["description"];
  if (description !== undefined && typeof description !== "string") return `${where}: description must be a string`;
  return {
    label: raw["label"].trim(),
    ...(typeof description === "string" ? { description } : {}),
    ...(typeof value === "string" ? { value: value.trim() } : {}),
  };
}

function parseQuestion(raw: unknown, index: number): AskQuestionInput | string {
  const where = `questions[${String(index)}]`;
  if (!isRecord(raw)) return `${where}: must be an object`;
  if (!nonEmptyString(raw["id"])) return `${where}: id must be a non-empty string`;
  const header = raw["header"];
  if (!nonEmptyString(header)) return `${where}: header must be a non-empty string`;
  if (header.trim().length > MAX_HEADER_LENGTH) {
    return `${where}: header must be at most ${String(MAX_HEADER_LENGTH)} characters`;
  }
  if (!nonEmptyString(raw["question"])) return `${where}: question must be a non-empty string`;
  const rawOptions = raw["options"];
  if (!Array.isArray(rawOptions)) return `${where}: options must be an array`;

  const options: AskOption[] = [];
  for (const [optionIndex, entry] of rawOptions.entries()) {
    const parsed = parseOption(entry, `${where}.options[${String(optionIndex)}]`);
    if (typeof parsed === "string") return parsed;
    options.push(parsed);
  }

  const allowOther = raw["allowOther"] === undefined ? true : raw["allowOther"];
  if (typeof allowOther !== "boolean") return `${where}: allowOther must be a boolean`;
  if (!allowOther && options.length === 0) {
    return `${where}: needs at least one option when allowOther is false`;
  }
  const multiSelect = raw["multiSelect"] === undefined ? false : raw["multiSelect"];
  if (typeof multiSelect !== "boolean") return `${where}: multiSelect must be a boolean`;

  return {
    id: raw["id"].trim(),
    header: header.trim(),
    question: raw["question"].trim(),
    options,
    multiSelect,
    allowOther,
  };
}

/** Strict entry point: anything ambiguous is rejected with a path-shaped error. */
export function parseAskInput(raw: unknown): ParseResult {
  if (!isRecord(raw)) return fail("input must be an object");
  const rawQuestions = raw["questions"];
  if (!Array.isArray(rawQuestions)) return fail("questions must be an array");
  if (rawQuestions.length === 0) return fail("questions must not be empty");
  if (rawQuestions.length > MAX_QUESTIONS) {
    return fail(`questions must contain at most ${String(MAX_QUESTIONS)} entries`);
  }

  const questions: AskQuestionInput[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of rawQuestions.entries()) {
    const parsed = parseQuestion(entry, index);
    if (typeof parsed === "string") return fail(parsed);
    if (seen.has(parsed.id)) return fail(`questions[${String(index)}]: duplicate id "${parsed.id}"`);
    seen.add(parsed.id);
    questions.push(parsed);
  }

  const cost = questions.reduce((total, question) => total + questionCost(question), 0);
  if (cost > ASK_COST_BUDGET) {
    return fail(
      "questions cost " +
        String(cost) +
        " of " +
        String(ASK_COST_BUDGET) +
        " (a multi-select question counts as " +
        String(MULTI_SELECT_COST) +
        " because it loops): drop a question, make one single-select, or split the batch across turns",
    );
  }

  const contextNote = raw["contextNote"];
  if (contextNote !== undefined && typeof contextNote !== "string") return fail("contextNote must be a string");
  const timeoutMs = raw["timeoutMs"];
  if (timeoutMs !== undefined) {
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      return fail("timeoutMs must be a non-negative finite number");
    }
  }

  return {
    ok: true,
    value: {
      questions,
      ...(typeof contextNote === "string" ? { contextNote } : {}),
      ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
    },
  };
}

/**
 * Strip ANSI/OSC/control sequences from anything the user typed.
 *
 * `otherText` becomes tool content, so a pasted escape sequence must never
 * reach the model or the next renderer. Scanning by code point (instead of a
 * control-character regex) keeps the parser readable and lint-clean.
 */
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

function stripSequences(value: string): string {
  let out = "";
  let index = 0;
  while (index < value.length) {
    const char = value.charAt(index);
    if (char === ESC) {
      const next = value[index + 1];
      if (next === "[") {
        index += 2;
        while (index < value.length && !/[@-~]/u.test(value.charAt(index))) index += 1;
        index += 1;
        continue;
      }
      if (next === "]") {
        index += 2;
        while (index < value.length && value.charAt(index) !== BEL && value.charAt(index) !== ESC) index += 1;
        if (value.charAt(index) === BEL) index += 1;
        continue;
      }
      index += 1;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

export function sanitizeUserText(value: string): string {
  return stripSequences(value)
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** What the user saw is what the model gets back: `value ?? label`. */
export function resolveOptionValue(question: AskQuestionInput, label: string): string {
  const option = question.options.find((entry) => entry.label === label);
  return option === undefined ? label : (option.value ?? option.label);
}

export function toAnswer(question: AskQuestionInput, labels: readonly string[], otherText?: string): AskAnswer {
  const selected = labels.map((label) => resolveOptionValue(question, label));
  const text = sanitizeUserText(otherText ?? "");
  const source: AskAnswerSource = text !== "" ? "other" : selected.length > 0 ? "option" : "none";
  return {
    selected,
    ...(text !== "" ? { otherText: text } : {}),
    source,
  };
}

/** Every question gets an entry even when the batch never started. */
export function emptyAnswers(input: AskUserQuestionInput): Record<string, AskAnswer> {
  const answers: Record<string, AskAnswer> = {};
  for (const question of input.questions) answers[question.id] = { selected: [], source: "none" };
  return answers;
}

export function settle(status: AskStatus, answers: Record<string, AskAnswer>, reason?: string): AskUserQuestionResult {
  return {
    status,
    answers,
    ...(reason !== undefined ? { reason } : {}),
  };
}

export function unsupportedResult(input: AskUserQuestionInput, reason: string): AskUserQuestionResult {
  return settle("unsupported", emptyAnswers(input), reason);
}

export function cancelledResult(
  input: AskUserQuestionInput,
  answers: Record<string, AskAnswer>,
  reason: string,
): AskUserQuestionResult {
  const merged = { ...emptyAnswers(input), ...answers };
  return settle("cancelled", merged, reason);
}

export function timeoutResult(input: AskUserQuestionInput, answers: Record<string, AskAnswer>): AskUserQuestionResult {
  const merged = { ...emptyAnswers(input), ...answers };
  return settle("timeout", merged, "the user did not answer before timeoutMs elapsed");
}

export interface TimerHost {
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface GuardOptions<T> {
  timeoutMs: number | undefined;
  signal: AbortSignal | undefined;
  onTimeout: () => T;
  onAbort: () => T;
  timers?: TimerHost;
}

/**
 * Race `work` against the timeout and the abort signal.
 *
 * The timer is always cleared in `finally`, so a resolved turn (or an aborted
 * one) never leaves a pending handle behind.
 */
export async function guard<T>(work: Promise<T>, options: GuardOptions<T>): Promise<T> {
  const timers: TimerHost = options.timers ?? {
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: (handle) => {
      globalThis.clearTimeout(handle as Parameters<typeof globalThis.clearTimeout>[0]);
    },
  };

  let handle: unknown;
  const timeout =
    options.timeoutMs === undefined || options.timeoutMs <= 0
      ? undefined
      : new Promise<T>((resolve) => {
          handle = timers.setTimeout(() => {
            resolve(options.onTimeout());
          }, options.timeoutMs ?? 0);
        });

  const signal = options.signal;
  const aborted =
    signal === undefined
      ? undefined
      : new Promise<T>((resolve) => {
          if (signal.aborted) {
            resolve(options.onAbort());
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              resolve(options.onAbort());
            },
            { once: true },
          );
        });

  const racers = [work, timeout, aborted].filter((entry): entry is Promise<T> => entry !== undefined);
  try {
    return await Promise.race(racers);
  } finally {
    if (timeout !== undefined) timers.clearTimeout(handle);
  }
}

/** Plain-text summary. Must stay ANSI-free: it lands in tool content. */
export function formatAskSummary(result: AskUserQuestionResult, input: AskUserQuestionInput): string {
  if (result.status !== "answered") {
    const detail = result.reason === undefined ? "" : `: ${result.reason}`;
    return `${result.status}${detail}`;
  }
  const lines = input.questions.map((question) => {
    const answer = result.answers[question.id];
    if (answer === undefined) return `${question.header}: (no answer)`;
    const picked = answer.selected.length > 0 ? answer.selected.join(", ") : "(none)";
    const other = answer.otherText === undefined ? "" : ` + "${answer.otherText}"`;
    return `${question.header}: ${picked}${other}`;
  });
  return lines.join("\n");
}
