// Steering buffer state for the Ink session view.
//
// Owns the "Send Immediately" half of follow-up messages: while a turn is
// running, a steered message lands in `SteeringQueue` and is drained by
// `runSessionTurn` at the loop's next checkpoint (see src/tui/steering-queue.ts
// for why the injection point already exists in the core loop, and why `/now`
// sits next to Ctrl+Enter).
//
// The hook keeps this state out of `AgentSessionApp`, which is already at the
// file-size limit. Its `actions` object is identity-stable, so the stable
// `handleSubmit` can capture it without a ref and without listing it as a
// dependency; only `steerCount` is reactive, and only the badge reads it.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch } from "react";
import { SteeringQueue, parseSteerCommand } from "../steering-queue.ts";
import { PromptQueue } from "../prompt-queue.ts";
import { useLazyRef } from "./useLazyRef.ts";
import type { TuiAction } from "../state.ts";

export type UseSteeringOptions = {
  /** Prompt queue a turn's leftover steering salvages into, so text is never lost. */
  promptQueue: PromptQueue;
  /** Whether a turn is in flight; steering only makes sense while one is. */
  busy: boolean;
  dispatch: Dispatch<TuiAction>;
  setInput: (value: string) => void;
};

/** Outcome of routing submitted text through the `/now` steering command. */
export type SteerSubmitResult =
  /** Not a steering command — submit through the normal path. */
  | { kind: "not-steer" }
  /** The command consumed the input (injected, or explained why it cannot). */
  | { kind: "handled" }
  /** Idle session: run the payload as an ordinary turn instead. */
  | { kind: "start-turn"; text: string };

export type SteeringController = {
  /** Messages waiting to be injected; drives the `Steering n` badge. */
  steerCount: number;
  /** Identity-stable actions, safe to capture from a stable `useCallback`. */
  actions: SteeringActions;
};

export type SteeringActions = {
  /** Drain every pending message and refresh the badge (called by the loop). */
  takeSteeringMessages: () => string[];
  /** Queue completion messages without showing them as typed user prompts. */
  pushCompletion: (texts: readonly string[]) => void;
  /** Route `/now <message>`; call before the busy branch of a submit. */
  submitSteerCommand: (text: string) => SteerSubmitResult;
  /**
   * Steer with the current draft, from the Ctrl+Enter chord.
   * Returns false when the chord should fall through to normal editing.
   */
  steerDraft: (draft: string) => boolean;
  /** Pending messages, read-only (for the queue popup). */
  listSteering: () => readonly string[];
};

export function useSteering({
  promptQueue,
  busy,
  dispatch,
  setInput,
}: UseSteeringOptions): SteeringController {
  const queueRef = useLazyRef(() => new SteeringQueue());
  const [steerCount, setSteerCount] = useState(0);
  // The only per-render input the actions need. Reading it through a ref keeps
  // every action identity-stable, which is what lets `handleSubmit` capture
  // them without a dependency. `dispatch` (React) and `setInput` (a stable
  // useCallback) are already stable, so they need no ref.
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const pushSteering = useCallback((text: string) => {
    queueRef.current.push(text);
    setSteerCount(queueRef.current.size);
  }, []);

  const takeSteeringMessages = useCallback((): string[] => {
    const taken = queueRef.current.takeAll();
    if (taken.length > 0) setSteerCount(0);
    return taken;
  }, []);

  const pushCompletion = useCallback((texts: readonly string[]): void => {
    if (texts.length === 0) return;
    for (const text of texts) queueRef.current.push(text);
    setSteerCount(queueRef.current.size);
  }, []);

  const submitSteerCommand = useCallback((text: string): SteerSubmitResult => {
    const parsed = parseSteerCommand(text);
    if (parsed === undefined) return { kind: "not-steer" };
    setInput("");
    if (!parsed.text) {
      dispatch({
        type: "ADD_NOTICE",
        title: "Steer",
        text: busyRef.current
          ? "Usage: /now <message> sends your follow-up into the running turn."
          : "No turn is running - just send the message normally.",
      });
      return { kind: "handled" };
    }
    if (busyRef.current) {
      pushSteering(parsed.text);
      return { kind: "handled" };
    }
    return { kind: "start-turn", text: parsed.text };
  }, [dispatch, pushSteering, setInput]);

  const steerDraft = useCallback((draft: string): boolean => {
    // Idle: nothing to steer into, so let the caller insert a newline.
    if (!busyRef.current) return false;
    const text = draft.trim();
    // An empty draft has nothing to inject, so fall through to normal editing
    // (Ctrl+Enter keeps inserting a newline) instead of swallowing the chord.
    if (!text) return false;
    pushSteering(text);
    setInput("");
    return true;
  }, [pushSteering, setInput]);

  // A turn that ends (abort, error, or completion) can leave steered messages
  // undelivered — the loop only polls between model calls. Move them to the
  // front of the prompt queue so the next drain sends them as an ordinary turn
  // instead of silently dropping what the user already typed.
  useEffect(() => {
    if (busy) return;
    const leftover = queueRef.current.takeAll();
    if (leftover.length === 0) return;
    // Salvage at the head so a follow-up that couldn't be injected mid-turn
    // runs before completion prompts queued behind it.
    promptQueue.unshift(...leftover);
    setSteerCount(0);
  }, [busy, promptQueue]);

  // Every member is a stable useCallback, so this identity never changes.
  const listSteering = useCallback(() => queueRef.current.peek(), []);
  const actions = useMemo(
    () => ({ takeSteeringMessages, pushCompletion, submitSteerCommand, steerDraft, listSteering }),
    [takeSteeringMessages, pushCompletion, submitSteerCommand, steerDraft, listSteering],
  );

  return { steerCount, actions };
}
