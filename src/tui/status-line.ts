import type { PermissionMode } from "../permissions.ts";
import type { ModelThinkingLevel } from "../pi-ai/types.ts";
import type { LlmConfig } from "../llm/config.ts";
import { getThinkingLevelChoices } from "../think-intensity.ts";
import { permissionModeLabel, statusLabel, thinkingLevelLabel } from "./claude-style.ts";
import { thinkingLevelToDisplay } from "../think-intensity.ts";
import { TUI_COLORS as C } from "./theme.ts";
import { terminalStringWidth, truncateTerminalPath } from "./terminal-width.ts";

/**
 * Rows the bordered status bar occupies: top border, one content row, bottom
 * border.
 *
 * The chrome budget (`getMessageFeedHeight`) subtracts this number, so it
 * must equal what the status bar actually paints. The component is NOT
 * height-forced — it renders at its natural content height — which means
 * this constant can drift from the renderer again if a segment ever wraps
 * onto a second row. `test/tui-frame-budget-parity.test.ts` renders the bar
 * at several widths and fails if the two disagree. Lives here (a pure
 * module) rather than in the component so the headless render model shares
 * the same number.
 */
export const STATUS_BAR_ROWS = 3;

/**
 * One shared description of the stable status chrome.
 *
 * Centralizes the Ink status bar's ordering, separators, truncation, and
 * colors. Context-window values use decimal thousands (128000 -> 128K).
 */

export type StatusSegmentRole =
  | "marker"
  | "sep"
  | "model"
  | "cwd"
  | "mode"
  | "thinking"
  | "context"
  | "status"
  | "mcp"
  | "queued"
  | "goal"
  | "cache";

export type StatusSegment = {
  role: StatusSegmentRole;
  text: string;
  color: string;
  dim?: boolean;
  bold?: boolean;
};

export type StatusLineInput = {
  modelName: string;
  cwd?: string;
  permissionMode: PermissionMode;
  thinkingLevel?: ModelThinkingLevel | string;
  contextTokens: number;
  contextWindow?: number;
  busy: boolean;
  status?: string;
  queuedCount?: number;
  /** Compact MCP connection summary, for example `MCP 2 ready`. */
  mcpStatus?: string;
  /** Compact goal status segment, for example `Goal 12K/50K`. */
  goalStatus?: string;
  cacheReadTokens?: number;
  /** Tokens written to the prompt cache this turn (cache miss/write). */
  cacheWriteTokens?: number;
  promptTokens?: number;
  /** Total row budget. Optional segments are dropped when the row would not fit. */
  width?: number;
};

export const STATUS_SEPARATOR = " · ";
/** Smallest terminal width that still shows the path segment. */
export const STATUS_CWD_MIN_WIDTH = 52;
/** Smallest terminal width that still shows the reasoning level segment. */
export const STATUS_THINKING_MIN_WIDTH = 68;
/** Smallest terminal width that still shows the cache hit segment. */
export const STATUS_CACHE_MIN_WIDTH = 100;

/**
 * Decimal context-window formatting.
 *
 * Model catalogs publish decimal windows (128000, 200000, 1000000). The
 * previous 1024-based conversion reported a 128k window as `125K` and a 200k
 * window as `195K`.
 */
export function formatContextWindow(value: number): string {
  const safe = Math.max(0, Math.round(Number.isFinite(value) ? value : 0));
  if (safe >= 1_000_000) {
    const millions = safe / 1_000_000;
    return `${Number(millions.toFixed(millions >= 10 ? 0 : 1))}M`;
  }
  if (safe >= 1_000) {
    const thousands = safe / 1_000;
    return `${Number(thousands.toFixed(thousands >= 100 ? 0 : 1))}k`;
  }
  return String(safe);
}

/** Compact token counter shared by the status row and the context notice. */
export function formatTokenCount(value: number): string {
  return formatContextWindow(value);
}

export function permissionModeColor(mode: PermissionMode): string {
  return mode === "plan" ? C.planMode : mode === "bypass" ? C.error : C.info;
}

function displayThinkingLevel(value: string): string {
  const canonical = thinkingLevelLabel(value);
  return thinkingLevelToDisplay(canonical as ModelThinkingLevel) ?? canonical;
}

/** Labels that describe live work and must not be echoed on an idle prompt. */
const ACTIVITY_ONLY_LABELS = new Set([
  "Working…",
  "Thinking…",
  "Retrying…",
  "Continuing…",
  "Delegating…",
  "Updating todos…",
  "Waiting for permission",
]);

/**
 * Resolve the trailing outcome label for an idle prompt.
 *
 * Returns `undefined` when the status is empty, already represented by another
 * pinned segment, or describes activity that is not happening. Cycling the
 * permission mode used to render "… · Default permissions · … · Default
 * permissions", and cycling the reasoning level used to leave a stale
 * "Thinking…" on an idle prompt.
 */
