// Pure type surface for the Claude Code-style TUI state.
//
// Split out of state.ts, which owns the reducer and its helpers. Everything here
// is a type or a constant: no reducer logic, no imports that pull in runtime
// behaviour beyond type-only references. Keeping the shape separate means the
// reducer file is about transitions, and consumers that only need a type do not
// drag the whole reducer into their graph.

import type { AgentMessage } from "../../types.ts";
import type { PermissionMode } from "../../permissions.ts";
import type { SessionPhase, ExecutionPlan } from "../../plan/types.ts";
import type { PlanDocument } from "../../plan/document.ts";
import type { TodoItem, TodoViewMode } from "../../todo.ts";

export type MessageRole = "user" | "assistant" | "tool";

export type ToolState = "running" | "done" | "partial" | "error";

/** Global thinking display mode for extended reasoning (DeepSeek / Claude). */
export type ThinkingDisplayMode = "hidden" | "summary" | "full";

export type TaskSummaryStatus = "running" | "completed" | "failed" | "cancelled" | "paused";

export const THINKING_MODE_ORDER: ThinkingDisplayMode[] = ["hidden", "summary", "full"];

export type ToolCardState = {
  id: string;
  name: string;
  args?: string;
  preview?: string;
  status: ToolState;
  startedAt?: number;
  durationMs?: number;
};

export type PendingPermissionState = {
  requestId: string;
  sessionId: string;
  tool: string;
  /** Read-only snapshot used by the presentation card; never used to decide permission. */
  arguments?: Record<string, unknown>;
  risk: "safe" | "medium" | "high";
};

/**
 * A model-initiated permission-mode request awaiting a one-key decision.
 *
 * The model cannot switch the mode itself: it calls `request_permission_mode`,
 * which lands here. `A` applies the switch through the `PermissionManager`,
 * `D`/Esc dismisses it and keeps the current mode.
 */
export type PendingModeRequestState = {
  mode: PermissionMode;
  reason: string;
};

/**
 * A model question awaiting the user's answer (`ask_user`).
 *
 * Unlike a mode request this is not a permission gate: the turn already ended,
 * so dismissing it only loses the answer, never grants anything.
 */
export type PendingQuestionState = {
  question: string;
  /** Optional card heading supplied by the tool (defaults to "? Question"). */
  title?: string;
  options?: string[];
  /** Indices of model-recommended options, rendered with a star. */
  recommended?: number[];
  actions?: string[];
  multiSelect?: boolean;
  reason?: string;
  /** Present only while a /specdev clarification is active in this process. */
  workflow?: "specdev-clarification";
  /** Highlighted option index; unused for free-form questions. */
  cursor: number;
  /** Selected option indices (only populated for multiSelect). */
  selected: number[];
};

export type WorkflowStep = {
  id: string;
  label: string;
  status: "pending" | "running" | "done" | "error";
};

export type SubagentInnerEvent = {
  type: string;
  label: string;
  detail?: string;
};

export type ImageAttachment = {
  path: string;
  mimeType: string;
  size?: number;
  data?: string; // base64
};

export type ChatMessage =
  | { kind: "user"; text: string; displayText?: string; images?: ImageAttachment[] }
  | { kind: "assistant"; text: string; reasoning?: string }
  | { kind: "notice"; title?: string; text: string }
  | { kind: "tool_call"; id: string; name: string; args: string; rawArgs: Record<string, unknown>; status: ToolState; result?: string; durationMs?: number; startedAt: number }
  | { kind: "subagent_call"; id: string; task: string; profile?: string; depth: number; status: ToolState; result?: string; turns?: number; totalTokens?: number; tokenBreakdown?: import("../../subagent/types.ts").SubagentTokenBreakdown; estimatedCost?: import("../../subagent/types.ts").SubagentCost; lastToolInfo?: string; innerEvents: SubagentInnerEvent[]; toolCallCount: number; startedAt: number; durationMs?: number; expanded: boolean }
  | { kind: "error"; text: string };

// Pending todo run plan for user confirmation before execution.
export type PendingTodoRunPlan = {
  plan: import("../../todos/index.ts").RunnerPlan;
  parsed: import("../../todos/index.ts").ParsedTodosRunArgs;
  todos: TodoItem[];
};

