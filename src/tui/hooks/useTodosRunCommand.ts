// `/todos run [--parallel]` execution for the TUI session view.
//
// The runner needs a large, mostly-ref-shaped dependency bag (live state,
// dispatch, permission manager, tool set, executors, abort signal) and it must
// stay identity-stable: `handleSubmit` captures it and the cascade calls it on
// every `/todos run`. It therefore lives here with its own ref bundle instead
// of inline in the component.
//
// Behavior preserved from the inline version:
//   - a confirmed plan reuses the snapshot captured at confirmation time,
//   - the submission is echoed as a user message before the runner starts,
//   - the prompt box is cleared and the view jumps to the bottom,
//   - a synthetic `done` loop event closes the turn when the runner returns.

import { useCallback, useRef, type Dispatch, type MutableRefObject } from "react";
import { runTodos, type TodosRunExecutors } from "../tui-core/command-runners.ts";
import { buildTodosRunContext, resolveTodosRunArgs } from "../todos-run-context.ts";
import type { PermissionManager } from "../../permissions.ts";
import type { ToolProvider } from "../../tools/types.ts";
import type { AgentMessage } from "../../types.ts";
import type { SlashCommand } from "../slash-commands.ts";
import type { PendingTodoRunPlan, TuiAction, TuiState } from "../state.ts";

export type UseTodosRunCommandOptions = {
  cwd: string;
  dispatch: Dispatch<TuiAction>;
  getState: () => TuiState;
  getSessionId: () => string;
  getPermissionManager: () => PermissionManager;
  getExecutors: () => TodosRunExecutors;
  /** Live agent tool set (the runner may invoke tools directly). */
  getTools: () => ToolProvider;
  abortSignal: () => AbortSignal;
  historyRef: MutableRefObject<AgentMessage[]>;
  clearInput: () => void;
  jumpToBottom: () => void;
  /** Plan captured by the confirmation card, consumed by the confirmed run. */
  confirmedPlanRef: MutableRefObject<PendingTodoRunPlan | undefined>;
  setPendingTodoRunPlan: (plan: PendingTodoRunPlan | undefined) => void;
};

export function useTodosRunCommand(options: UseTodosRunCommandOptions) {
  // Read every value through the ref bundle so the returned callback never
  // changes identity; `handleSubmit` and the cascade capture it once.
  const optionsRef = useRef(options);
  optionsRef.current = options;

  return useCallback(
    async (input: string, parsed: SlashCommand, confirmed = false) => {
      if (!parsed || parsed.cmd !== "todos-run") return;
      const current = optionsRef.current;
      const approvedPlan = confirmed ? current.confirmedPlanRef.current : undefined;

      current.clearInput();
      current.jumpToBottom();
      current.dispatch({ type: "USER_MESSAGE", text: input });
      await runTodos(
        buildTodosRunContext({
          getState: current.getState,
          dispatch: (action) => current.dispatch(action),
          sessionId: current.getSessionId(),
          permissionManager: current.getPermissionManager(),
          cwd: current.cwd,
          allTools: current.getTools(),
          abortSignal: current.abortSignal(),
          todosRunExecutors: current.getExecutors(),
          clearInput: current.clearInput,
          onConfirmTodoRun: (pending) => {
            current.confirmedPlanRef.current = pending;
            current.setPendingTodoRunPlan(pending);
          },
          todoRunConfirmed: confirmed,
          todoRunSnapshot: approvedPlan?.todos,
        }),
        resolveTodosRunArgs(approvedPlan?.parsed, parsed.args),
      );
      current.confirmedPlanRef.current = undefined;
      current.dispatch({ type: "LOOP_EVENT", event: { type: "done", messages: current.historyRef.current } });
    },
    [],
  );
}