export function idleStatusTail(status: string | undefined, busy: boolean, pinned: readonly string[] = []): string | undefined {
  if (busy) return undefined;
  const label = statusLabel(status ?? "", false);
  if (!label || label === "Ready") return undefined;
  if (ACTIVITY_ONLY_LABELS.has(label)) return undefined;
  if (pinned.includes(label)) return undefined;
  return label;
}

type ContentSegment = StatusSegment & { role: Exclude<StatusSegmentRole, "marker" | "sep"> };

/** Separators carry their own padding so the joined text is the visible row. */
function separatorSegment(): StatusSegment {
  return { role: "sep", text: STATUS_SEPARATOR, color: C.muted, dim: true };
}

function segmentWidth(segments: readonly StatusSegment[]): number {
  return segments.reduce((total, segment) => total + terminalStringWidth(segment.text), 0);
}

function withSeparators(segments: readonly StatusSegment[]): StatusSegment[] {
  const out: StatusSegment[] = [];
  for (const [index, segment] of segments.entries()) {
    if (index > 0) out.push(separatorSegment());
    out.push(segment);
  }
  return out;
}

const STATUS_ELLIPSIS = "…";

/** Truncate a segment label to a width budget, always leaving room for `…`. */
function truncateSegmentText(text: string, budget: number): string {
  if (terminalStringWidth(text) <= budget) return text;
  if (budget <= 1) return budget === 1 ? STATUS_ELLIPSIS : "";
  let result = "";
  let used = 0;
  for (const character of text) {
    const characterWidth = Math.max(1, terminalStringWidth(character));
    if (used + characterWidth > budget - 1) break;
    result += character;
    used += characterWidth;
  }
  return `${result}${STATUS_ELLIPSIS}`;
}

/**
 * Fit a segment list into a row budget.
 *
 * Optional metadata lives at the end of the list, so dropping from the tail
 * removes the least useful segments first. If a single pinned segment still
 * does not fit (a long model name on a 20-column terminal), it is truncated
 * rather than allowed to wrap the status row and push the prompt off-screen.
 */
function fitSegments(content: readonly ContentSegment[], budget: number): ContentSegment[] {
  let kept = content.length;
  while (kept > 1 && segmentWidth(withSeparators(content.slice(0, kept))) > budget) kept--;
  const trimmed = content.slice(0, kept);
  const width = segmentWidth(withSeparators(trimmed));
  if (width <= budget || trimmed.length === 0) return [...trimmed];
  const overflow = width - budget;
  const last = trimmed[trimmed.length - 1]!;
  const lastBudget = Math.max(1, terminalStringWidth(last.text) - overflow);
  return [...trimmed.slice(0, -1), { ...last, text: truncateSegmentText(last.text, lastBudget) }];
}

/**
 * Build the status row as colored segments.
 *
 * Segment order matches the Claude Code footer: identity, workspace,
 * permission mode, reasoning level, context budget, then transient outcome and
 * queue metadata. Optional trailing segments are dropped first, the path is
 * truncated next, so the row never wraps or pushes the prompt off-screen.
 */
