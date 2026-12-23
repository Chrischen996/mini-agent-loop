/**
 * Bounded teardown for the interactive TUI.
 *
 * Restoring the terminal is synchronous and happens before this helper runs.
 * The remaining work (MCP transports, codebase clients, sandbox containers)
 * can legitimately take a while, but a stuck child process must never leave
 * the user's shell waiting indefinitely after Ctrl+C. Every step runs in
 * parallel under one overall deadline; when it expires the caller force-exits.
 */

export type ExitCleanupStep = {
  name: string;
  run: () => Promise<unknown> | unknown;
};

export type ExitCleanupOptions = {
  timeoutMs: number;
  /** Injectable for tests; the TUI passes `process.exit`. */
  exit: (code: number) => void;
  /** Runs immediately before the forced exit (e.g. idempotent terminal restore). */
  beforeForceExit?: () => void;
  /** Called when the deadline expires, with the steps that had not settled. */
  onTimeout?: (pending: string[], timeoutMs: number) => void;
  /** Injectable timer primitives so tests never wait in real time. */
  setTimer?: (callback: () => void, timeoutMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export type ExitCleanupOutcome = "completed" | "timed-out";

/**
 * Await all cleanup steps, or force-exit after `timeoutMs`.
 *
 * Rejected steps count as finished: teardown is best-effort, and one failing
 * client must not keep the process alive. The returned promise never rejects.
 */
export async function runExitCleanup(
  steps: readonly ExitCleanupStep[],
  options: ExitCleanupOptions,
): Promise<ExitCleanupOutcome> {
  if (steps.length === 0) return "completed";

  const pending = new Map<number, string>(steps.map((step, index) => [index, step.name]));
  const cleanup = Promise.allSettled(
    steps.map((step, index) =>
      Promise.resolve()
        .then(() => step.run())
        .then(
          () => { pending.delete(index); },
          () => { pending.delete(index); },
        ),
    ),
  ).then(() => "completed" as const);

  // A non-positive deadline disables the cap (documented as 0): teardown is
  // still best-effort, but the caller has opted into waiting it out.
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    await cleanup;
    return "completed";
  }

  const setTimer = options.setTimer ?? ((callback, timeoutMs) => setTimeout(callback, timeoutMs));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let timer: unknown;
  const timedOut = new Promise<"timed-out">((resolve) => {
    timer = setTimer(() => resolve("timed-out"), options.timeoutMs);
  });

  const outcome = await Promise.race([cleanup, timedOut]);
  if (outcome === "completed") {
    clearTimer(timer);
    return "completed";
  }

  options.onTimeout?.([...pending.values()], options.timeoutMs);
  options.beforeForceExit?.();
  options.exit(1);
  return "timed-out";
}
