/**
 * Terminal layout mode for the TUI frame.
 *
 * - `document`: full document-flow (aider / Codex-insert style) —
 *   nothing is pinned. Completed streaming lines append into the terminal
 *   stream as their newlines arrive (only open tables wait), the dynamic
 *   frame is just the growing tail + composer, and the whole conversation —
 *   input box included — scrolls as one continuous document. No clipping
 *   hints.
 * - `inline`: the transcript grows into the terminal's native scrollback at
 *   MESSAGE granularity: sealed history (user / assistant / notice / error /
 *   completed tool_call; subagent cards stay dynamic) is emitted via the
 *   renderer's `emitStaticBurst`; the live tail renders inside the frame.
 *   Choose with `MINI_AGENT_TUI_LAYOUT=inline`.
 * - `alternate` (default): the whole UI runs in the alternate screen buffer
 *   (`ESC[?1049h`). Nothing leaks into scrollback (clean exit), and the app
 *   owns scrolling via mouse tracking + PageUp/PageDown. Roll back to the
 *   pre-static-split behavior with `MINI_AGENT_TUI_LAYOUT=alternate`.
 *
 * Selected once at startup via `MINI_AGENT_TUI_LAYOUT`.
 *
 * ## Why an automatic fallback exists
 *
 * The flow layouts (document / inline) are only *correct* when the terminal
 * keeps scrollback for rows that leave the screen and can report where the
 * cursor is. Two capabilities are load-bearing:
 *
 * 1. **Native scrollback.** Sealed transcript rows are written above the
 *    dynamic frame and pushed off screen by a deficit scroll. A terminal that
 *    does not retain them (`TERM=dumb`, the Linux text console, a captured /
 *    piped pseudo-terminal) silently drops the conversation history: the user
 *    sees a live composer over an empty screen.
 * 2. **A cursor position report.** `CSI 6 n` anchors the first frame at the
 *    shell prompt instead of the screen bottom. Terminals that never answer
 *    it still work (the frame bottom-anchors), so this one degrades instead
 *    of failing.
 *
 * Only (1) is fatal, so only (1) triggers the fallback. Multiplexers
 * (`tmux`, `screen`) are *not* treated as fatal: they do provide scrollback,
 * but they need the user's own `history-limit` / wheel configuration to make
 * it reachable, which is a documentation problem rather than a layout
 * problem. `MINI_AGENT_TUI_LAYOUT` always wins over the automatic choice, so
 * anyone who wants the flow layout on an unusual terminal can still ask for
 * it.
 */
export type TuiLayoutMode = "inline" | "alternate" | "document";

export const TUI_LAYOUT_ENV = "MINI_AGENT_TUI_LAYOUT";

/** The layout used when the env override is absent or invalid. */
export const DEFAULT_TUI_LAYOUT_MODE: TuiLayoutMode = "alternate";

/**
 * `TERM` values whose terminal cannot retain rows that scroll off screen, so
 * the flow layouts would lose sealed transcript history. `dumb` is the POSIX
 * baseline for "no cursor addressing"; `linux` is the Linux virtual console
 * (scrollback exists but is not addressable the way the renderer needs); the
 * `sun`/`cons*` family are legacy consoles with the same property.
 */
export const NO_SCROLLBACK_TERMS: ReadonlySet<string> = new Set([
  "dumb",
  "unknown",
  "linux",
  "sun",
  "sun-color",
  "cons25",
]);

/**
 * Why the resolved layout is not the requested one. Present only when the
 * automatic fallback fired, so the caller can tell the user instead of
 * silently changing the UI under them.
 */
export type TuiLayoutFallback = {
  /** Layout that was requested (env value, or the default). */
  requested: TuiLayoutMode;
  /** Layout actually selected. */
  selected: TuiLayoutMode;
  /** One-line, user-facing reason. */
  reason: string;
};

export type ResolvedTuiLayout = {
  mode: TuiLayoutMode;
  /** Set when an automatic fallback overrode the request. */
  fallback?: TuiLayoutFallback;
};

/**
 * Resolve the layout *and* the fallback reason.
 *
 * Kept separate from `resolveTuiLayoutMode` so existing callers keep the
 * single-value contract; the TUI entry uses this form to show a notice.
 */
export function resolveTuiLayout(
  env: Record<string, string | undefined> = process.env,
): ResolvedTuiLayout {
  const requested = resolveTuiLayoutMode(env);
  // An explicit env choice is never second-guessed: the user may know that
  // their wrapper adds scrollback, and silently ignoring an explicit setting
  // is worse than a suboptimal layout.
  if (parseLayoutValue(env[TUI_LAYOUT_ENV]) !== undefined) return { mode: requested };
  const term = (env.TERM ?? "").trim().toLowerCase();
  if (requested !== "alternate" && term !== "" && NO_SCROLLBACK_TERMS.has(term)) {
    return {
      mode: "alternate",
      fallback: {
        requested,
        selected: "alternate",
        reason: `TERM=${term} has no usable scrollback, so the document flow layout would drop finished messages off screen. Using the alternate screen buffer instead (scrolling stays inside the app). Set ${TUI_LAYOUT_ENV}=document to override.`,
      },
    };
  }
  return { mode: requested };
}

/**
 * Parse an env value into a layout, or `undefined` when it is absent or not a
 * recognized spelling. Single source of truth for both the resolver and the
 * "did the user choose explicitly?" guard below — keeping two whitelists is
 * how `fullscreen` ended up explicit to one and garbage to the other.
 */
function parseLayoutValue(raw: string | undefined): TuiLayoutMode | undefined {
  const value = raw?.trim().toLowerCase();
  if (value === "inline") return "inline";
  if (value === "alternate" || value === "alt") return "alternate";
  if (value === "document" || value === "doc" || value === "flow" || value === "insert") return "document";
  return undefined;
}

export function resolveTuiLayoutMode(
  env: Record<string, string | undefined> = process.env,
): TuiLayoutMode {
  return parseLayoutValue(env[TUI_LAYOUT_ENV]) ?? DEFAULT_TUI_LAYOUT_MODE;
}
