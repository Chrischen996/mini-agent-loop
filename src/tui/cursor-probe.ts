import type { WriteStream } from "node:tty";

/** Minimal stream surface used by the startup cursor probe. */
export type ProbeStdin = NodeJS.ReadStream & {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
};

export type ProbeStdout = Pick<WriteStream, "isTTY" | "write">;

export type CursorProbeOptions = {
  stdin: ProbeStdin;
  stdout: ProbeStdout;
  layoutMode: "inline" | "alternate" | "document";
  timeoutMs?: number;
};

export type CursorProbeResult = {
  row?: number;
  /** Keystrokes that arrived with, or just before, the cursor report. */
  leftover: string;
};

/** Env override for the DSR wait: `MINI_AGENT_CURSOR_PROBE_MS`. */
export const CURSOR_PROBE_TIMEOUT_ENV = "MINI_AGENT_CURSOR_PROBE_MS";

/** Default DSR wait: generous enough for a slow SSH round trip. */
export const DEFAULT_CURSOR_PROBE_TIMEOUT_MS = 300;

/**
 * Ownership flag for the early stdin owner. The early capture
 * (`early-stdin.ts`) sets `active` when it claims raw mode and the DSR query
 * for the startup window; the standalone probe's module-eval auto-start
 * (`early-cursor-probe.ts`) and the TUI entry then defer to it so the DSR
 * query is written exactly once and early keystrokes are buffered exactly
 * once.
 */
export const earlyInputOwner: { active: boolean } = { active: false };

/**
 * `TERM_PROGRAM` values of terminals that do not implement the DSR cursor
 * position report (`CSI 6 n`). The probe would sit out its full timeout on
 * them, delaying the first frame while every keystroke typed in between is
 * buffered and replayed later — macOS users start right after launch, so the
 * stall is very visible. Skipping the probe is lossless for these terminals:
 * the frame simply anchors at the screen bottom, which is the documented
 * fallback for any terminal that never answers.
 *
 * Known non-supporters:
 * - `Apple_Terminal` — macOS Terminal.app; it ignores `CSI 6 n` entirely.
 *
 * Supported (never skipped): iTerm2, xterm, VS Code, WezTerm, kitty,
 * Ghostty, Windows Terminal, and any terminal where the user can force the
 * wait back on with an explicit `MINI_AGENT_CURSOR_PROBE_MS`.
 */
export const NO_DSR_TERM_PROGRAMS = new Set(["Apple_Terminal"]);

/**
 * True when the terminal identified by `env` will never answer a DSR cursor
 * query and the probe should be skipped. An explicit, non-empty
 * `MINI_AGENT_CURSOR_PROBE_MS` always wins and can re-enable the wait.
 */
export function terminalSkipsCursorProbe(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const termProgram = (env.TERM_PROGRAM ?? "").trim();
  return termProgram !== "" && NO_DSR_TERM_PROGRAMS.has(termProgram);
}

/**
 * Resolve the probe timeout. A terminal that does not answer `CSI 6 n` burns
 * the whole timeout on the startup path, so a slow-but-present link can be
 * traded for a faster first frame with `MINI_AGENT_CURSOR_PROBE_MS`; `0`
 * skips the probe entirely (pure bottom anchoring, for terminals that garble
 * the query). Keep the default generous: a report that arrives *after* the
 * probe gave up is no longer absorbed and would surface as stray input.
 *
 * An explicit value always wins — including forcing the wait back on a
 * terminal that `terminalSkipsCursorProbe()` would auto-skip.
 */
export function resolveCursorProbeTimeoutFromEnv(
  env: Record<string, string | undefined> = process.env,
  fallbackMs: number = DEFAULT_CURSOR_PROBE_TIMEOUT_MS,
): number {
  const raw = (env[CURSOR_PROBE_TIMEOUT_ENV] ?? "").trim();
  if (raw !== "") {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed < 0) return fallbackMs;
    return Math.min(parsed, 5000);
  }
  if (terminalSkipsCursorProbe(env)) return 0;
  return fallbackMs;
}

