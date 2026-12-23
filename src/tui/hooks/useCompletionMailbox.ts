import { useEffect, type Dispatch, type MutableRefObject } from "react";
import {
  completionMailbox,
  renderCompletionMessage,
  type CompletionMessage,
} from "../../session/completion-mailbox.ts";
import type { PromptQueue } from "../prompt-queue.ts";
import type { SteeringActions } from "./useSteering.ts";
import type { TuiAction, TuiState } from "../state.ts";

export type CompletionMailboxOptions = {
  active: boolean;
  conversationId: string;
  dispatch: Dispatch<TuiAction>;
  stateRef: MutableRefObject<TuiState>;
  promptQueue: PromptQueue;
  handleSubmitRef: MutableRefObject<(text: string) => Promise<void>>;
};

/** Connect the core-owned completion mailbox to the active Ink session. */
export function useCompletionMailbox({
  active,
  conversationId,
  dispatch,
  stateRef,
  promptQueue,
  handleSubmitRef,
}: CompletionMailboxOptions): void {
  useEffect(() => {
    if (!active) return;
    const queue = (messages: readonly CompletionMessage[]): void => {
      for (const message of messages) {
        const text = renderCompletionMessage(message);
        if (stateRef.current.busy || stateRef.current.pendingPermission || stateRef.current.pendingModeRequest || stateRef.current.pendingQuestion) {
          // Parked for the wake drain in useBackgroundWakeups, which marks the
          // wake delivered at submit time (via subagentWakeId).
          promptQueue.push(text);
        } else {
          void handleSubmitRef.current(text);
          // Submitted to the model right now: record delivery for the owner.
          // Bookkeeping failures must not break the hand-off.
          try {
            void Promise.resolve(message.onDelivered?.()).catch(() => undefined);
          } catch {
            // Owner bookkeeping, not delivery.
          }
        }
      }
    };
    let unregister: () => void = () => {};
    const subscribe = (): void => {
      unregister = completionMailbox.register(conversationId, {
      isRunning: () => stateRef.current.busy,
      inject: () => false,
      queue,
      });
    };
    subscribe();
    const unsubscribe = completionMailbox.subscribe(() => {
      if (!completionMailbox.list(conversationId).length) return;
      subscribe();
    });
    void completionMailbox.drain(conversationId).catch((error) => {
      dispatch({
        type: "ADD_NOTICE",
        title: "Completion delivery failed",
        text: error instanceof Error ? error.message : String(error),
      });
    });
    return () => {
      unsubscribe();
      unregister();
    };
  }, [active, conversationId, dispatch, handleSubmitRef, promptQueue, stateRef]);
}
