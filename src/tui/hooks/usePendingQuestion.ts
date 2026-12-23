import { useCallback, type Dispatch, type MutableRefObject } from "react";
import {
  askUserAnswerPrompt,
  formatAskUserAnswer,
} from "../../communication/ask-user.ts";
import type { TuiAction, TuiState, PendingQuestionState } from "../state.ts";

/**
 * What the keyboard handler reports for a pending `ask_user` question.
 *
 * `move` and `select` are UI-only (they change the highlighted/selected rows);
 * `answer` submits the chosen option, and `dismiss` drops the question without
 * an answer. Keeping them separate means the reducer stays the single writer of
 * question state.
 */
export type QuestionDecision =
  | { kind: "move"; delta: number }
  | { kind: "select"; index: number }
  | { kind: "answer"; index?: number }
  | { kind: "other" }
  | { kind: "change-coder-model" }
  | { kind: "dismiss" };

export type UsePendingQuestionOptions = {
  /** Busy/pending state read at call time, not at render time. */
  stateRef: MutableRefObject<TuiState>;
  dispatch: Dispatch<TuiAction>;
  /** Submit the next prompt (identity-stable; the component stores it in a ref). */
  handleSubmitRef: MutableRefObject<(text: string) => Promise<void>>;
  /**
   * Release a pending `/specdev` clarification capture when the user skips
   * the card. The capture deliberately survives answered question turns, so
   * an explicit skip must clear it; otherwise a later plain prompt could save
   * an unrelated answer as the requirement spec.
   */
  onQuestionSkipped?: () => void | Promise<void>;
  /** Open the dedicated coder model command while retaining the pending card. */
  onChangeCoderModel?: () => void;
};

export type PendingQuestionActions = {
  /** Apply one keyboard decision against the pending question. */
  resolveQuestion: (decision: QuestionDecision) => Promise<void>;
};

/**
 * Wire the model's pending question back into the conversation.
 *
 * The answer is submitted as an ordinary prompt: `ask_user` already ended the
 * turn, so this is the "next user turn" the tool contract promises. Submitting
 * through `handleSubmitRef` keeps transcript rendering, queueing, and session
 * persistence on the path every other message uses — the same reason
 * `useBackgroundWakeups` never calls the turn runner directly.
 *
 * All state mutation goes through reducer actions (`MOVE_QUESTION_CURSOR`,
 * `TOGGLE_QUESTION_OPTION`, `CLEAR_QUESTION`), so the question card can be
 * replayed from a persisted session and the hook stays free of local mirrors.
 */
export function usePendingQuestion(options: UsePendingQuestionOptions): PendingQuestionActions {
  const { stateRef, dispatch, handleSubmitRef, onQuestionSkipped, onChangeCoderModel } = options;

  const submitAnswer = useCallback(
    (pending: PendingQuestionState, index: number | undefined) => {
      const questionOptions = pending.options ?? [];
      if (questionOptions.length === 0) return;
      const chosen = index ?? pending.cursor;
      if (chosen < 0 || chosen > questionOptions.length) return;
      const hasAction = pending.actions !== undefined && chosen < pending.actions.length;
      if (hasAction) {
        const action = pending.actions![chosen]!;
        dispatch({ type: "CLEAR_QUESTION" });
        if (!action.trim()) return;
        const commands = action.split("\n").map((command) => command.trim()).filter(Boolean);
        void (async () => {
          for (const command of commands) {
            await handleSubmitRef.current(command);
          }
        })();
        return;
      }
      const optionCount = questionOptions.length;
      // The synthetic Other row is an action ("type your own"), not an option:
      // leave the option list and return focus to the prompt for every mode.
      if (chosen === optionCount) {
        dispatch({ type: "CLEAR_QUESTION" });
        return;
      }
      const picked = pending.multiSelect && pending.selected.length > 0
        ? pending.selected
        : [chosen];
      const answer = formatAskUserAnswer(
        {
          question: pending.question,
          ...(pending.title ? { title: pending.title } : {}),
          options: questionOptions,
          multiSelect: pending.multiSelect,
        },
        picked,
      );
      if (!answer) return;
      dispatch({ type: "CLEAR_QUESTION" });
      void handleSubmitRef.current(askUserAnswerPrompt(pending.question, answer, pending.title));
    },
    [dispatch, handleSubmitRef],
  );

  const resolveQuestion = useCallback(
    async (decision: QuestionDecision) => {
      const pending = stateRef.current.pendingQuestion;
      if (!pending) return;
      if (decision.kind === "move") {
        dispatch({ type: "MOVE_QUESTION_CURSOR", delta: decision.delta });
        return;
      }
      if (decision.kind === "select") {
        dispatch({ type: "TOGGLE_QUESTION_OPTION", index: decision.index });
        return;
      }
      if (decision.kind === "change-coder-model") {
        if (pending.workflow === "specdev-clarification") onChangeCoderModel?.();
        return;
      }
      if (decision.kind === "dismiss") {
        dispatch({ type: "CLEAR_QUESTION" });
        await onQuestionSkipped?.();
        dispatch({
          type: "ADD_NOTICE",
          title: "Question skipped",
          text: "The model will continue without an answer.",
        });
        return;
      }
      if (decision.kind === "other") {
        dispatch({ type: "CLEAR_QUESTION" });
        return;
      }
      submitAnswer(pending, decision.index);
    },
    [dispatch, stateRef, submitAnswer, onQuestionSkipped, onChangeCoderModel],
  );

  return { resolveQuestion };
}