export type TuiState = {
  messages: ChatMessage[];
  /**
   * In-memory UI transcript cap for this session (0 = keep everything).
   *
   * Distinct from `MAX_IN_MEMORY_MESSAGES` in AgentSessionApp.tsx: that one
   * bounds the *model* history (`historyRef`) between compactions, while this
   * one bounds what the *renderer* keeps resident. Flow layouts can lean on
   * the terminal's native scrollback, but the alternate screen has none, so
   * it needs a default safety net. Resolved once at session creation from the
   * layout mode and `MINI_AGENT_TUI_TRANSCRIPT_OFFLOAD` (see
   * `resolveTranscriptOffloadThreshold`).
   */
  transcriptOffloadThreshold: number;
  /**
   * Whether this UI session has already told the user that older messages
   * were moved out of the in-memory window. Offloading happens silently by
   * design (the persisted snapshot still holds them), so the notice fires
   * once per session instead of on every prune.
   */
  transcriptOffloadNotified: boolean;
  /** Dynamic subagent card snapshots are normalized beside the transcript. */
  subagentById: Record<string, Extract<ChatMessage, { kind: "subagent_call" }>>;
  /** Dynamic tool snapshots are normalized beside the transcript. */
  toolById: Record<string, Extract<ChatMessage, { kind: "tool_call" }>>;
  /** O(1) lookup for lifecycle updates targeting transcript entries. */
  subagentIndexById: Record<string, number>;
  toolIndexById: Record<string, number>;
  /** Monotonic revisions for normalized dynamic transcript overlays. */
  subagentRevision: number;
  toolRevision: number;
  /** The most recent overlay update, used for targeted viewport cache repair. */
  subagentChange?: { id: string; index: number; revision: number };
  toolChange?: { id: string; index: number; revision: number };
  /** Most recently started parent tool, for O(1) activity rendering. */
  activeToolId?: string;
  /** First user prompt in the active conversation. */
  goal: string;
  /** Root task metadata used by the completed checklist projection. */
  taskTitle: string;
  taskStatus: TaskSummaryStatus;
  taskStartedAt?: number;
  taskDurationMs?: number;
  taskTokens: number;
  /** Tool-backed steps shown in the workflow sidebar. */
  steps: WorkflowStep[];
  /** Workspace paths seen in tool arguments during this conversation. */
  touchedFiles: string[];
  /** Tool activity cards, kept separately from the chat feed for the sidebar. */
  toolCards: ToolCardState[];
  /** Independent task checklist maintained by the agent. */
  todos: TodoItem[];
  /** Bounded text shown by the live renderer; full output stays in chunks. */
  streamingText: string;
  streamingReasoning: string;
  streamingTextParts: string[];
  streamingReasoningParts: string[];
  /**
   * Answer text already frozen into the document stream before an automatic
   * retry. The renderer keeps it as the seal-dedup baseline instead of
   * freezing the regenerated stream again.
   */
  streamRetryCommittedText?: string;
  /**
   * Document layout: the assistant message that just finished streaming,
   * together with the source text of the rows already frozen into the
   * terminal's native scrollback by the commit channel. While an
   * un-sealable interactive entry (e.g. a subagent card) blocks the sealed
   * prefix, the frame must drop those frozen body rows so the answer is not
   * rendered a second time. Survives until the message is actually sealed
   * or the turn ends / is interrupted.
   */
  streamSealPending?: {
    message: Extract<ChatMessage, { kind: "assistant" }>;
    committedText: string;
  };
  /** Wall-clock start of the active user turn; presentation-only. */
  turnStartedAt?: number;
  /** Last streamed reasoning/answer delta; used to surface a stalled stream. */
  lastStreamAt?: number;
  /** Track context compaction events for /context command. */
  contextCompactions: { before: number; after: number; reason: string; turn: number }[];
  busy: boolean;
  status: string;
  modelName: string;
  usedTokens: number;
  contextTokens: number;
  /** Cache hit tokens from last assistant response. */
  cacheReadTokens?: number;
  /** Cache write tokens from last assistant response. */
  cacheWriteTokens?: number;
  /** Pending images attached via /image command. */
  pendingImages: ImageAttachment[];
  /** Global default for how thinking blocks are shown. */
  thinkingMode: ThinkingDisplayMode;
  /** Currently active permission mode. */
  permissionMode: PermissionMode;
  /** Current Plan-Act workflow phase. */
  phase: SessionPhase;
  /** Currently active execution plan. */
  currentPlan?: ExecutionPlan;
  /** Persisted file-backed plan shown as the Todo list in the TUI. */
  todoPlan?: PlanDocument;
  /** Session-scoped TodoWrite list; it takes precedence over todoPlan while active. */
  todoItems?: TodoItem[];
  todoRevision: number;
  todoViewMode: TodoViewMode;
  /** Active Todo label for the activity row; hidden there when TodoPanel already shows it. */
  spinnerMessage?: string;
  /** Pending permission request shown to the user while execution waits. */
  pendingPermission?: PendingPermissionState;
  /** Pending model-initiated mode switch awaiting A/D. */
  pendingModeRequest?: PendingModeRequestState;
  /** Pending model question awaiting an answer. */
  pendingQuestion?: PendingQuestionState;
  /** Pending todo run plan awaiting user confirmation before execution. */
  pendingTodoRunPlan?: PendingTodoRunPlan;
  /**
   * Message indices whose thinking is force-expanded (overrides summary).
   * Stored as a sorted unique array for stable React updates.
   */
  expandedThinking: number[];
  /** Currently focused message index for keyboard navigation; -1 = none. */
  focusedMessageIndex: number;
  /**
   * Number of visual terminal rows below the viewport.
   * 0 = stick to bottom (show latest).
   */
  scrollOffset: number;
  /**
   * Set by a deliberate jump (e.g. `/search`) that already placed the viewport
   * against the post-update content height.
   *
   * `AgentSessionApp` compensates `scrollOffset` when content grows while the
   * user is scrolled up, so a row keeps its place. A jump computed against the
   * new geometry must opt out of that one-shot compensation or it would be
   * shifted a second time. Cleared by the next scroll action.
   */
  explicitScrollIntent?: boolean;
  /** Maximum scroll offset allowed by the viewport height and content size. */
  maxScrollOffset?: number;
  /** Auto-continue state for max_tokens truncation handling */
  autoContinueCount: number;
};

