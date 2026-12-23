import type { Dispatch, MutableRefObject } from "react";
import type { TuiAction } from "../state.ts";

/** Refuse session replacement while a foreground command still owns its history. */
export function rejectSessionSwitchWhileForegroundCommandRuns(
  foregroundCommandRunningRef: MutableRefObject<boolean>,
  dispatch: Dispatch<TuiAction>,
  setInput: (value: string) => void,
): boolean {
  if (!foregroundCommandRunningRef.current) return false;
  setInput("");
  dispatch({
    type: "ADD_NOTICE",
    title: "Session switch unavailable",
    text: "A foreground command is still running. Wait for it to finish before switching sessions.",
  });
  return true;
}

/** Claim the foreground session before an async restore begins. */
export async function runSessionSwitchWhileForegroundIdle<T>(
  foregroundCommandRunningRef: MutableRefObject<boolean>,
  dispatch: Dispatch<TuiAction>,
  setInput: (value: string) => void,
  switchSession: () => Promise<T>,
): Promise<T | undefined> {
  if (rejectSessionSwitchWhileForegroundCommandRuns(foregroundCommandRunningRef, dispatch, setInput)) return undefined;
  foregroundCommandRunningRef.current = true;
  try {
    return await switchSession();
  } finally {
    foregroundCommandRunningRef.current = false;
  }
}
