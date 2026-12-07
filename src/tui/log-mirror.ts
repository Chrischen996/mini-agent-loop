import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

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
  return (line: string) => {
    try {
      if (!ready) {
        mkdirSync(path.dirname(filePath), { recursive: true });
        ready = true;
      }
      appendFileSync(filePath, `${line}\n`, { mode: 0o600 });
    } catch {
      // Never let a read-only/full disk break the UI.
    }
  };
}
