import { useEffect, useRef } from "react";
import type { Dispatch } from "react";
import type { TuiAction } from "../../state.ts";
import type { DiagnosticsNotice } from "./useDiagnosticsNotices.ts";

export type UseDiagnosticsNoticeSinkOptions = {
  /** Notice addressed to this session by the root container. */
  notice?: DiagnosticsNotice;
  /** This session owns the screen (only it may append a transcript row). */
  active: boolean;
  /** Identity this session was mounted with. */
  agentId: string;
  dispatch: Dispatch<TuiAction>;
  /** Acknowledge the notice so the root can surface the next one. */
  onHandled?: (seq: number) => void;
};

/**
 * Consume a routed diagnostics notice into the transcript.
 *
 * The root already addressed the notice to this session, but the id and
 * `active` are re-checked here because a switch can race the effect and the
 * sessions share one terminal. The last consumed `seq` is tracked so a
 * re-delivered notice object cannot append the same row twice.
 */
export function useDiagnosticsNoticeSink(options: UseDiagnosticsNoticeSinkOptions): void {
  const { notice, active, agentId, dispatch, onHandled } = options;
  const lastSeqRef = useRef(0);
  useEffect(() => {
    if (!notice || !active || notice.agentId !== agentId) return;
    if (notice.seq === lastSeqRef.current) return;
    lastSeqRef.current = notice.seq;
    dispatch({ type: "ADD_NOTICE", title: "Diagnostics", text: notice.text });
    onHandled?.(notice.seq);
  }, [active, agentId, dispatch, notice, onHandled]);
}
