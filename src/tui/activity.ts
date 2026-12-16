import type { ChatMessage, PendingPermissionState } from "./state.ts";
import { statusLabel } from "./claude-style.ts";
import { toolVisualName } from "./tool-lines.ts";
import { isAskUserToolName } from "../communication/ask-user.ts";
import { CLAUDE_SPINNER_FRAMES, SPINNER_INTERVAL_MS, getSpinnerFrame, spinnerTipLabel } from "./loading.ts";

/** Breathing-light period + color helpers, re-exported so components and the
 *  headless renderer can read them from one place. */
export { activityRowColor, BREATHING_PERIOD_MS, breathingPhase, breathingColor, mixHexColor } from "./loading.ts";

/**
 * One spinner for the Ink terminal client.
 *
 * This module previously kept a second glyph set whose first frame was `·`,
 * which was indistinguishable from the `·` separators in the status row right
 * below it. `loading.ts` is now the single source of frames and cadence.
 */
export const LOADING_GLYPHS = CLAUDE_SPINNER_FRAMES;
export const LOADING_FRAME_MS = SPINNER_INTERVAL_MS;
export const STREAM_STALL_NOTICE_MS = 5_000;
export const STREAM_STALL_WARNING_MS = 15_000;

export type ActivityPhase =
  | "requesting"
  | "thinking"
  | "responding"
  | "tool"
  | "retrying"
  | "permission"
  | "continuing"
  | "working";

export type ActivityPresentation = {
  phase: ActivityPhase;
  label: string;
  details: string[];
  stalled: boolean;
};

export type ActivityState = {
  busy: boolean;
  status: string;
  streamingText: string;
  streamingReasoning: string;
  messages: ChatMessage[];
  /** Normalized parent-tool lookup avoids scanning the full transcript per frame. */
  toolById?: Readonly<Record<string, Extract<ChatMessage, { kind: "tool_call" }>>>;
  activeToolId?: string;
  pendingPermission?: PendingPermissionState;
  turnStartedAt?: number;
  lastStreamAt?: number;
  /** Active Todo tip; becomes the loading label when nothing more specific is running. */
  spinnerMessage?: string;
  /**
   * True while the Todo panel is on screen. The compact panel already names the
   * active step, so the spinner row must not repeat it two rows later.
   */
  todoPanelVisible?: boolean;
};

export type ActivityOptions = {
  now?: number;
  queuedCount?: number;
};

/** Stable marker frame used by both TUI renderers. */
export function loadingFrameIndex(now: number, startedAt = now): number {
  const elapsed = Math.max(0, now - startedAt);
  return Math.floor(elapsed / LOADING_FRAME_MS);
}

export function loadingGlyph(now: number, startedAt = now): string {
  return getSpinnerFrame(loadingFrameIndex(now, startedAt));
}

/** Pulse only the marker; activity text keeps a stable position and color. */
export function loadingMarkerBright(now: number, startedAt = now): boolean {
  return loadingFrameIndex(now, startedAt) % 2 === 0;
}

