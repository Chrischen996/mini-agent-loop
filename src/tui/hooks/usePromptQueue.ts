import { useCallback, useState, useSyncExternalStore } from "react";
import { PromptQueue } from "../prompt-queue.ts";
import { useLazyRef } from "./useLazyRef.ts";

/**
 * Own a `PromptQueue` for the lifetime of the component and subscribe to its
 * wait count.
 *
 * The queue is the single source of truth for both the pending prompts and the
 * status bar's "Queue n" badge. Binding the badge through
 * `useSyncExternalStore` means every push/shift/unshift updates it without the
 * caller remembering to mirror the length into component state — the class of
 * bug this replaced.
 */
export function usePromptQueue(): {
  promptQueue: PromptQueue;
  queuedCount: number;
  /** Ctrl+O popup visibility; the popup itself lives in components/QueuePopup.tsx. */
  popup: { open: boolean; toggle: () => void };
} {
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((value) => !value), []);
  const promptQueue = useLazyRef(() => new PromptQueue()).current;
  const subscribe = useCallback(
    (onChange: () => void) => promptQueue.subscribe(onChange),
    [promptQueue],
  );
  const queuedCount = useSyncExternalStore(subscribe, () => promptQueue.getSnapshot());
  return { promptQueue, queuedCount, popup: { open, toggle } };
}
