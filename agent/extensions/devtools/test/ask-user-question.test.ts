import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_TIMEOUT_MS,
  askBatchCost,
  MAX_HEADER_LENGTH,
  MAX_QUESTIONS,
  cancelledResult,
  emptyAnswers,
  formatAskSummary,
  guard,
  parseAskInput,
  resolveOptionValue,
  timeoutResult,
  toAnswer,
  unsupportedResult,
  type AskUserQuestionInput,
  type TimerHost,
} from "../ask-user-question.ts";
import { DONE_LABEL, OTHER_LABEL, formatPrompt, runQuestions, type AskUiHost } from "../ask-user-question-ui.ts";

const single = {
  questions: [
    {
      id: "scope",
      header: "Scope",
      question: "Which files should change?",
      options: [
        { label: "Extension only", value: "agent/extensions/devtools" },
        { label: "Docs too", description: "also AGENTS.md" },
      ],
    },
  ],
};

function okParse(raw: unknown): AskUserQuestionInput {
  const parsed = parseAskInput(raw);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

function errorOf(raw: unknown): string {
  const parsed = parseAskInput(raw);
  if (parsed.ok) throw new Error("expected the payload to be rejected");
  return parsed.error;
}

/** Scripted host: records prompts and replays answers in order. */
function fakeHost(script: (string | undefined)[], inputs: (string | undefined)[] = []) {
  const prompts: string[] = [];
  const pending = [...inputs];
  const host: AskUiHost = {
    select: (title) => {
      prompts.push(title);
      return Promise.resolve(script.shift());
    },
    input: () => Promise.resolve(pending.shift()),
  };
  return { host, prompts };
}

test("a well-formed payload parses and normalizes defaults", () => {
  const input = okParse({
    ...single,
    contextNote: "the fork matters",
    timeoutMs: 1200,
  });
  assert.equal(input.questions.length, 1);
  const question = input.questions[0];
  assert.equal(question?.multiSelect, false, "multiSelect defaults to false");
  assert.equal(question.allowOther, true, "allowOther defaults to true");
  assert.equal(input.timeoutMs, 1200);
});

test("invalid payloads are rejected with a path-shaped error", () => {
  assert.match(errorOf(null), /must be an object/u);
  assert.match(errorOf({}), /questions must be an array/u);
  assert.match(errorOf({ questions: [] }), /must not be empty/u);

  const tooMany = {
    questions: Array.from({ length: MAX_QUESTIONS + 1 }, (_unused, index) => ({
      id: `q${String(index)}`,
      header: `H${String(index)}`,
      question: "?",
      options: [{ label: "a" }],
    })),
  };
  assert.match(errorOf(tooMany), /at most 8 entries/u);

  assert.match(
    errorOf({ questions: [{ id: "", header: "H", question: "?", options: [{ label: "a" }] }] }),
    /id must be a non-empty string/u,
  );
  assert.match(
    errorOf({
      questions: [{ id: "a", header: "x".repeat(MAX_HEADER_LENGTH + 1), question: "?", options: [{ label: "a" }] }],
    }),
    /at most 16 characters/u,
  );
  assert.match(
    errorOf({
      questions: [
        { id: "a", header: "A", question: "?", options: [{ label: "a" }] },
        { id: "a", header: "B", question: "?", options: [{ label: "b" }] },
      ],
    }),
    /duplicate id "a"/u,
  );
  assert.match(
    errorOf({ questions: [{ id: "a", header: "A", question: "?", options: [{ label: "" }] }] }),
    /option label must be a non-empty string/u,
  );
  assert.match(
    errorOf({ questions: [{ id: "a", header: "A", question: "?", options: [], allowOther: false }] }),
    /at least one option when allowOther is false/u,
  );
  assert.match(
    errorOf({ questions: [{ id: "a", header: "A", question: "?", options: [{ label: "x" }], multiSelect: "yes" }] }),
    /multiSelect must be a boolean/u,
  );
  assert.match(errorOf({ ...single, timeoutMs: -1 }), /non-negative finite number/u);
  assert.match(errorOf({ ...single, timeoutMs: Number.POSITIVE_INFINITY }), /non-negative finite number/u);
  assert.match(errorOf({ ...single, contextNote: 5 }), /contextNote must be a string/u);
});

test("options may be empty only when custom answers are allowed", () => {
  const parsed = okParse({ questions: [{ id: "a", header: "A", question: "name?", options: [] }] });
  assert.deepEqual(parsed.questions[0]?.options, []);
});

test("selections normalize to value ?? label", () => {
  const question = okParse(single).questions[0];
  assert.ok(question);
  assert.equal(resolveOptionValue(question, "Extension only"), "agent/extensions/devtools");
  assert.equal(resolveOptionValue(question, "Docs too"), "Docs too", "a label without value is its own value");
  assert.deepEqual(toAnswer(question, ["Docs too"]), { selected: ["Docs too"], source: "option" });
});

test("custom answers are trimmed and marked as their own source", () => {
  const question = okParse(single).questions[0];
  assert.ok(question);
  assert.deepEqual(toAnswer(question, [], "  both  "), { selected: [], otherText: "both", source: "other" });
  assert.deepEqual(toAnswer(question, [], "   "), { selected: [], source: "none" });
  assert.deepEqual(toAnswer(question, ["Docs too"], "plus tests"), {
    selected: ["Docs too"],
    otherText: "plus tests",
    source: "other",
  });
});

test("non-answered outcomes still answer every question id", () => {
  const input = okParse(single);
  for (const result of [
    unsupportedResult(input, "no UI"),
    cancelledResult(input, {}, "dismissed"),
    timeoutResult(input, {}),
  ]) {
    assert.deepEqual(Object.keys(result.answers), ["scope"]);
    assert.deepEqual(result.answers["scope"], { selected: [], source: "none" });
  }
  assert.equal(unsupportedResult(input, "no UI").status, "unsupported");
  assert.equal(cancelledResult(input, {}, "dismissed").status, "cancelled");
  assert.match(timeoutResult(input, {}).reason ?? "", /timeoutMs/u);
});

test("partial answers survive a cancellation", () => {
  const input = okParse({
    questions: [
      { id: "a", header: "A", question: "one?", options: [{ label: "x" }] },
      { id: "b", header: "B", question: "two?", options: [{ label: "y" }] },
    ],
  });
  const result = cancelledResult(input, { a: { selected: ["x"], source: "option" } }, "dismissed at 2");
  assert.deepEqual(result.answers["a"], { selected: ["x"], source: "option" });
  assert.deepEqual(result.answers["b"], { selected: [], source: "none" });
});

test("emptyAnswers covers each id without allocating shared state", () => {
  const input = okParse(single);
  const first = emptyAnswers(input);
  const second = emptyAnswers(input);
  assert.notEqual(first, second);
  first["scope"] = { selected: ["x"], source: "option" };
  assert.deepEqual(second["scope"], { selected: [], source: "none" });
});

test("guard resolves the work and clears the timeout handle", async () => {
  const cleared: unknown[] = [];
  const timers: TimerHost = {
    setTimeout: () => "handle",
    clearTimeout: (handle) => cleared.push(handle),
  };
  const value = await guard(Promise.resolve("done"), {
    timeoutMs: 1000,
    signal: undefined,
    onTimeout: () => "timed-out",
    onAbort: () => "aborted",
    timers,
  });
  assert.equal(value, "done");
  assert.deepEqual(cleared, ["handle"], "the pending timer must not survive a fast answer");
});

test("guard reports a timeout when the work never settles", async () => {
  let fire: (() => void) | undefined;
  const timers: TimerHost = {
    setTimeout: (callback) => {
      fire = callback;
      return "handle";
    },
    clearTimeout: () => undefined,
  };
  const pending = guard(new Promise<string>(() => undefined), {
    timeoutMs: 10,
    signal: undefined,
    onTimeout: () => "timed-out",
    onAbort: () => "aborted",
    timers,
  });
  fire?.();
  assert.equal(await pending, "timed-out");
});

test("guard honours an already-aborted signal", async () => {
  const controller = new AbortController();
  controller.abort();
  const value = await guard(new Promise<string>(() => undefined), {
    timeoutMs: undefined,
    signal: controller.signal,
    onTimeout: () => "timed-out",
    onAbort: () => "aborted",
  });
  assert.equal(value, "aborted");
});

test("guard skips timers entirely when no timeout is requested", async () => {
  const timers: TimerHost = {
    setTimeout: () => {
      throw new Error("must not arm a timer");
    },
    clearTimeout: () => undefined,
  };
  const value = await guard(Promise.resolve("done"), {
    timeoutMs: undefined,
    signal: undefined,
    onTimeout: () => "timed-out",
    onAbort: () => "aborted",
    timers,
  });
  assert.equal(value, "done");
  assert.equal(DEFAULT_TIMEOUT_MS, 300_000);
});

test("prompts carry a 1/N stepper and the reason", () => {
  const input = okParse({ ...single, contextNote: "two valid designs" });
  const question = input.questions[0];
  assert.ok(question);
  const prompt = formatPrompt(question, 0, 3, input.contextNote);
  assert.match(prompt, /^\[1\/3\] Scope\nWhich files should change\?\nWhy: two valid designs$/u);
  assert.equal(formatPrompt(question, 2, 3), "[3/3] Scope\nWhich files should change?");
});

test("single select returns the resolved value", async () => {
  const input = okParse(single);
  const { host, prompts } = fakeHost(["Extension only"]);
  const result = await runQuestions(input, host);
  assert.equal(result.status, "answered");
  assert.deepEqual(result.answers["scope"], {
    selected: ["agent/extensions/devtools"],
    source: "option",
  });
  assert.deepEqual(prompts, ["[1/1] Scope\nWhich files should change?"]);
});

test("single select exposes the custom-answer path when allowed", async () => {
  const input = okParse(single);
  const { host, prompts } = fakeHost([OTHER_LABEL], ["both halves"]);
  const result = await runQuestions(input, host);
  assert.deepEqual(result.answers["scope"], { selected: [], otherText: "both halves", source: "other" });
  assert.equal(prompts.length, 1, "custom text comes from the input host, not another select");
});

test("allowOther:false hides the custom-answer path", async () => {
  const input = okParse({
    questions: [{ id: "a", header: "A", question: "pick", options: [{ label: "x" }], allowOther: false }],
  });
  const choices: string[][] = [];
  const host: AskUiHost = {
    select: (_title, options) => {
      choices.push(options);
      return Promise.resolve("x");
    },
    input: () => Promise.reject(new Error("must not ask for custom text")),
  };
  const result = await runQuestions(input, host);
  assert.deepEqual(choices, [["x"]]);
  assert.deepEqual(result.answers["a"], { selected: ["x"], source: "option" });
});

test("multi select toggles, keeps state visible and finishes on Done", async () => {
  const input = okParse({
    questions: [
      {
        id: "files",
        header: "Files",
        question: "which?",
        multiSelect: true,
        options: [{ label: "a.ts" }, { label: "b.ts" }],
      },
    ],
  });
  const seen: string[][] = [];
  const script = ["[ ] a.ts", "[ ] b.ts", DONE_LABEL];
  const host: AskUiHost = {
    select: (_title, options) => {
      seen.push(options);
      return Promise.resolve(script.shift());
    },
    input: () => Promise.reject(new Error("unused")),
  };
  const result = await runQuestions(input, host);
  assert.deepEqual(result.answers["files"], { selected: ["a.ts", "b.ts"], source: "option" });
  assert.deepEqual(seen.at(-1), ["[x] a.ts", "[x] b.ts", OTHER_LABEL, DONE_LABEL]);
});

test("multi select can add custom text on top of toggles", async () => {
  const input = okParse({
    questions: [{ id: "f", header: "F", question: "which?", multiSelect: true, options: [{ label: "a" }] }],
  });
  const script = ["[ ] a", OTHER_LABEL];
  const host: AskUiHost = {
    select: () => Promise.resolve(script.shift()),
    input: () => Promise.resolve("c"),
  };
  const result = await runQuestions(input, host);
  assert.deepEqual(result.answers["f"], { selected: ["a"], otherText: "c", source: "other" });
});

test("an empty custom answer does not end the multi-select loop", async () => {
  const input = okParse({
    questions: [{ id: "f", header: "F", question: "which?", multiSelect: true, options: [{ label: "a" }] }],
  });
  const script = [OTHER_LABEL, DONE_LABEL];
  const host: AskUiHost = {
    select: () => Promise.resolve(script.shift()),
    input: () => Promise.resolve("   "),
  };
  const result = await runQuestions(input, host);
  assert.deepEqual(result.answers["f"], { selected: [], source: "none" });
});

test("dismissing a step cancels the batch and keeps earlier answers", async () => {
  const input = okParse({
    questions: [
      { id: "a", header: "A", question: "one?", options: [{ label: "x" }] },
      { id: "b", header: "B", question: "two?", options: [{ label: "y" }] },
    ],
  });
  const { host } = fakeHost(["x", undefined]);
  const result = await runQuestions(input, host);
  assert.equal(result.status, "cancelled");
  assert.match(result.reason ?? "", /question 2 of 2/u);
  assert.deepEqual(result.answers["a"], { selected: ["x"], source: "option" });
  assert.deepEqual(result.answers["b"], { selected: [], source: "none" });
});

test("tool content stays free of escape sequences", () => {
  const input = okParse(single);
  const result = { status: "answered" as const, answers: { scope: { selected: ["a"], source: "option" as const } } };
  const text = formatAskSummary(result, input);
  assert.equal(text, "Scope: a");
  assert.equal(text.includes("\u001b"), false);
  assert.equal(formatAskSummary(cancelledResult(input, {}, "dismissed"), input), "cancelled: dismissed");
});

test("free text is stripped of ANSI, OSC and control sequences", () => {
  const question = okParse(single).questions[0];
  assert.ok(question);
  const answer = toAnswer(question, [], "\u001b]0;owned\u0007deploy\u001b[31m now\u0000 please");
  assert.equal(answer.otherText, "deploy now please");
  assert.equal(answer.source, "other");
  assert.equal(answer.otherText.includes("\u001b"), false);
});

test("a payload that is only escapes collapses to no answer", () => {
  const question = okParse(single).questions[0];
  assert.ok(question);
  assert.deepEqual(toAnswer(question, [], "\u001b[31m\u001b[0m"), { selected: [], source: "none" });
});

/** N single-select questions, each with one option. */
function ballast(count: number, multiSelect = false) {
  return {
    questions: Array.from({ length: count }, (_unused, index) => ({
      id: "q" + String(index),
      header: "Q" + String(index),
      question: "?",
      options: [{ label: "a" }],
      multiSelect,
    })),
  };
}

test("a plain batch is limited by cost, not by a magic count", () => {
  assert.equal(parseAskInput(ballast(5)).ok, true, "five single-selects still fit the budget");
  const overflow = parseAskInput(ballast(6));
  if (overflow.ok) throw new Error("expected rejection");
  assert.match(overflow.error, /cost 6 of 5/u);
  assert.match(overflow.error, /split the batch across turns/u, "the error must say how to recover");
});

test("multi-select questions cost more because they loop", () => {
  assert.equal(parseAskInput(ballast(2, true)).ok, true, "two multi-selects cost 4");
  const overflow = parseAskInput(ballast(3, true));
  if (overflow.ok) throw new Error("three multi-selects cost 6 and must be rejected");
  assert.match(overflow.error, /cost 6 of 5/u);
});

test("the hard ceiling still rejects absurd batches before costing them", () => {
  const huge = parseAskInput(ballast(MAX_QUESTIONS + 1));
  if (huge.ok) throw new Error("expected rejection");
  assert.match(huge.error, /at most 8 entries/u);
});

test("cost is exposed so callers can preview a batch", () => {
  const parsed = okParse({ questions: [...ballast(2).questions.map((q) => ({ ...q, id: q.id + "a" }))] });
  assert.equal(askBatchCost(parsed), 2);
  const mixed = okParse(ballast(2, true));
  assert.equal(askBatchCost(mixed), 4);
});
