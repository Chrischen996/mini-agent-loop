/**
 * Early stdin capture for the TUI — owns raw mode from the first moment it can.
 *
 * The jank on a fresh launch ("I type right after start and it stutters / my
 * characters materialise all at once") comes from the startup window while the
 * module graph is still loading. Until something flips stdin to raw mode the
 * shell's line discipline is in charge: typed characters are echoed at the
 * shell prompt and sit in the tty input queue. When the app finally grabs the
 * stream the kernel flushes that whole run to the first reader, so the early
 * keystrokes land as one burst through the key parser.
 *
 * This module is imported FIRST from `ink-main.tsx`, so at module-evaluation
 * time it (a) flips an interactive flow-layout stdin to raw mode to end the
 * shell-echo window as early as any module body can, (b) buffers every byte
 * that arrives while the rest of startup proceeds, and (c) runs the DSR cursor
 * query on the same stream so its report is stripped out of the buffer and the
 * cursor row is captured for first-frame anchoring. The buffered text is seeded
 * into the prompt (see `early-input.ts`) instead of being replayed as a burst.
 *
 * It is the *single* early stdin owner: when this capture is active the
 * standalone cursor probe is skipped (see `earlyInputOwner` in
 * `cursor-probe.ts`), so the DSR query is written exactly once and early
 * keystrokes are buffered exactly once.
 *
 * This also fixes the macOS Terminal.app case: that terminal never answers the
 * DSR query, so `resolveCursorProbeTimeoutFromEnv()` resolves to `0` for it and
 * the capture settles immediately (bottom anchoring) — yet it still grabbed
 * raw mode early and buffered the early keystrokes, so they are seeded rather
 * than dumped. No 300ms stall, no flash-in.
 *
 * Zero footprint when it cannot help: non-TTY, the test runner, an alternate
 * screen (the app owns the whole buffer), or `MINI_AGENT_EARLY_INPUT=0` leave
 * stdin untouched and `takeEarlyInputCapture()` returns undefined so the
 * caller falls back to the standalone probe.
 */
import {
  earlyInputOwner,
  resolveCursorProbeTimeoutFromEnv,
  takeCursorReport,
  type ProbeStdin,
  type ProbeStdout,
} from "./cursor-probe.ts";
import { TerminalInputFilter } from "./mouse-events.ts";
import { resolveTuiLayout } from "./layout-mode.ts";

/** Env switch that force-disables the early capture. */
export const EARLY_INPUT_DISABLED_ENV = "MINI_AGENT_EARLY_INPUT";

/** Stop buffering text past this many characters (a held key down otherwise
 *  grows the buffer without bound); the listener stays attached for the DSR. */
const MAX_BUFFERED_CHARS = 20_000;

export interface EarlyInputSettle {
  /** The buffered early keystrokes (DSR + mouse stripped, original order). */
  text: string;
  /** The DSR cursor row, when the terminal answered `CSI 6 n`. */
  row?: number;
}

/**
 * An early-stdin capture. Engages raw mode immediately, buffers boot-time
 * keystrokes, and settles the DSR cursor query on the same stream.
 */
export class EarlyInputCapture {
  private readonly source: ProbeStdin;
  private readonly wasRaw: boolean;
  private readonly wasFlowing: boolean;
  private readonly classifier = new TerminalInputFilter();
  private readonly textParts: string[] = [];
  private readonly detach: (() => void)[] = [];
  private bufferedChars = 0;
  private settleTimer: NodeJS.Timeout | undefined;
  private settleResolver: (() => void) | undefined;
  private settlePromise: Promise<EarlyInputSettle> | undefined;
  private cursorRow: number | undefined;

  constructor(source: ProbeStdin, stdout: ProbeStdout, private readonly timeoutMs: number) {
    this.source = source;
    // Capture the stream's state *before* engaging raw mode, so abort() can
    // restore it exactly. Must run in the constructor (after `source` is set)
    // because field initializers execute before the constructor body.
    this.wasRaw = this.source.isRaw === true;
    this.wasFlowing = this.source.isPaused() !== true;

    // One pending DSR prefix that survives across reads; the same grammar the
    // standalone probe uses, so a split report never leaks into the buffer.
    let pendingDsr = "";
    const onData = (chunk: Buffer | string): void => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const parsed = takeCursorReport(pendingDsr + text);
      pendingDsr = parsed.pending;
      if (parsed.row !== undefined && this.cursorRow === undefined) {
        this.cursorRow = parsed.row;
        // The DSR report just arrived: settle now, without waiting out the whole
        // configured wait.
        this.finishSettle();
      }
      if (parsed.leftover) this.classify(parsed.leftover);
    };
    source.on("data", onData);
    this.detach.push(() => source.off("data", onData));

    // Engage raw mode now to suppress the shell echo, remembering the exact
    // prior state to restore if the capture is torn down without handing off.
    try {
      source.setRawMode?.(true);
    } catch {
      // A stream that cannot enter raw mode still delivers bytes; echo just
      // cannot be suppressed — the standalone probe path behaves the same.
    }
    source.resume();

