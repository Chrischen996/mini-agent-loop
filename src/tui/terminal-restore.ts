/**
 * Terminal state restoration for the alternate-screen layout.
 *
 * The alternate screen buffer (`ESC[?1049h`) is a terminal mode, not a piece of
 * application state: if the process dies without writing `ESC[?1049l`, the
 * user's shell is left inside a screen that never received the conversation,
 * with mouse tracking still captured. `try/finally` covers the normal exit
 * path, but Node does not run `finally` when a signal terminates the process
 * or when an uncaught exception aborts it — so the restore sequence also has
 * to run from process-level guards.
 *
 * Two properties matter here:
 *
 * - **Synchronous writes.** Signal handlers and `exit` listeners run after the
 *   event loop stops draining microtasks; awaiting a promise there is not
 *   guaranteed to complete. Every write below is a direct, synchronous
 *   `target.write`.
 * - **Idempotent.** The normal path (`finally`) and the guard path can both
 *   fire for the same exit (e.g. Ctrl+C restores, then `exit` runs). The
 *   terminal ignores a repeated restore, but tests and logs should not see
 *   duplicate sequences, so the module remembers whether it already restored.
 */

import {
  DISABLE_BRACKETED_PASTE,
  DISABLE_MOUSE_TRACKING,
  ENABLE_BRACKETED_PASTE,
  ENABLE_MOUSE_TRACKING,
} from "./mouse-tracking.ts";

/** Enter the alternate screen buffer. */
export const ALTERNATE_SCREEN = "\x1b[?1049h";
/** Return to the shell's main screen buffer. */
export const MAIN_SCREEN = "\x1b[?1049l";
/** Re-show the cursor in case Ink hid it before an abnormal exit. */
export const SHOW_CURSOR = "\x1b[?25h";

export type TerminalRestoreTarget = { write(value: string): unknown };

let restored = false;
let pasteRestored = false;

/** Test hook: forget that a restore already ran. */
export function resetTerminalRestoreForTests(): void {
  restored = false;
  pasteRestored = false;
}

/** Enter the alternate screen and enable wheel/button reporting + bracketed paste. */
export function enterAlternateScreen(target: TerminalRestoreTarget): void {
  // A fresh entry starts a new restore cycle: without this, a process that
  // leaves and re-enters the alternate buffer (relaunch in place) would skip
  // the second teardown because the module still remembered the first.
  restored = false;
  pasteRestored = false;
  target.write(`${ALTERNATE_SCREEN}${ENABLE_MOUSE_TRACKING}${ENABLE_BRACKETED_PASTE}`);
}

/**
 * Enable bracketed paste for a flow layout.
 *
 * Flow layouts stay in the main screen buffer, so they never call
 * `enterAlternateScreen`; they still need the terminal to delimit pastes so
 * multi-line content reaches the prompt as one draft instead of one Enter per
 * line.
 */
export function enableBracketedPaste(target: TerminalRestoreTarget): void {
  pasteRestored = false;
  target.write(ENABLE_BRACKETED_PASTE);
}

/**
 * Write the restore sequence unconditionally.
 *
 * Used by the process supervisor, which observes a *different* process's
 * lifetime: its "already restored" state must be per child, not per process,
 * so it cannot share the idempotence flag below.
 */
export function writeTerminalRestore(target: TerminalRestoreTarget): void {
  try {
    target.write(
      `${DISABLE_MOUSE_TRACKING}${DISABLE_BRACKETED_PASTE}${SHOW_CURSOR}${MAIN_SCREEN}`,
    );
  } catch {
    // Best effort: a closed/broken stdout must not turn teardown into a crash.
  }
}

/**
 * Leave the alternate screen and restore every terminal mode this app touched.
 *
 * Flow layouts never entered the alternate buffer, but they can still have
 * enabled bracketed paste; `bracketedPaste` restores that mode on its own.
 * No-op on repeat calls for the same process.
 */
export function restoreTerminal(
  target: TerminalRestoreTarget,
  options: { alternate: boolean; bracketedPaste?: boolean },
): void {
  const restoreAlternate = options.alternate && !restored;
  const restorePaste = options.bracketedPaste === true && !pasteRestored;
  if (!restoreAlternate && !restorePaste) return;

  if (restoreAlternate) {
    // The full sequence already disables bracketed paste.
    restored = true;
    pasteRestored = true;
    writeTerminalRestore(target);
    return;
  }

  pasteRestored = true;
  try {
    target.write(DISABLE_BRACKETED_PASTE);
  } catch {
    // Best effort, same contract as writeTerminalRestore.
  }
}

export type TerminalRestoreGuardDeps = {
  target: TerminalRestoreTarget;
  /** Injectable for tests; defaults to `process.kill`. */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Injectable for tests; defaults to `process.exit`. */
  exit?: (code: number) => void;
  /** Injectable for tests; defaults to `process.stderr`. */
  stderr?: TerminalRestoreTarget;
};

/**
 * Restore the terminal, then re-deliver the signal so Node keeps its default
 * termination semantics. `process.once` removes the handler before invoking
 * it, so the re-delivered signal cannot recurse into this guard.
 */
export function handleRestoreSignal(
  signal: NodeJS.Signals,
  deps: TerminalRestoreGuardDeps,
): void {
  restoreTerminal(deps.target, { alternate: true });
  const kill = deps.kill ?? process.kill;
  try {
    kill(process.pid, signal);
  } catch {
    // Some platforms (notably Windows) reject certain signals; fall back to a
    // plain non-zero exit so the process still terminates.
    (deps.exit ?? process.exit)(1);
  }
}

/**
 * Restore the terminal and exit non-zero for an unrecoverable error.
 *
 * Registering `uncaughtException` changes Node's default behaviour (the
 * process would otherwise keep running), so this handler must terminate.
 */
export function handleFatalError(error: unknown, deps: TerminalRestoreGuardDeps): void {
  restoreTerminal(deps.target, { alternate: true });
  const stderr = deps.stderr ?? process.stderr;
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  try {
    stderr.write(`${message}\n`);
  } catch {
    // stderr may be gone during teardown; the exit code still reports failure.
  }
  (deps.exit ?? process.exit)(1);
}

/**
 * Install process-level restore guards for the alternate layout.
 *
 * Returns a disposer that must run on the normal path, before the explicit
 * `restoreTerminal` call: leaving these listeners installed would keep the
 * process's signal handling hijacked after the UI has exited. The flow
 * layouts install nothing — they never entered the alternate buffer.
 */
export function installTerminalRestoreGuards(
  target: TerminalRestoreTarget,
  options: { alternate: boolean },
): () => void {
  if (!options.alternate) return () => undefined;

  const deps: TerminalRestoreGuardDeps = { target };
  const signals: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];
  const signalHandlers = new Map<NodeJS.Signals, () => void>();
  for (const signal of signals) {
    const handler = (): void => handleRestoreSignal(signal, deps);
    signalHandlers.set(signal, handler);
    process.once(signal, handler);
  }

  const exitHandler = (): void => restoreTerminal(target, { alternate: true });
  const uncaughtHandler = (error: unknown): void => handleFatalError(error, deps);
  const rejectionHandler = (reason: unknown): void => handleFatalError(reason, deps);
  process.once("exit", exitHandler);
  process.once("uncaughtException", uncaughtHandler);
  process.once("unhandledRejection", rejectionHandler);

  return () => {
    for (const [signal, handler] of signalHandlers) process.off(signal, handler);
    process.off("exit", exitHandler);
    process.off("uncaughtException", uncaughtHandler);
    process.off("unhandledRejection", rejectionHandler);
  };
}
