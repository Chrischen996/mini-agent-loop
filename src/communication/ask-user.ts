/**
 * Unified "ask the user" channel.
 *
 * Before this module each confirmation path had its own ad-hoc mechanism:
 * `request_permission_mode` returned a `modeRequest` field, MCP approval threw
 * from a gate, and plan approval used a readline prompt in the CLI. That left
 * no way for a model to ask an ordinary question ("which of these two files
 * did you mean?") and no single place a client had to implement.
 *
 * The contract here is deliberately narrow and *stateless on the tool side*:
 * the tool records the question on its result, the loop emits one event, and
 * the client answers by starting the next turn with the answer. Nothing in the
 * tool layer blocks, so a client that cannot render a question still degrades
 * to "the model asked in prose" instead of hanging.
 */

import type { ToolResult } from "../tools/types.ts";

export const ASK_USER_TOOL_NAME = "ask_user";

/**
 * Match the `ask_user` tool call in transcripts, including provider-namespaced
 * spellings (`functions.ask_user`). Used to keep the protocol tool row out of
 * the TUI: the pending-question card already surfaces the content.
 */
export function isAskUserToolName(name: string | undefined | null): boolean {
  const normalized = (name ?? "").trim().toLowerCase();
  return normalized === ASK_USER_TOOL_NAME || /(?:^|[.:/])ask_user$/.test(normalized);
}

export type AskUserQuestion = {
  /** The question, one or two sentences. */
  question: string;
  /** Optional card heading, for callers that want a workflow-specific title. */
  title?: string;
  /** Optional structured choices; empty means free-form. */
  options?: string[];
  /**
   * Options the model recommends, rendered with a star. These are ordinary
   * option indices, not a separate row: the user can still pick any option or
   * type a custom answer.
   */
  recommended?: number[];
  /** Commands to submit for each option instead of a model-visible answer. */
  actions?: string[];
  /** Allow more than one option to be selected. */
  multiSelect?: boolean;
  /** Why the model needs the answer, shown as secondary text. */
  reason?: string;
  /** In-process client workflow context; stripped when persisting the question. */
  workflow?: "specdev-clarification";
};

/** Structured request attached to a tool result by the `ask_user` tool. */
export type AskUserRequest = AskUserQuestion;

/**
 * Validate and normalize a raw `ask_user` tool result into a request.
 *
 * Returns `undefined` for anything malformed: a client must never render a
 * half-parsed question, because the user's answer would then be attached to a
 * question they never actually saw.
 */
export function readAskUserRequest(result: ToolResult): AskUserRequest | undefined {
  const raw = (result as ToolResult & { askUser?: unknown }).askUser;
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as Record<string, unknown>;
  const question = typeof candidate.question === "string" ? candidate.question.trim() : "";
  if (!question) return undefined;
  const title = typeof candidate.title === "string" ? candidate.title.trim() : "";
  const options = Array.isArray(candidate.options)
    ? candidate.options
        .map((option) => String(option).trim())
        .filter((option) => option.length > 0)
        .slice(0, 20)
    : undefined;
  const recommended = Array.isArray(candidate.recommended)
    ? candidate.recommended
        .map((index) => Number(index))
        .filter((index) => Number.isInteger(index) && index >= 0 && index < (options?.length ?? 0))
        .filter((index, position, all) => all.indexOf(index) === position)
        .sort((a, b) => a - b)
    : undefined;
  const reason = typeof candidate.reason === "string" ? candidate.reason.trim() : "";
  return {
    question,
    ...(title ? { title } : {}),
    ...(options && options.length > 0 ? { options } : {}),
    ...(recommended && recommended.length > 0 ? { recommended } : {}),
    ...(candidate.multiSelect === true ? { multiSelect: true } : {}),
    ...(reason ? { reason } : {}),
  };
}

