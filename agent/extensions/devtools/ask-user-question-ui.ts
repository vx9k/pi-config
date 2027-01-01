/**
 * Interactive elicitation flow for `ask_user_question`.
 *
 * The flow talks to a tiny host interface instead of `pi-tui` directly: the
 * devtools tool passes `ctx.ui.select`/`ctx.ui.input`, and tests pass a scripted
 * fake. Nothing here renders, so no ANSI can leak into tool content.
 */

import {
  cancelledResult,
  emptyAnswers,
  settle,
  toAnswer,
  type AskAnswer,
  type AskQuestionInput,
  type AskUserQuestionInput,
  type AskUserQuestionResult,
} from "./ask-user-question.ts";

/** Minimal UI surface, mirroring `ctx.ui.select` / `ctx.ui.input`. */
export interface AskUiHost {
  select(title: string, options: string[]): Promise<string | undefined>;
  input(title: string, placeholder?: string): Promise<string | undefined>;
}

export const OTHER_LABEL = "Other — type a custom answer";
export const DONE_LABEL = "Done selecting";

const TOGGLE_PREFIX = /^\[[ x]\] /u;

/** Stepper-friendly prompt: `[2/3] Scope`, question text, then the reason. */
export function formatPrompt(question: AskQuestionInput, index: number, total: number, contextNote?: string): string {
  const head = `[${String(index + 1)}/${String(total)}] ${question.header}`;
  const body = [head, question.question];
  if (contextNote !== undefined && contextNote.trim() !== "") body.push(`Why: ${contextNote.trim()}`);
  return body.join("\n");
}

function choicesFor(question: AskQuestionInput): string[] {
  const labels = question.options.map((option) => option.label);
  return question.allowOther === false ? labels : [...labels, OTHER_LABEL];
}

async function readOther(host: AskUiHost, question: AskQuestionInput): Promise<string | undefined> {
  const text = await host.input(`${question.header}: custom answer`, "Type your answer");
  const trimmed = text?.trim() ?? "";
  return trimmed === "" ? undefined : trimmed;
}

async function pickOne(host: AskUiHost, prompt: string, question: AskQuestionInput): Promise<AskAnswer | undefined> {
  const chosen = await host.select(prompt, choicesFor(question));
  if (chosen === undefined) return undefined;
  if (chosen === OTHER_LABEL) {
    const text = await readOther(host, question);
    if (text === undefined) return undefined;
    return toAnswer(question, [], text);
  }
  return toAnswer(question, [chosen]);
}

async function pickMany(host: AskUiHost, prompt: string, question: AskQuestionInput): Promise<AskAnswer | undefined> {
  const selected = new Set<string>();
  for (;;) {
    const listed = question.options.map((option) => `${selected.has(option.label) ? "[x]" : "[ ]"} ${option.label}`);
    const extras = question.allowOther === false ? [DONE_LABEL] : [OTHER_LABEL, DONE_LABEL];
    const header = `${prompt}\n${String(selected.size)} selected`;
    const chosen = await host.select(header, [...listed, ...extras]);
    if (chosen === undefined) return undefined;
    if (chosen === DONE_LABEL) return toAnswer(question, [...selected]);
    if (chosen === OTHER_LABEL) {
      const text = await readOther(host, question);
      if (text === undefined) continue;
      return toAnswer(question, [...selected], text);
    }
    const label = chosen.replace(TOGGLE_PREFIX, "");
    if (selected.has(label)) selected.delete(label);
    else selected.add(label);
  }
}

/**
 * Step through every question in order.
 *
 * Cancelling any step aborts the batch: the answers gathered so far are kept
 * (so nothing is silently discarded) and the remaining ids fall back to `none`.
 */
export async function runQuestions(input: AskUserQuestionInput, host: AskUiHost): Promise<AskUserQuestionResult> {
  const answers: Record<string, AskAnswer> = {};
  const total = input.questions.length;
  for (const [index, question] of input.questions.entries()) {
    const prompt = formatPrompt(question, index, total, input.contextNote);
    const answer =
      question.multiSelect === true ? await pickMany(host, prompt, question) : await pickOne(host, prompt, question);
    if (answer === undefined) {
      return cancelledResult(input, answers, `cancelled at question ${String(index + 1)} of ${String(total)}`);
    }
    answers[question.id] = answer;
  }
  return settle("answered", { ...emptyAnswers(input), ...answers });
}