    // Ask the terminal for the cursor row, but only when the DSR wait is not
    // disabled (e.g. the auto-skip for terminals that never answer).
    if (this.timeoutMs > 0) {
      try {
        stdout.write("\x1b[6n");
      } catch {
        // No cursor row is simply left undefined; bottom anchoring applies.
      }
    }
  }

  /** Buffer a text run; drop mouse runs (Ink re-derives them after hand-off). */
  private readonly classify = (text: string): void => {
    if (this.bufferedChars >= MAX_BUFFERED_CHARS) return;
    for (const part of this.classifier.scan(text)) {
      if (part.kind !== "text") continue;
      // Mouse reports are intentionally not buffered: Ink's live wheel
      // handling re-derives them from the real stream after hand-off.
      const room = MAX_BUFFERED_CHARS - this.bufferedChars;
      if (room <= 0) return;
      const kept = part.raw.length <= room ? part.raw : part.raw.slice(0, room);
      if (kept) this.textParts.push(kept);
      this.bufferedChars += kept.length;
    }
  };

  private read(): EarlyInputSettle {
    return { text: this.textParts.join(""), row: this.cursorRow };
  }

  /** Resolve a pending settle promise (row arrived, or the wait elapsed). */
  private finishSettle(): void {
    if (this.settleTimer !== undefined) {
      clearTimeout(this.settleTimer);
      this.settleTimer = undefined;
    }
    const resolver = this.settleResolver;
    this.settleResolver = undefined;
    if (resolver) resolver();
  }

  /**
   * Wait for the DSR report to settle and return the buffered text + row.
   * Resolves as soon as the terminal answers, or after the configured wait when
   * it never does; immediate when the DSR wait is disabled. Memoized.
   */
  settle(): Promise<EarlyInputSettle> {
    if (this.settlePromise) return this.settlePromise;
    this.settlePromise = new Promise<EarlyInputSettle>((resolve) => {
      if (this.timeoutMs <= 0 || this.cursorRow !== undefined) {
        resolve(this.read());
        return;
      }
      this.settleResolver = () => resolve(this.read());
      this.settleTimer = setTimeout(() => this.finishSettle(), this.timeoutMs);
    });
    return this.settlePromise;
  }

  /**
   * Hand the live stream to the caller: detach the capture's listener so later
   * keystrokes are read by Ink exactly once, and keep raw mode engaged.
   *
   * Returns the FINAL buffered read — a fresh `read()` taken after the
   * listeners are detached, not the memoized `settle()` snapshot. The window
   * between `settle()` resolving (the DSR reply arrived, or the wait was
   * disabled) and the caller reaching `handoff()` spans the rest of startup
   * (sandbox spawn, MCP handshake, system prompt): keystrokes typed in that
   * window keep flowing into `textParts` after the snapshot was taken, so
   * replaying the snapshot alone would silently drop them.
   */
  handoff(): EarlyInputSettle {
    this.finishSettle();
    for (const fn of this.detach.splice(0)) fn();
    return this.read();
  }

  /** Restore the source stream's prior raw/flowing state (abort path). */
  abort(): void {
    this.finishSettle();
    for (const fn of this.detach.splice(0)) fn();
    try {
      this.source.setRawMode?.(this.wasRaw);
    } catch {
      // Unsupported raw-mode streams simply stay as they are.
    }
    if (this.wasFlowing) this.source.resume();
    else this.source.pause();
  }
}

/**
 * Start the capture for a real interactive launch. Returns undefined when it
 * must stay out of the way so the caller falls back to the standalone probe.
 */
export function startEarlyInputCapture(): EarlyInputCapture | undefined {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined;
  // The test runner must never see raw-mode stdin or an ESC[6n in its output.
  if (process.env.NODE_TEST_CONTEXT) return undefined;
  if ((process.env[EARLY_INPUT_DISABLED_ENV] ?? "") === "0") return undefined;
  // The alternate layout owns the whole alternate screen buffer, so there is no
  // shared shell prompt to echo; no early capture is needed. Resolve through
  // `resolveTuiLayout` so an automatic fallback (a terminal without usable
  // scrollback) counts as alternate here too — otherwise the capture would
  // grab raw mode and issue a DSR query the alternate layout never uses.
  if (resolveTuiLayout().mode === "alternate") return undefined;

  const timeoutMs = resolveCursorProbeTimeoutFromEnv();
  const capture = new EarlyInputCapture(process.stdin as ProbeStdin, process.stdout as ProbeStdout, timeoutMs);
  // Claim sole ownership of the early stream so the standalone probe (imported
  // after this module from ink-main) skips its own auto-start and the DSR query
  // is written exactly once.
  earlyInputOwner.active = true;
  return capture;
}

// Engage the capture once at module evaluation. This module is the first import
// of ink-main.tsx, so the raw-mode grab (echo off) and the DSR round trip
// overlap the rest of the module-graph load instead of adding to the
// first-frame path — the same overlap the standalone cursor probe provided.
const capture: EarlyInputCapture | undefined = startEarlyInputCapture();

/** Take the module-eval capture, if any. Memoized so the DSR query is once. */
export function takeEarlyInputCapture(): EarlyInputCapture | undefined {
  return capture;
}