/**
 * Prompt text that carries an answer back to the model.
 *
 * Mirrors `modeRequestContinuationPrompt`: the answer arrives as an ordinary
 * user message so the transcript stays readable and replayable, rather than as
 * a synthetic system turn that a resumed session cannot reproduce.
 */
export function askUserAnswerPrompt(question: string, answer: string, title?: string): string {
  return [
    "<system-reminder>",
    "The user answered your question.",
    ...(title ? [`<question-title>${title}</question-title>`] : []),
    `<question>${question}</question>`,
    `<answer>${answer}</answer>`,
    "Continue the task with this answer. Do not ask the same question again.",
    "</system-reminder>",
  ].join("\n");
}

/**
 * Persisted shape of a pending question: content only.
 *
 * The cursor and multi-select tick-boxes are view state that lives in the TUI
 * reducer; storing them would persist a highlight the user can no longer see
 * the context for. `toPersistedQuestion` strips them on save and the restore
 * path rebuilds them at their defaults.
 */
export type PersistedAskUserQuestion = Omit<AskUserQuestion, "workflow">;

/** Strip view state from a pending question for session persistence. */
export function toPersistedQuestion(
  question: AskUserQuestion & { cursor?: number; selected?: readonly number[] },
): PersistedAskUserQuestion {
  return {
    question: question.question,
    ...(question.title ? { title: question.title } : {}),
    ...(question.options && question.options.length > 0 ? { options: question.options } : {}),
    ...(question.recommended && question.recommended.length > 0 ? { recommended: question.recommended } : {}),
    ...(question.actions && question.actions.length > 0 ? { actions: question.actions } : {}),
    ...(question.multiSelect ? { multiSelect: true } : {}),
    ...(question.reason ? { reason: question.reason } : {}),
  };
}

/** Key handling for a rendered question panel (native key shape, Ink-free). */
type Key = { escape?: boolean; return?: boolean; ctrl?: boolean; shift?: boolean };

export type AskUserKeyDecision =
  | { kind: "select"; index: number }
  | { kind: "digit"; index: number }
  | { kind: "submit" }
  | { kind: "other" }
  | { kind: "dismiss" }
  | { kind: "none" };

/**
 * Map one key press while a question panel is open.
 *
 * Number keys pick an option directly (1-9), arrows move the cursor, Enter
 * submits the highlighted option, and Esc dismisses. Free-form questions use
 * the normal prompt input, so this only governs the option list.
 *
 * When options exist the card always appends one synthetic "type your own
 * answer" row after the last option: its 1-based number (digit `N+1`) and
 * the `o`/`0` keys select it.
 */
export function resolveAskUserKey(
  ch: string,
  key: Key,
  optionCount: number,
): AskUserKeyDecision {
  if (key.escape) return { kind: "dismiss" };
  if (optionCount <= 0) return { kind: "none" };
  if (key.return) return { kind: "submit" };
  if (/^[1-9]$/.test(ch)) {
    const index = Number(ch) - 1;
    return index < optionCount ? { kind: "digit", index } : index === optionCount ? { kind: "other" } : { kind: "none" };
  }
  // `o` / `0`: leave the option list and type a custom answer in the prompt.
  if (/^[o0]$/i.test(ch)) return { kind: "other" };
  return { kind: "none" };
}

/** Move the highlighted option with a bounded wrap-around. */
export function moveAskUserCursor(current: number, delta: number, optionCount: number): number {
  if (optionCount <= 0) return 0;
  const next = (current + delta) % optionCount;
  return next < 0 ? next + optionCount : next;
}

/** Render the chosen option(s) back into an answer string. */
export function formatAskUserAnswer(
  request: AskUserQuestion,
  selected: readonly number[],
): string {
  const options = request.options ?? [];
  if (options.length === 0) return "";
  const picked = [...new Set(selected)]
    .filter((index) => index >= 0 && index < options.length)
    .sort((a, b) => a - b)
    .map((index) => options[index]!);
  return picked.join(", ");
}
