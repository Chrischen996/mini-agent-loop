import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Cap for one diagnostics mirror file. A long-running TUI can capture
 * thousands of provider/background-task log lines; without a bound the file
 * (and the synchronous append cost) would grow for the whole session.
 * Rotation keeps one previous file for post-mortem context.
 */
export const LOG_MIRROR_MAX_BYTES = 1_000_000;

/**
 * Append-only mirror for captured diagnostics.
 *
 * Swallowing stderr keeps the screen clean, but it must not make a crash
 * undebuggable: every captured line is also appended here, so a fatal
 * React/render error that unmounts the UI before its notice renders still has
 * a durable record. Failures are ignored — the mirror is a diagnostic aid, not
 * a correctness dependency.
 */
export function createAppendFileMirror(filePath: string): (line: string) => void {
  let ready = false;
  let writtenBytes = 0;
  return (line: string) => {
    try {
      if (!ready) {
        mkdirSync(path.dirname(filePath), { recursive: true });
        try {
          writtenBytes = statSync(filePath).size;
        } catch {
          writtenBytes = 0;
        }
        ready = true;
      }
      const payload = `${line}\n`;
      const bytes = Buffer.byteLength(payload, "utf8");
      if (writtenBytes > 0 && writtenBytes + bytes > LOG_MIRROR_MAX_BYTES) {
        // Keep exactly one rotated file; a failed rotation must not block the
        // current line, so it falls through to a normal append.
        try {
          renameSync(filePath, `${filePath}.1`);
          writtenBytes = 0;
        } catch {
          // Keep appending to the existing file if the rename is unavailable.
        }
      }
      appendFileSync(filePath, payload, { mode: 0o600 });
      writtenBytes += bytes;
    } catch {
      // Never let a read-only/full disk break the UI.
    }
  };
}