/**
 * A split DSR report can leave a trailing ESC or `ESC[` prefix at the end of
 * a chunk. Keep that prefix buffered until the next read proves whether it is
 * a cursor report; release it as ordinary input on timeout.
 *
 * Module-level (not a closure inside `queryCursorRow`) so the startup input
 * capture in `early-input.ts` can strip the same DSR byte from its buffered
 * keystrokes without duplicating the report grammar.
 */
export function holdPartialReportPrefix(data: string): { buffer: string; leftover: string } {
  // Only a suffix that could still grow into `ESC [ row ; col R` is held
  // across reads. Everything else is ordinary keystroke data.
  const suffix = /\x1b(?:\[(?:\d{0,4}(?:;\d{0,4})?)?)?$/.exec(data);
  if (!suffix) return { buffer: "", leftover: data };
  return {
    buffer: suffix[0],
    leftover: data.slice(0, data.length - suffix[0].length),
  };
}

/** Remove the first complete DSR report, keeping all other input bytes. */
export function takeCursorReport(data: string): {
  row?: number;
  leftover: string;
  pending: string;
} {
  const match = /\x1b\[(\d{1,4});(\d{1,4})R/.exec(data);
  if (!match || match.index === undefined) {
    const held = holdPartialReportPrefix(data);
    return { leftover: held.leftover, pending: held.buffer };
  }
  const row = Number(match[1]) || undefined;
  return {
    row,
    leftover: data.slice(0, match.index) + data.slice(match.index + match[0].length),
    pending: "",
  };
}

/**
 * Locate the initial cursor row with DSR `CSI 6 n` before Ink renders its
 * first frame. Flow layouts use this row to anchor the frame instead of
 * stranding empty space between the shell prompt and the screen bottom.
 *
 * The probe temporarily owns stdin, so it restores the stream's previous
 * flowing/raw state on every exit path. Any bytes that are not part of the
 * cursor report are returned to the caller: they may be keystrokes the user
 * typed while the UI was still booting and must never be silently dropped.
 */
export async function queryCursorRow(options: CursorProbeOptions): Promise<CursorProbeResult> {
  const { stdin, stdout, layoutMode, timeoutMs = DEFAULT_CURSOR_PROBE_TIMEOUT_MS } = options;
  const empty: CursorProbeResult = { leftover: "" };
  if (!stdin.isTTY || !stdout.isTTY || layoutMode === "alternate") return empty;
  // `MINI_AGENT_CURSOR_PROBE_MS=0`: never take stdin over or write to the
  // terminal; the frame simply anchors at the screen bottom.
  if (timeoutMs <= 0) return empty;

  // A paused source would keep TerminalStdinAdapter's `data` listener from
  // receiving any bytes after render. Remember the exact state we borrowed.
  const wasFlowing = stdin.isPaused() !== true;
  const wasRaw = stdin.isRaw === true;
  let pendingReport = "";
  let leftover = "";
  let settled = false;

  return await new Promise<CursorProbeResult>((resolve) => {
    const finish = (result: CursorProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdin.off("data", onData);
      try {
        stdin.setRawMode?.(wasRaw);
      } catch {
        // Unsupported raw-mode streams simply stay as they are.
      }
      if (wasFlowing) stdin.resume();
      else stdin.pause();
      resolve(result);
    };

    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const parsed = takeCursorReport(pendingReport + text);
      pendingReport = parsed.pending;
      // Noise before the report is keystroke data. Return it immediately;
      // only a bounded partial DSR prefix remains pending.
      if (parsed.leftover) leftover += parsed.leftover;
      if (parsed.row !== undefined) {
        finish({ row: parsed.row, leftover });
      }
    };

    const timer = setTimeout(() => {
      finish({ leftover: leftover + pendingReport });
    }, timeoutMs);

    try {
      stdin.setRawMode?.(true);
      stdin.on("data", onData);
      stdin.resume();
      stdout.write("\x1b[6n");
    } catch {
      // A stream that cannot enter raw mode may still answer in cooked mode.
      try {
        stdin.on("data", onData);
        stdin.resume();
        stdout.write("\x1b[6n");
      } catch {
        finish({ leftover: leftover + pendingReport });
      }
    }
  });
}
