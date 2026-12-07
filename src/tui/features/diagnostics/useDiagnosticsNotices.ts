import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TuiLogCapture } from "../../log-capture.ts";
import {
  appendBufferedLine,
  groupBufferedLines,
  type BufferedLogLine,
} from "./notice-batch.ts";

/** Merge log bursts arriving within this window into one notice. */
const FLUSH_DELAY_MS = 200;

export type DiagnosticsNotice = {
  /** Monotonic id so the session can ignore a re-delivered object. */
  seq: number;
  /** Session the notice belongs to (the one that owned the screen). */
  agentId: string;
  text: string;
};

export type DiagnosticsNotices = {
  /** Oldest unhandled notice, or `undefined` when nothing is pending. */
  notice: DiagnosticsNotice | undefined;
  /** Mark a notice as rendered so the next one can surface. */
  handled: (seq: number) => void;
};

export type UseDiagnosticsNoticesOptions = {
  /** Process log capture installed by the TUI entry (absent in tests). */
  capture?: TuiLogCapture;
  /** Session that currently owns the screen. */
  agentId: string;
  /** Dashboard owns the screen: hold lines instead of printing. */
  paused: boolean;
};

/**
 * Batched diagnostics notices for the active session.
 *
 * Notices are queued rather than overwritten: a burst that flushes while the
 * previous notice is still unrendered must not be lost. The hook only
 * subscribes; the entry point owns installing the stderr interception so tests
 * can inject lines through `capture.emit()` without swallowing their own
 * console output.
 */
export function useDiagnosticsNotices(options: UseDiagnosticsNoticesOptions): DiagnosticsNotices {
  const { capture, agentId, paused } = options;
  const [notice, setNotice] = useState<DiagnosticsNotice | undefined>(undefined);
  const queueRef = useRef<DiagnosticsNotice[]>([]);
  const bufferRef = useRef<BufferedLogLine[]>([]);
  const droppedRef = useRef<Map<string, number>>(new Map());
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const seqRef = useRef(0);
  // Effects flush asynchronously; read the live values from refs so a flush
  // scheduled before a switch still respects the current pause state.
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const agentIdRef = useRef(agentId);
  agentIdRef.current = agentId;

  const publish = useCallback(() => {
    setNotice(queueRef.current[0]);
  }, []);

  const handled = useCallback((seq: number) => {
    const queue = queueRef.current;
    const index = queue.findIndex((entry) => entry.seq === seq);
    // Drop the handled notice and anything older (out-of-order acks from a
    // stale effect must not resurrect an already-consumed notice).
    queue.splice(0, index >= 0 ? index + 1 : 0);
    publish();
  }, [publish]);

  const flush = useCallback(() => {
    timerRef.current = undefined;
    if (pausedRef.current) return;
    const entries = bufferRef.current;
    if (entries.length === 0) return;
    bufferRef.current = [];
    const dropped = droppedRef.current;
    droppedRef.current = new Map();
    for (const draft of groupBufferedLines(entries, dropped)) {
      seqRef.current += 1;
      queueRef.current.push({ seq: seqRef.current, ...draft });
    }
    publish();
  }, [publish]);

  const enqueue = useCallback((line: string) => {
    const removed = appendBufferedLine(bufferRef.current, { agentId: agentIdRef.current, line });
    for (const entry of removed) {
      droppedRef.current.set(entry.agentId, (droppedRef.current.get(entry.agentId) ?? 0) + 1);
    }
    if (pausedRef.current || timerRef.current !== undefined) return;
    timerRef.current = setTimeout(flush, FLUSH_DELAY_MS);
  }, [flush]);

  useEffect(() => {
    if (!capture) return;
    const unsubscribe = capture.subscribe(enqueue);
    return () => {
      unsubscribe();
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    };
  }, [capture, enqueue]);

  // Leaving the dashboard flushes whatever accumulated while it was open.
  useEffect(() => {
    if (paused) return;
    flush();
  }, [paused, flush]);

  // Stable identity: the root passes this into effect deps, and a fresh object
  // every render would re-run the staleness check on every frame.
  return useMemo(() => ({ notice, handled }), [notice, handled]);
}
