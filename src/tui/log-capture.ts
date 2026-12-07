import { stripAnsi } from "./terminal-width.ts";
import { clipLogLine, createLogLineBuffer, DEFAULT_MAX_LOG_LINE_LENGTH } from "./log-line-buffer.ts";

// Process-level log capture for the TUI.
//
// The agent core still writes diagnostics with `console.error` / `console.warn`
// (LLM notices, Hermes parse errors, background-task failures). In a terminal
// UI those writes land straight on the shared pty, so a background agent's log
// line paints over whichever session owns the screen — the same visual
// interleaving the transcript isolation rules prevent.
//
// This module owns the single stderr interception point. Captured lines are
// buffered and delivered to subscribers, which the root container turns into
// an in-app notice for the session that currently owns the screen. Nothing is
// written to the terminal while the capture is installed.
//
// Invariants:
// - partial writes are buffered until a newline (a log line is never split
//   across two notices);
// - ANSI styling is stripped: a notice row renders plain text, so escape
//   sequences would otherwise be printed literally;
// - the disposer restores the exact original `write` and flushes the tail;
// - a subscriber that throws must not break the others or recurse into the
//   capture.

export type TuiLogCapture = {
  /** Subscribe to captured log lines (already trimmed and ANSI-free). */
  subscribe(listener: (line: string) => void): () => void;
  /** Deliver a line directly (used by tests and non-stderr diagnostics). */
  emit(line: string): void;
  /**
   * Replace `process.stderr.write` so diagnostics stop reaching the terminal.
   * Returns a disposer that restores the original writer and flushes any
   * partial line.
   */
  installStderrCapture(): () => void;
};

export type TuiLogCaptureOptions = {
  /** Optional mirror (file, ring buffer) so swallowed lines stay debuggable. */
  mirror?: (line: string) => void;
  /** Hard cap per delivered line; long payloads are truncated. */
  maxLineLength?: number;
};

export function createTuiLogCapture(options: TuiLogCaptureOptions = {}): TuiLogCapture {
  const maxLineLength = options.maxLineLength ?? DEFAULT_MAX_LOG_LINE_LENGTH;
  const listeners = new Set<(line: string) => void>();
  const buffer = createLogLineBuffer(maxLineLength);
  let delivering = false;

  const deliver = (raw: string): void => {
    const line = clipLogLine(stripAnsi(raw).replace(/\r/g, "").replace(/[\r\n]+$/, ""), maxLineLength);
    if (!line.trim()) return;
    try {
      options.mirror?.(line);
    } catch {
      // A broken mirror must not drop the in-app notice.
    }
    // Re-entrancy guard: a listener that logs would otherwise recurse forever.
    if (delivering) return;
    delivering = true;
    try {
      for (const listener of [...listeners]) {
        try {
          listener(line);
        } catch {
          // One broken subscriber must not block the others.
        }
      }
    } finally {
      delivering = false;
    }
  };

  const push = (chunk: string): void => {
    for (const line of buffer.push(chunk)) deliver(line);
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(line) {
      deliver(line);
    },
    installStderrCapture() {
      const stream = process.stderr;
      // Keep the raw reference: assigning a bound copy back would leave
      // `process.stderr.write` a different function object after restore.
      const original = stream.write;
      const patched = ((chunk: unknown, encoding?: unknown, callback?: unknown): boolean => {
        const text = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        push(text);
        const done = typeof encoding === "function" ? encoding : callback;
        if (typeof done === "function") (done as () => void)();
        return true;
      }) as typeof stream.write;
      stream.write = patched;
      let restored = false;
      return () => {
        if (restored) return;
        restored = true;
        stream.write = original;
        const tail = buffer.flush();
        if (tail !== undefined) deliver(tail);
      };
    },
  };
}