export type TuiAction =
  | { type: "USER_MESSAGE"; text: string; displayText?: string; images?: ImageAttachment[] }
  /** A follow-up injected into the running turn; unlike USER_MESSAGE it must not
   *  reset streaming state, because the turn is still mid-flight. */
  | { type: "STEER_MESSAGE"; text: string; displayText?: string }
  | {
      type: "RESTORE_SESSION";
      history: AgentMessage[];
      permissionMode: PermissionMode;
      modelName?: string;
      thinkingMode?: ThinkingDisplayMode;
      phase?: SessionPhase;
      currentPlan?: ExecutionPlan;
      todos?: TodoItem[];
      todoRevision?: number;
      /** Saved panel view mode; absent when the record predates the field. */
      todoViewMode?: TodoViewMode;
      /** Unanswered model mode request that survived the restart. */
      pendingModeRequest?: PendingModeRequestState;
      /** Unanswered model question that survived the restart (persisted shape). */
      pendingQuestion?: import("../../communication/ask-user.ts").AskUserQuestion;
    }
  | { type: "LOOP_EVENT"; event: import("../../loop.ts").LoopEvent }
  | { type: "PLAN_ACT_EVENT"; event: import("../../plan/types.ts").PlanActEvent }
  | { type: "AUTO_CONTINUE"; count: number; max: number }
  | { type: "CONTINUE_TURN" }
  | { type: "MODEL_CHANGED"; modelName: string }
  | { type: "SET_STATUS"; status: string }
  | { type: "SET_TODOS"; todos: TodoItem[] }
  | { type: "RESET" }
  | { type: "CANCEL_GENERATION" }
  | { type: "TOGGLE_THINKING_MODE" }
  | { type: "TOGGLE_PERMISSION_MODE" }
  | { type: "SET_PERMISSION_MODE"; mode: PermissionMode }
  | { type: "APPROVE_PLAN"; planId: string }
  | { type: "REJECT_PLAN"; planId: string; reason?: string }
  | { type: "SET_TODO_PLAN"; plan?: PlanDocument }
  | { type: "REFRESH_TODO_PLAN"; plan?: PlanDocument }
  | { type: "SET_TODO_ITEMS"; todos: TodoItem[]; revision: number }
  | { type: "CLEAR_TODO_ITEMS" }
  | { type: "SET_TODO_VIEW_MODE"; mode: TodoViewMode }
  | { type: "CLEAR_SPINNER_MESSAGE" }
  | { type: "CLEAR_PENDING_PERMISSION" }
  | { type: "CLEAR_MODE_REQUEST" }
  | { type: "MOVE_QUESTION_CURSOR"; delta: number }
  | { type: "TOGGLE_QUESTION_OPTION"; index: number }
  | { type: "CLEAR_QUESTION" }
  | { type: "SET_TODO_RUN_PLAN"; plan: PendingTodoRunPlan }
  | { type: "CLEAR_TODO_RUN_PLAN" }
  | { type: "TOGGLE_MESSAGE_THINKING"; index?: number }
  | { type: "SET_FOCUSED_MESSAGE"; index: number }
  | { type: "FOCUS_NEXT_REASONING"; direction: 1 | -1 }
  | { type: "SUBAGENT_EVENT"; event: import("../../subagent/types.ts").SubagentEvent }
  | { type: "TOGGLE_SUBAGENT_EXPAND"; id: string }
  | { type: "ADD_PENDING_IMAGE"; image: ImageAttachment }
  | { type: "CLEAR_PENDING_IMAGES" }
  | { type: "ATTACHMENT_ERROR"; message: string }
  | { type: "ADD_NOTICE"; title?: string; text: string }
  | { type: "SCROLL_BY"; delta: number }
  /**
   * Jump the viewport to an absolute offset.
   *
   * `intent: "explicit"` marks a caller-computed target (transcript search)
   * that already accounts for the content height after the same update. It
   * suppresses the one-shot growth compensation, which would otherwise shift
   * the jump a second time. Ordinary keyboard/wheel scrolls leave it unset.
   */
  | { type: "SCROLL_TO"; offset: number; intent?: "explicit" }
  | { type: "SCROLL_TO_BOTTOM" }
  /**
   * Publish the measured scroll range.
   *
   * `explicitIntent` carries the `SCROLL_TO` intent through the same render:
   * the max offset is measured from the new content, while the jump was
   * computed against it, so the compensation must stay off until this update
   * has been applied.
   */
  | { type: "SET_MAX_SCROLL_OFFSET"; offset: number; explicitIntent?: boolean }
  /** A deliberate jump has been applied; the one-shot compensation is done. */
  | { type: "CLEAR_EXPLICIT_SCROLL_INTENT" }
  | { type: "CLEAR_STREAM_RETRY_BASELINE" };
