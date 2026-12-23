import { useInput } from "ink";
import type { Dispatch } from "react";
import type { PendingTodoRunPlan, TuiAction } from "../../state.ts";

type TodoRunConfirmation = {
  /** The plan awaiting confirmation, if any. */
  pending: PendingTodoRunPlan | undefined;
  /** Clear the pending plan (called on both accept and cancel). */
  clear: () => void;
  /** Start the run for a confirmed plan. */
  run: (plan: PendingTodoRunPlan) => void;
  /** Gate the key handler to the active session. */
  active: boolean;
};

/**
 * `A`/Enter accepts a pending `/todos run` plan, `D`/Esc cancels it.
 *
 * The handler only listens while a plan is pending, so the keys keep their
 * normal meaning everywhere else.
 */
export function useTodoRunConfirmation(
  dispatch: Dispatch<TuiAction>,
  { pending, clear, run, active }: TodoRunConfirmation,
): void {
  useInput(
    (input, key) => {
      if (!pending) return;
      if (input.toLowerCase() === "a" || key.return) {
        clear();
        run(pending);
        return;
      }
      if (key.escape || input.toLowerCase() === "d") {
        clear();
        dispatch({ type: "ADD_NOTICE", title: "Todo runner", text: "Run cancelled." });
      }
    },
    { isActive: active && Boolean(pending) },
  );
}