/** Derive one coherent live status from reducer state without changing loop behavior. */
export function activityPresentation(
  state: ActivityState,
  options: ActivityOptions = {},
): ActivityPresentation | undefined {
  if (!state.busy && !state.pendingPermission) return undefined;

  const now = options.now ?? Date.now();
  const startedAt = state.turnStartedAt ?? now;
  const elapsedMs = Math.max(0, now - startedAt);
  const streamLength = state.streamingReasoning.length + state.streamingText.length;
  const lastProgressAt = state.lastStreamAt ?? startedAt;
  const stalledForMs = streamLength > 0 ? Math.max(0, now - lastProgressAt) : 0;
  const stalled = stalledForMs >= STREAM_STALL_NOTICE_MS;
  const activeTool = state.activeToolId ? state.toolById?.[state.activeToolId] : undefined;
  let runningTool = activeTool?.status === "running" ? activeTool : undefined;
  let extraRunningTools = 0;
  if (state.toolById !== undefined) {
    // The overlay map is bounded (500 entries), unlike the transcript, so this
    // stays cheap. It also covers a restored interrupted turn whose
    // `activeToolId` was never re-derived, and parallel calls where only one
    // id can be "active".
    for (const tool of Object.values(state.toolById)) {
      if (tool.status !== "running" || isAskUserToolName(tool.name)) continue;
      if (!runningTool) runningTool = tool;
      else if (tool.id !== runningTool.id) extraRunningTools += 1;
    }
  }
  // Compatibility fallback for callers that provide the older ActivityState
  // shape directly. When `toolById` is present (every production TuiState),
  // an absent `activeToolId` means no tool is running — never scan the whole
  // transcript on every spinner tick, because a long session would degrade
  // linearly with history length.
  if (!runningTool && state.toolById === undefined) {
    for (let index = state.messages.length - 1; index >= 0; index--) {
      const message = state.messages[index];
      if (message?.kind === "tool_call" && message.status === "running" && !isAskUserToolName(message.name)) {
        runningTool = message;
        break;
      }
    }
  }

  let phase: ActivityPhase;
  let label: string;
  if (state.pendingPermission) {
    phase = "permission";
    label = `Waiting for permission · ${toolVisualName(state.pendingPermission.tool)}`;
  } else if (/重试|retry|连接中断|超时/i.test(state.status)) {
    phase = "retrying";
    label = "Retrying model request…";
  } else if (runningTool) {
    phase = "tool";
    label = extraRunningTools > 0
      ? `Running ${toolVisualName(runningTool.name)} (+${extraRunningTools} more)…`
      : `Running ${toolVisualName(runningTool.name)}…`;
  } else if (state.streamingText) {
    phase = "responding";
    label = stalled ? "Response paused; waiting for more tokens…" : "Responding…";
  } else if (state.streamingReasoning) {
    phase = "thinking";
    label = stalled ? "Reasoning paused; waiting for more tokens…" : "Thinking…";
  } else if (!state.todoPanelVisible && spinnerTipLabel(state.spinnerMessage)) {
    // The Todo tip is the only live information between tool calls. It shares
    // this row instead of stacking a second spinner above the prompt, and it
    // stays out of the way entirely while the Todo panel shows the same step.
    phase = "working";
    label = spinnerTipLabel(state.spinnerMessage)!;
  } else if (/自动续跑|续跑|continu/i.test(state.status)) {
    phase = "continuing";
    label = "Continuing…";
  } else if (/整理回复|finaliz/i.test(state.status)) {
    phase = "working";
    label = "Finalizing response…";
  } else {
    const visibleStatus = statusLabel(state.status, true);
    if (visibleStatus === "Delegating…" || visibleStatus === "Updating todos…") {
      phase = "working";
      label = visibleStatus;
    } else {
      phase = "requesting";
      label = elapsedMs >= STREAM_STALL_NOTICE_MS
        ? "The model is taking longer than usual…"
        : "Waiting for the first response…";
    }
  }

  const details: string[] = [];
  if (elapsedMs >= 1_000) details.push(formatElapsed(elapsedMs));
  if (streamLength > 0) details.push(`~${estimateVisibleTokens(`${state.streamingReasoning}${state.streamingText}`)} tokens`);
  if ((options.queuedCount ?? 0) > 0) details.push(`${options.queuedCount} queued`);
  return { phase, label, details, stalled: stalledForMs >= STREAM_STALL_WARNING_MS };
}

export function formatActivity(presentation: ActivityPresentation): string {
  return [presentation.label, ...presentation.details].join(" · ");
}

function formatElapsed(durationMs: number): string {
  const totalSeconds = Math.max(1, Math.floor(durationMs / 1_000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

function estimateVisibleTokens(value: string): number {
  // This is intentionally a cheap display estimate. Provider usage remains
  // authoritative once the assistant event arrives.
  return Math.max(1, Math.ceil(value.length / 4));
}
