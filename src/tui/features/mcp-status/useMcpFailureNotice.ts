import { useEffect } from "react";
import type { Dispatch } from "react";
import type { TuiAction } from "../../state.ts";

/**
 * Required-MCP failure after deferred startup.
 *
 * Deferred startup keeps the UI alive while handshakes run, so a required
 * server that fails must surface as an in-app notice instead of a black-screen
 * abort before the first frame. The process then exits nonzero so scripted
 * callers see the failure.
 *
 * Optional-server failures are not handled here; they stay visible through the
 * status segment (`useMcpStatus`).
 */
export function useMcpFailureNotice(
  mcpFailure: { promise: Promise<Error | undefined> } | undefined,
  dispatch: Dispatch<TuiAction>,
  exit: () => void,
): void {
  useEffect(() => {
    if (!mcpFailure) return;
    let cancelled = false;
    void mcpFailure.promise
      .then((failure) => {
        if (cancelled || !failure) return;
        dispatch({
          type: "ADD_NOTICE",
          title: "MCP unavailable",
          text: `${failure.message}\nRequired MCP servers must start before the session can run. Fix MINI_AGENT_MCP_CONFIG or mark the server optional, then restart.`,
        });
        exit();
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [mcpFailure, dispatch, exit]);
}