export function buildStatusSegments(input: StatusLineInput): StatusSegment[] {
  const marker: StatusSegment = { role: "marker", text: "· ", color: C.success };
  const model: ContentSegment = { role: "model", text: input.modelName, color: C.info };
  const modeLabel = permissionModeLabel(input.permissionMode);
  const mode: ContentSegment = { role: "mode", text: modeLabel, color: permissionModeColor(input.permissionMode), dim: true };

  const thinking = input.thinkingLevel === undefined ? undefined : displayThinkingLevel(String(input.thinkingLevel));
  const showThinking = Boolean(thinking) && (input.width === undefined || input.width >= STATUS_THINKING_MIN_WIDTH);
  const thinkingSegment: ContentSegment | undefined = showThinking && thinking
    ? { role: "thinking", text: thinking, color: C.thinking }
    : undefined;

  const contextUsage = input.contextWindow
    ? `Context ${formatTokenCount(input.contextTokens)}/${formatContextWindow(input.contextWindow)}`
    : input.contextTokens > 0
      ? `Context ${formatTokenCount(input.contextTokens)}`
      : undefined;
  const contextSegment: ContentSegment | undefined = contextUsage
    ? { role: "context", text: contextUsage, color: C.muted, dim: true }
    : undefined;

  // Calibration invariant: only render a Cache readout when numerator and
  // denominator are paired (both present and positive). Without a prompt
  // count the percentage would be wrong and a bare token count would show a
  // stale numerator from a different turn. The percentage is clamped to
  // 0-100 because OpenAI-compatible gateways have been seen to report
  // cached_tokens larger than prompt_tokens.
  const cacheReadTokens = input.cacheReadTokens !== undefined && input.cacheReadTokens > 0
    ? input.cacheReadTokens
    : undefined;
  const cacheWriteTokens = input.cacheWriteTokens !== undefined && input.cacheWriteTokens > 0
    ? input.cacheWriteTokens
    : undefined;
  const cacheHitRate = cacheReadTokens !== undefined
    && input.promptTokens !== undefined
    && input.promptTokens > 0
    ? Math.min(100, Math.max(0, Math.round((cacheReadTokens / input.promptTokens) * 100)))
    : undefined;
  // A read hit renders as a percentage. A write-only turn (the first turn of
  // a session, or a re-write after invalidation) has no hit rate yet; showing
  // its write volume distinguishes "cache is warming" from "cache is off".
  const cacheLabel = cacheHitRate !== undefined && cacheReadTokens !== undefined
    ? `Cache ${cacheHitRate}% (${formatTokenCount(cacheReadTokens)})`
    : cacheReadTokens === undefined && cacheWriteTokens !== undefined
      ? `Cache W ${formatTokenCount(cacheWriteTokens)}`
      : undefined;
  const showCache = Boolean(cacheLabel) && (input.width === undefined || input.width >= STATUS_CACHE_MIN_WIDTH);

  const normalizedThinking = thinkingLevelLabel(String(input.thinkingLevel ?? ""));
  const tailLabel = idleStatusTail(input.status, input.busy, [
    modeLabel,
    ...(showThinking && normalizedThinking ? [normalizedThinking] : []),
    ...(showThinking && thinking ? [thinking] : []),
  ]);

  // Ordered from most to least important; the fitter drops from the end.
  const optional: ContentSegment[] = [
    ...(tailLabel ? [{ role: "status", text: tailLabel, color: C.muted, dim: true } satisfies ContentSegment] : []),
    ...(input.mcpStatus ? [{ role: "mcp", text: input.mcpStatus, color: input.mcpStatus.includes("error") ? C.error : C.muted, dim: true } satisfies ContentSegment] : []),
    ...(input.goalStatus ? [{ role: "goal", text: input.goalStatus, color: C.running, dim: true } satisfies ContentSegment] : []),
    ...((input.queuedCount ?? 0) > 0 ? [{ role: "queued", text: `${input.queuedCount} queued`, color: C.running, dim: true } satisfies ContentSegment] : []),
    ...(showCache && cacheLabel ? [{ role: "cache", text: cacheLabel, color: C.info, dim: true } satisfies ContentSegment] : []),
  ];

  const showCwd = Boolean(input.cwd) && (input.width === undefined || input.width >= STATUS_CWD_MIN_WIDTH);
  const pinned: ContentSegment[] = [model, mode, ...(thinkingSegment ? [thinkingSegment] : []), ...(contextSegment ? [contextSegment] : [])];

  if (!showCwd || input.width === undefined) {
    const content = showCwd
      ? [model, { role: "cwd", text: input.cwd!, color: C.muted, dim: true } satisfies ContentSegment, mode, ...(thinkingSegment ? [thinkingSegment] : []), ...(contextSegment ? [contextSegment] : []), ...optional]
      : [...pinned, ...optional];
    const rowBudget = input.width === undefined ? undefined : Math.max(1, input.width - terminalStringWidth(marker.text));
    return [marker, ...withSeparators(rowBudget === undefined ? content : fitSegments(content, rowBudget))];
  }

  const width = input.width;
  const budget = Math.max(1, width - terminalStringWidth(marker.text));

  // Drop the least important trailing metadata until the pinned row fits.
  let kept = optional.length;
  while (kept > 0 && segmentWidth(withSeparators([...pinned, ...optional.slice(0, kept)])) > budget) kept--;
  const tail = optional.slice(0, kept);

  const withoutCwd = [...pinned, ...tail];
  const spare = budget - segmentWidth(withSeparators(withoutCwd)) - STATUS_SEPARATOR.length;
  if (spare < 12) return [marker, ...withSeparators(fitSegments(withoutCwd, budget))];

  const cwdSegment: ContentSegment = {
    role: "cwd",
    text: truncateTerminalPath(input.cwd!, Math.max(8, spare)),
    color: C.muted,
    dim: true,
  };
  // The path sits between the model and the permission mode.
  const withCwd = [model, cwdSegment, ...withoutCwd.slice(1)];
  if (segmentWidth(withSeparators(withCwd)) > budget) return [marker, ...withSeparators(fitSegments(withoutCwd, budget))];
  return [marker, ...withSeparators(withCwd)];
}

/** Flatten segments into the plain row text used by tests and narrow frames. */
export function formatStatusLine(input: StatusLineInput): string {
  return buildStatusSegments(input).map((segment) => segment.text).join("");
}

/**
 * What the status row reports after a reasoning-level keypress.
 *
 * `Ctrl+R` cycles the effort levels the active model supports. A model without
 * reasoning has a single level, so the cycle clamps to `off` and the previous
 * `Thinking level: off` read as though the keypress had changed something.
 * Report plainly that the model has no levels to cycle.
 */
export function thinkingLevelStatusText(
  config: Pick<LlmConfig, "reasoning" | "piModel"> & { model?: string },
  nextLevel: ModelThinkingLevel,
): string {
  if (getThinkingLevelChoices(config).length <= 1) {
    return `Thinking levels are not supported by ${config.model ?? "this model"}`;
  }
  return `Thinking level: ${nextLevel}`;
}
