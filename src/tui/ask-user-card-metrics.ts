/**
 * Shared row metrics for the `ask_user` question card.
 *
 * The card renders through two independent paths (the Ink `AskUserPanel` and
 * the headless row model in `terminal-overlay-lines.ts`), and its height must
 * be reserved by `useSessionLayout` before either path draws it. Reserving
 * fewer rows than the card renders overflows the frame — Ink clears the whole
 * screen on overflow. So all three consumers agree on one number imported from
 * here instead of each keeping its own copy.
 *
 * Mirrors the existing pattern where `planApprovalCardRows` is the single
 * source of truth for the plan card's variable height.
 *
 * Canonical row anatomy (both paths render exactly this many lines):
 *
 *   ┌─────────────────────   <- border top        (1)
 *   │ <question text>       <- question           (1)
 *   │ ❯ 1. option A         <- option rows        (min(options, VISIBLE))
 *   │   2. option B
 *   │   3. Other (type your own answer)
 *   │ ↑/↓ Move · Enter…     <- hint               (1)
 *   │ <reason>              <- reason, optional   (0 or 1)
 *   └─────────────────────   <- border bottom      (1)
 *
 * The Ink panel spends one row on its "? Question" title and two on the border
 * frame; the row model folds that caption into the top border line and, for a
 * free-form question, renders a placeholder where the option list would go.
 * Both paths therefore land on the same total:
 *
 *   ASK_USER_BASE_ROWS (5) + min(options, VISIBLE)
 *     + (options.length ? 1 : 0)  <- synthetic Other row
 *     + (reason ? 1 : 0)
 */

/** Shape needed for row math, satisfied by `PendingQuestionState` and `AskUserQuestion`. */
export type AskUserCardShape = {
  options?: readonly string[];
  recommended?: readonly number[];
  reason?: string;
};

/**
 * Options that fit one card. Beyond this the window slides with the cursor
 * (see `askUserOptionRows`); the tool schema caps options at 20.
 */
export const ASK_USER_VISIBLE_OPTIONS = 6;

/**
 * Chrome rows independent of the option list: border top, question, the
 * options/placeholder row, hint, border bottom. Option rows beyond the first
 * and the reason row are counted on top of this.
 */
export const ASK_USER_BASE_ROWS = 5;

/**
 * Exact row count for the question card. 0 when no question is pending.
 *
 *   ASK_USER_BASE_ROWS + min(options, visible) + (reason ? 1 : 0)
 */
export function askUserCardRows(question: AskUserCardShape | undefined): number {
  if (!question) return 0;
  const optionsLength = question.options?.length ?? 0;
  const optionCount = Math.min(optionsLength, ASK_USER_VISIBLE_OPTIONS);
  return ASK_USER_BASE_ROWS + optionCount + (optionsLength > 0 ? 1 : 0) + (question.reason ? 1 : 0);
}

/**
 * The option window to render: the whole list when it fits, otherwise the
 * first `limit` rows until the cursor leaves that range, then a window that
 * slides just far enough to keep the cursor visible. Sliding only on demand
 * keeps the list from jumping while the user browses the head of it.
 */
export function askUserOptionRows(
  options: readonly string[],
  cursor: number,
  limit: number = ASK_USER_VISIBLE_OPTIONS,
): { start: number; end: number } {
  if (options.length <= limit) return { start: 0, end: options.length };
  const start = Math.max(0, Math.min(cursor - limit + 1, options.length - limit));
  return { start, end: start + limit };
}

/**
 * One option row: cursor marker, multi-select checkbox, 1-based number.
 * Shared so the Ink panel and the row model cannot drift in text, only in
 * styling.
 */
export function formatAskUserOptionRow(
  option: string,
  index: number,
  active: boolean,
  multiSelect: boolean | undefined,
  checked: boolean,
  recommended: boolean = false,
): string {
  const checkbox = multiSelect ? (checked ? "[x] " : "[ ] ") : "";
  const star = recommended ? "★ " : "";
  return `${active ? "❯ " : "  "}${checkbox}${index + 1}. ${star}${option}`;
}

/** Synthetic row appended after the option list: answer by typing. */
export const ASK_USER_OTHER_LABEL = "Other (type your own answer)";

/**
 * The synthetic "type your own answer" row. Always rendered last, pinned
 * below the sliding option window; its 1-based number follows the options.
 */
export function formatAskUserOtherRow(active: boolean, optionsLength: number): string {
  return `${active ? "❯ " : "  "}${optionsLength + 1}. ${ASK_USER_OTHER_LABEL}`;
}
