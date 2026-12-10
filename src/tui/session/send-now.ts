// "Send immediately" while a turn is running.
//
// Ctrl+Enter and `/now <message>` both land here. The semantics are subtle and
// were previously inlined in the session component:
//
//   - If a background handoff is already in flight, the new text is appended to
//     the queue and the caller is told the input was consumed.
//   - Otherwise the text is pushed to the front of the queue and the active
//     turn is aborted with the `send_now` reason, which makes the loop restart
//     with the queued text.
//   - A foreground command that is *waiting* (blocked on the user or on a
//     sendable wait) is first moved to the background so the new message can
//     start without killing that command.
//
// Extracted as a factory so the session view keeps only the refs it owns.

import type { Dispatch } from "react";
import type { BgTaskManager } from "../../bg-tasks/manager.ts";
import type { PromptQueue } from "../prompt-queue.ts";
import type { TuiAction, TuiState } from "../state.ts";

export type SendNowDeps = {
  /** Live reducer state; read at call time, not captured. */
  getState: () => TuiState;
  dispatch: Dispatch<TuiAction>;
  setInput: (value: string) => void;
  queue: PromptQueue;
  /** Resolves the background-task manager, or null/undefined when none is bound. */
  getBgManager: () => BgTaskManager | null | undefined;
  /** Controller for the in-flight turn. */
  abort: () => AbortController;
  /** True while a foreground→background handoff is still settling. */
  sendNowPendingRef: { current: boolean };
};

/**
 * Queue the message ahead of the running turn and restart it.
 *
 * Returns `false` only when there is nothing to send (no text, empty queue,
 * idle session) so the caller can fall through to normal handling.
 */
export function sendNowWhileBusy(deps: SendNowDeps, text?: string): boolean {
  if (!deps.getState().busy) return false;
  const trimmed = text?.trim() ?? "";

  if (deps.sendNowPendingRef.current) {
    if (trimmed) deps.queue.push(trimmed);
    deps.setInput("");
    return true;
  }

  if (trimmed) deps.queue.unshift(trimmed);
  else if (deps.queue.isEmpty) return false;

  deps.setInput("");
  const activeController = deps.abort();
  const manager = deps.getBgManager();

  if (manager?.isForegroundWaiting()) {
    deps.sendNowPendingRef.current = true;
    void manager.backgroundForegroundTask().then((taskId) => {
      deps.sendNowPendingRef.current = false;
      if (!taskId) return;
      deps.dispatch({
        type: "ADD_NOTICE",
        title: "Sending now",
        text: `The waiting command moved to the background (${taskId}). Starting your message.`,
      });
      activeController.abort("send_now");
    }).catch((error) => {
      deps.sendNowPendingRef.current = false;
      deps.dispatch({
        type: "ADD_NOTICE",
        title: "Message queued",
        text: error instanceof Error ? error.message : String(error),
      });
    });
    return true;
  }

  activeController.abort("send_now");
  return true;
}
