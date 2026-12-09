// Mid-turn steering: the "Send Immediately" half of follow-up messages.
//
// The TUI keeps two independent outbound buffers while a turn is running:
//
//   - `promptQueueRef` (Queue)      — messages that wait for the turn to end and
//                                      then start a brand-new turn.
//   - `SteeringQueue`  (Immediate)  — messages injected into the CURRENT turn at
//                                      the next safe checkpoint, without aborting
//                                      any in-flight tool call.
//
// The injection point is not invented here: `runAgentTurn` already polls
// `getPendingUserMessages()` before every model request (src/loop.ts) and turns
// whatever it returns into `user` messages plus a `user_input` checkpoint, which
// is what keeps the transcript persisted. Detached sub-agents use the same hook
// through the task registry. This module only owns the front-end buffer and the
// `/now` text fallback.
//
// Why a text fallback exists: Ctrl+Enter is only distinguishable from Enter when
// the terminal reports modified keys (Kitty keyboard protocol, `CSI 13;5u`).
// Plain Terminal.app sends `\r` for both, so `/now <message>` gives every
// terminal the same capability without touching the input layer.

/**
 * `/now` followed by end-of-input or whitespace, capturing the payload.
 *
 * Shaped like `parseBackgroundTaskCommand` in slash-commands.ts: one literal
 * regex is the single source of truth for the prefix. Case-insensitive to
 * match every other slash command, and any whitespace separator (a
 * Tab-completed command leaves a tab, a pasted one a newline). The lookahead
 * is what keeps `/nowish` from being read as a steering command.
 */
const STEER_COMMAND_RE = /^\/now(?=$|\s)([\s\S]*)$/i;

/**
 * Split `/now <message>` into its payload.
 *
 * Returns `undefined` when the text is not a steering command. The payload may
 * be empty (`/now` on its own), which callers surface as a notice instead of
 * sending a blank message.
 */
export function parseSteerCommand(text: string): { text: string } | undefined {
  const match = STEER_COMMAND_RE.exec(text.trim());
  if (!match) return undefined;
  return { text: match[1]!.trim() };
}

/**
 * Ordered buffer of user messages waiting for the next injection checkpoint.
 *
 * `takeAll()` is synchronous and empties the buffer, so a message can never be
 * injected twice if the loop polls again before the UI has caught up.
 */
export class SteeringQueue {
  private readonly items: string[] = [];

  /** Queue one message for injection into the running turn. */
  push(text: string): void {
    this.items.push(text);
  }

  /**
   * Remove and return every pending message in arrival order.
   *
   * Two callers, both correct because the buffer is emptied exactly once:
   * the loop drains it to inject into the running turn, and the salvage path
   * drains it when the turn ended before the next checkpoint (completed,
   * aborted, or failed), so typed text is redelivered instead of lost.
   */
  takeAll(): string[] {
    return this.items.splice(0, this.items.length);
  }

  /** Read-only copy of the pending messages; does not drain the buffer. */
  peek(): readonly string[] {
    return [...this.items];
  }

  /** Number of messages waiting to be injected. */
  get size(): number {
    return this.items.length;
  }
}

/**
 * Feed label for a steered message.
 *
 * The arrow marks the row as injected mid-turn instead of opening a new one.
 * A multi-line payload collapses exactly like `runSessionTurn` collapses a
 * multi-line prompt, so pasting a block cannot bury the transcript, while the
 * full text still reaches the model.
 */
export function steeringDisplayText(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.includes("\n")) return `\u21b3 ${normalized}`;
  const lineCount = normalized.split("\n").length;
  const charCount = [...normalized].length;
  return `\u21b3 [Collapsed ${lineCount} lines / ${charCount} characters]`;
}
