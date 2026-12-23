// Line assembly for the TUI log capture.
//
// A stream writer hands us arbitrary chunks: one `console.error` may arrive as
// several writes, and a prompt/spinner may never emit a newline at all. This
// keeps the line-splitting rules in one place so the capture module only deals
// with streams and subscribers.

/** Hard cap per delivered line; long payloads are truncated with a marker. */
export const DEFAULT_MAX_LOG_LINE_LENGTH = 2000;

/** Cap the pending (no newline yet) buffer at a multiple of the line cap. */
const PENDING_BUDGET_FACTOR = 4;

export type LogLineBuffer = {
  /** Feed a chunk; returns every complete line it produced. */
  push(chunk: string): string[];
  /** Take whatever is left when the stream is torn down. */
  flush(): string | undefined;
};

/**
 * Clip a single line to the delivery cap.
 *
 * Lives here rather than in the buffer so there is exactly ONE clipping site:
 * clipping inside the buffer would also apply to lines that already carry a
 * truncation marker, mangling them on a second pass.
 */
export function clipLogLine(line: string, maxLength: number): string {
  return line.length > maxLength
    ? `${line.slice(0, maxLength)}… (${line.length - maxLength} chars truncated)`
    : line;
}

/**
 * Split a byte stream into lines.
 *
 * A writer that never emits a newline must not grow the buffer without bound,
 * so an over-budget pending chunk is emitted as-is rather than held forever.
 */
export function createLogLineBuffer(maxLineLength: number = DEFAULT_MAX_LOG_LINE_LENGTH): LogLineBuffer {
  let pending = "";
  return {
    push(chunk) {
      pending += chunk;
      const lines: string[] = [];
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        lines.push(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
      if (pending.length > maxLineLength * PENDING_BUDGET_FACTOR) {
        lines.push(pending);
        pending = "";
      }
      return lines;
    },
    flush() {
      if (!pending) return undefined;
      const line = pending;
      pending = "";
      return line;
    },
  };
}
