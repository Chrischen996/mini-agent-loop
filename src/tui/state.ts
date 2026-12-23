// Simplified Claude Code-style TUI state

import type { LoopEvent } from "../loop.ts";
import type { SubagentEvent } from "../subagent/types.ts";
import { contentAsString } from "../content.ts";
import type { AgentMessage, MessageContent } from "../types.ts";
import { PERMISSION_MODES, type PermissionMode } from "../permissions.ts";
export type { PermissionMode } from "../permissions.ts";
export type { SessionPhase } from "../plan/types.ts";
import type { SessionPhase, ExecutionPlan, PlanActEvent } from "../plan/types.ts";
import type { PlanDocument } from "../plan/document.ts";
import {
  isTodoRevisionNewer,
  isTodoViewMode,
  nextTodoRevision,
  type TodoItem,
  type TodoViewMode
} from "../todo.ts";
import { reduceLoopEvent } from "./state/loop-events.ts";
import { reduceSubagentEvent, toggleSubagentExpand } from "./state/subagent-events.ts";
import { reducePlanActEvent } from "./state/plan-events.ts";
import {
  reduceAutoContinue,
  reduceCancelGeneration,
  reduceContinueTurn,
  reduceSteerMessage,
  reduceUserMessage
} from "./state/turn-actions.ts";
import { compactText } from "./text-utils.ts";
import { moveAskUserCursor, type AskUserQuestion } from "../communication/ask-user.ts";
import type { TuiLayoutMode } from "./layout-mode.ts";
import { MAX_PERSISTED_MESSAGES } from "./session/limits.ts";

// The state shape lives in ./state/types.ts; re-exported so existing imports
// from this module keep working. The names are also imported as types below
// because the reducer in this file annotates with them.
export type {
  ChatMessage,
  ImageAttachment,
  MessageRole,
  PendingModeRequestState,
  PendingPermissionState,
  PendingQuestionState,
  PendingTodoRunPlan,
  SubagentInnerEvent,
  TaskSummaryStatus,
  ThinkingDisplayMode,
  ToolCardState,
  ToolState,
  TuiAction,
  TuiState,
  WorkflowStep,
} from "./state/types.ts";
export { THINKING_MODE_ORDER } from "./state/types.ts";
import { THINKING_MODE_ORDER } from "./state/types.ts";
import type {
  ChatMessage,
  ImageAttachment,
  PendingTodoRunPlan,
  ToolCardState,
  TuiAction,
  TuiState,
  WorkflowStep,
} from "./state/types.ts";

// Pure helpers live in ./state/helpers.ts; re-exported for existing imports.
export {
  ALTERNATE_TRANSCRIPT_OFFLOAD_DEFAULT,
  appendStreamingParts,
  appendStreamingPreview,
  chatMessagesFromAgentHistory,
  createInitialState,
  messageIndices,
  noticeMessage,
  offloadTranscript,
  parseTranscriptOffloadOverride,
  pruneTranscriptAndDictionaries,
  reasoningMessageIndices,
  resolveSubagentMessage,
  resolveTranscriptMessage,
  resolveTranscriptOffloadThreshold,
  resultContent,
  resultPreview,
  taskDuration,
  todoSpinnerMessage,
  toolLabel,
  toolPaths,
  updateSubagentMessage,
  updateToolMessage,
} from "./state/helpers.ts";
import {
  appendStreamingParts,
  chatMessagesFromAgentHistory,
  createInitialState,
  messageIndices,
  noticeMessage,
  offloadTranscript,
  pruneTranscriptAndDictionaries,
  reasoningMessageIndices,
  todoSpinnerMessage,
} from "./state/helpers.ts";


export function tuiReducer(state: TuiState, action: TuiAction): TuiState {
  const before = state.scrollOffset;
  const next = tuiReducerCore(state, action);
  if (next.scrollOffset !== before && process.env.SCROLL_DEBUG === "1") {
    console.error(`[scrolldebug] ${before} -> ${next.scrollOffset} via ${action.type} (msgs=${next.messages.length})`);
  }
  return next;
}

function tuiReducerCore(state: TuiState, action: TuiAction): TuiState {
  switch (action.type) {
    case "USER_MESSAGE":
      return reduceUserMessage(state, action);

    case "STEER_MESSAGE":
      return reduceSteerMessage(state, action);

    case "RESTORE_SESSION": {
      // A restored session can be far longer than the live window (the
      // snapshot keeps up to MAX_PERSISTED_MESSAGES). Apply the same cap here
      // so alternate does not load the whole history into memory on resume.
      const threshold = state.transcriptOffloadThreshold;
      const messages = offloadTranscript(chatMessagesFromAgentHistory(action.history), threshold);
      const firstUser = messages.find((message): message is Extract<ChatMessage, { kind: "user" }> => message.kind === "user");
      return {
        ...createInitialState(action.modelName ?? state.modelName),
        // Layout is fixed for the process; a session restore/reset must not
        // silently drop the alternate screen's memory cap.
        transcriptOffloadThreshold: threshold,
        // Same UI session: keep the "already told the user" state so a resume
        // does not re-notify on every restore.
        transcriptOffloadNotified: state.transcriptOffloadNotified,
        thinkingMode: action.thinkingMode ?? state.thinkingMode,
        permissionMode: action.permissionMode,
        messages,
        subagentById: Object.fromEntries(messages.filter((message): message is Extract<ChatMessage, { kind: "subagent_call" }> => message.kind === "subagent_call").map((message) => [message.id, message])),
        toolById: Object.fromEntries(messages.filter((message): message is Extract<ChatMessage, { kind: "tool_call" }> => message.kind === "tool_call").map((message) => [message.id, message])),
        subagentIndexById: messageIndices(messages).subagent,
        toolIndexById: messageIndices(messages).tools,
        goal: firstUser?.text ?? "",
        taskTitle: firstUser?.text ?? "",
        taskStatus: "completed",
        taskStartedAt: undefined,
        taskDurationMs: undefined,
        taskTokens: 0,
        phase: action.phase ?? "planning",
        currentPlan: action.currentPlan,
        // A card restored from disk must not offer a switch that already
        // happened while the process was down (e.g. the user changed the mode
        // from another client). Drop it when it matches the restored mode.
        pendingModeRequest: action.pendingModeRequest
          && action.pendingModeRequest.mode !== action.permissionMode
          ? action.pendingModeRequest
          : undefined,
        // An unanswered question has no such staleness rule: it is only
        // consumed by being answered, so a snapshot that carries it restores
        // the card exactly as it was pending. The persisted shape holds only
        // the question content; cursor/selection are view state rebuilt here,
        // starting on the model's recommended option when one exists.
        pendingQuestion: action.pendingQuestion
          ? {
              ...action.pendingQuestion,
              cursor: action.pendingQuestion.recommended?.[0] ?? 0,
              selected: [],
            }
          : undefined,
        todoPlan: state.todoPlan,
        todos: action.todos ?? [],
        todoItems: action.todos && action.todos.length > 0 ? action.todos : undefined,
        todoRevision: action.todoRevision ?? nextTodoRevision(),
        // A record written before the field existed keeps the fresh default,
        // so resuming an older session is byte-for-byte today's behaviour.
        todoViewMode: isTodoViewMode(action.todoViewMode) ? action.todoViewMode : state.todoViewMode,
        status: "Session resumed",
      };
    }

    case "RESET":
      return {
        ...createInitialState(state.modelName),
        transcriptOffloadThreshold: state.transcriptOffloadThreshold,
        thinkingMode: state.thinkingMode,
        permissionMode: state.permissionMode,
        taskTitle: "",
        taskStatus: "completed",
        taskStartedAt: undefined,
        taskDurationMs: undefined,
        taskTokens: 0,
        todoPlan: undefined,
        todoViewMode: state.todoViewMode,
        todoRevision: nextTodoRevision(),
      };

    case "REFRESH_TODO_PLAN":
      // Re-reading the same saved plan for display (`/plan-show`,
      // `/plan-approve`, an execution-status update). The document is not a new
      // task list, so the live TodoWrite checklist — and the revision guarding
      // it — must survive; clearing them dropped the running step list out of
      // the panel whenever a plan was merely re-read.
      return { ...state, todoPlan: action.plan };

    case "SET_TODO_PLAN":
      // Replace semantics: a genuinely new plan (or a cleared one) owns the
      // panel, so the previous session checklist and spinner tip are dropped.
      return {
        ...state,
        todoPlan: action.plan,
        todos: [],
        todoItems: undefined,
        todoRevision: nextTodoRevision(),
        spinnerMessage: undefined,
      };

    case "SET_TODO_ITEMS":
      if (!isTodoRevisionNewer(state.todoRevision, action.revision)) return state;
      return {
        ...state,
        todos: action.todos,
        todoItems: action.todos,
        todoRevision: action.revision,
        spinnerMessage: todoSpinnerMessage(action.todos),
      };

    case "CLEAR_TODO_ITEMS":
      return {
        ...state,
        todos: [],
        todoItems: undefined,
        todoRevision: nextTodoRevision(),
        spinnerMessage: undefined,
      };

    case "SET_TODO_VIEW_MODE":
      return { ...state, todoViewMode: action.mode };
    case "CLEAR_SPINNER_MESSAGE":
      return { ...state, spinnerMessage: undefined };
    case "MODEL_CHANGED":
      // Context and cache metrics belong to the previous model's session;
      // clearing both keeps the Cache readout from surviving the switch.
      return { ...state, modelName: action.modelName, status: "Ready", usedTokens: 0, contextTokens: 0, cacheReadTokens: undefined, cacheWriteTokens: undefined };

    case "SET_STATUS":
      return { ...state, status: action.status };

    case "SET_TODOS":
      return {
        ...state,
        todos: action.todos,
        todoItems: action.todos.length > 0 ? action.todos : undefined,
        todoRevision: nextTodoRevision(),
        spinnerMessage: todoSpinnerMessage(action.todos),
      };

    case "CANCEL_GENERATION":
      return reduceCancelGeneration(state);

    case "CONTINUE_TURN":
      return reduceContinueTurn(state);

    case "AUTO_CONTINUE":
      return reduceAutoContinue(state, action);

    case "CLEAR_PENDING_PERMISSION":
      return {
        ...state,
        pendingPermission: undefined,
        // The request is resolved (allowed or denied), so the status moves on
        // to the tool itself instead of repeating "Waiting for permission".
        status: state.pendingPermission ? `Running ${state.pendingPermission.tool}…` : state.status,
      };

    case "CLEAR_MODE_REQUEST":
      return {
        ...state,
        pendingModeRequest: undefined,
        // The card is gone, so a status that only described the card would be
        // stale ("Mode switch requested: bypass" surviving a Shift+Tab that
        // already changed the mode).
        status: state.status.startsWith("Mode switch requested") ? "Ready" : state.status,
      };

    case "MOVE_QUESTION_CURSOR": {
      const question = state.pendingQuestion;
      if (!question?.options?.length) return state;
      return {
        ...state,
        pendingQuestion: {
          ...question,
          cursor: moveAskUserCursor(question.cursor, action.delta, question.options.length + 1),
        },
      };
    }

    case "TOGGLE_QUESTION_OPTION": {
      const question = state.pendingQuestion;
      if (!question?.options?.length) return state;
      if (action.index < 0 || action.index >= question.options.length) return state;
      const selected = question.selected.includes(action.index)
        ? question.selected.filter((index) => index !== action.index)
        : [...question.selected, action.index];
      return {
        ...state,
        pendingQuestion: { ...question, selected, cursor: action.index },
      };
    }

    case "CLEAR_QUESTION":
      return {
        ...state,
        pendingQuestion: undefined,
        status: state.status.startsWith("Answer the question") ? "Ready" : state.status,
      };

    case "SET_TODO_RUN_PLAN": {
      return {
        ...state,
        pendingTodoRunPlan: action.plan,
        status: "Todo run plan ready — press A to execute / Esc to cancel",
      };
    }

    case "CLEAR_TODO_RUN_PLAN":
      return {
        ...state,
        pendingTodoRunPlan: undefined,
      };

    case "TOGGLE_THINKING_MODE": {
      const current = THINKING_MODE_ORDER.indexOf(state.thinkingMode);
      const next = THINKING_MODE_ORDER[(current + 1) % THINKING_MODE_ORDER.length] ?? "summary";
      return {
        ...state,
        thinkingMode: next,
        expandedThinking: [],
        status:
          next === "hidden" ? "Thinking display: hidden"
            : next === "summary" ? "Thinking display: summary"
              : "Thinking display: full",
      };
    }

    case "TOGGLE_PERMISSION_MODE": {
      const current = PERMISSION_MODES.indexOf(state.permissionMode);
      const next = PERMISSION_MODES[(current + 1) % PERMISSION_MODES.length] ?? "plan";
      return {
        ...state,
        permissionMode: next,
        status: state.status.startsWith("Permission mode:") ? "Ready" : state.status,
      };
    }

    case "SET_PERMISSION_MODE": {
      return {
        ...state,
        permissionMode: action.mode,
        pendingPermission: undefined,
        // Any explicit mode change answers a pending model request: keeping the
        // card would offer a switch that already happened (for example after
        // `/plan-run` forces bypass while the model asked for bypass).
        pendingModeRequest: undefined,
        status: state.status.startsWith("Permission mode:") || state.status.startsWith("Mode switch requested")
          ? "Ready"
          : state.status,
      };
    }

    case "TOGGLE_MESSAGE_THINKING": {
      const indices = reasoningMessageIndices(state.messages);
      if (indices.length === 0) return state;
      const target =
        typeof action.index === "number"
          ? action.index
          : state.focusedMessageIndex >= 0
            ? state.focusedMessageIndex
            : indices[indices.length - 1]!;
      if (!indices.includes(target)) return state;
      const expanded = new Set(state.expandedThinking);
      if (expanded.has(target)) expanded.delete(target);
      else expanded.add(target);
      return {
        ...state,
        expandedThinking: [...expanded].sort((a, b) => a - b),
        focusedMessageIndex: target,
      };
    }

    case "SET_FOCUSED_MESSAGE":
      return { ...state, focusedMessageIndex: action.index };

    case "FOCUS_NEXT_REASONING": {
      const indices = reasoningMessageIndices(state.messages);
      if (indices.length === 0) return { ...state, focusedMessageIndex: -1 };
      const currentPos = indices.indexOf(state.focusedMessageIndex);
      let nextPos: number;
      if (currentPos < 0) {
        nextPos = action.direction === 1 ? 0 : indices.length - 1;
      } else {
        nextPos = (currentPos + action.direction + indices.length) % indices.length;
      }
      return { ...state, focusedMessageIndex: indices[nextPos]! };
    }

    case "LOOP_EVENT":
      return reduceLoopEvent(state, action.event, tuiReducer);

    case "PLAN_ACT_EVENT":
      return reducePlanActEvent(state, action.event);

    case "APPROVE_PLAN": {
      const plan = state.currentPlan;
      if (!plan || plan.status !== "pending_review") return state;
      return {
        ...state,
        currentPlan: { ...plan, status: "approved" as const },
        phase: "acting",
        status: "Plan approved, executing…",
      };
    }
    
    case "REJECT_PLAN": {
      const plan = state.currentPlan;
      if (!plan) return state;
      return {
        ...state,
        currentPlan: { ...plan, status: "rejected" as const },
        phase: "cancelled",
        status: "Plan rejected",
      };
    }

    case "SUBAGENT_EVENT":
      return reduceSubagentEvent(state, action.event);

    case "TOGGLE_SUBAGENT_EXPAND":
      return toggleSubagentExpand(state, action.id);

    case "ADD_PENDING_IMAGE": {
      const exists = state.pendingImages.some((img) => img.path === action.image.path);
      if (exists) return state;
      return {
        ...state,
        pendingImages: [...state.pendingImages, action.image],
        status: `Attached image: ${action.image.path.split("/").pop() ?? action.image.path}`,
      };
    }

    case "CLEAR_PENDING_IMAGES":
      return { ...state, pendingImages: [] };

    case "ATTACHMENT_ERROR": {
      const newMessages: ChatMessage[] = [...state.messages, { kind: "error", text: action.message }];
      const baseNext: TuiState = {
        ...state,
        messages: newMessages,
        status: "Unable to attach image",
      };
      return pruneTranscriptAndDictionaries(baseNext);
    }

    case "ADD_NOTICE": {
      const baseNext: TuiState = {
        ...state,
        messages: [...state.messages, noticeMessage(action.title, action.text)],
        status: state.busy ? state.status : "Ready",
        scrollOffset: 0,
        explicitScrollIntent: undefined,
      };
      return pruneTranscriptAndDictionaries(baseNext);
    }

    case "SCROLL_BY": {
      const max = state.maxScrollOffset;
      const next = max === undefined
        ? Math.max(0, state.scrollOffset + action.delta)
        : Math.max(0, Math.min(max, state.scrollOffset + action.delta));
      if (next === state.scrollOffset && !state.explicitScrollIntent) return state;
      return { ...state, scrollOffset: next, explicitScrollIntent: undefined };
    }

    case "SCROLL_TO": {
      const explicit = action.intent === "explicit";
      // An explicit target was computed against the post-update content height,
      // which can exceed the still-stale `maxScrollOffset` (the notice that
      // triggered the jump has not been measured yet). Clamping against that
      // old range would stop short of the target; the measurement that follows
      // clamps against the real maximum instead.
      const max = explicit ? undefined : state.maxScrollOffset;
      const next = max === undefined
        ? Math.max(0, action.offset)
        : Math.max(0, Math.min(max, action.offset));
      if (next === state.scrollOffset && !explicit) return state;
      return {
        ...state,
        scrollOffset: next,
        explicitScrollIntent: explicit ? true : undefined,
      };
    }

    case "SCROLL_TO_BOTTOM":
      if (state.scrollOffset === 0 && !state.explicitScrollIntent) return state;
      return { ...state, scrollOffset: 0, explicitScrollIntent: undefined };

    case "SET_MAX_SCROLL_OFFSET": {
      // The explicit intent must survive until the measurement that follows the
      // jump has been applied; a plain early return here would drop it and let
      // the growth compensation shift the target.
      if (state.maxScrollOffset === action.offset && action.explicitIntent === undefined) return state;
      const clamped =
        action.offset == null
          ? state.scrollOffset
          : Math.max(0, Math.min(action.offset, state.scrollOffset));
      return {
        ...state,
        maxScrollOffset: action.offset,
        scrollOffset: clamped,
        ...(action.explicitIntent === undefined ? {} : { explicitScrollIntent: action.explicitIntent }),
      };
    }

    case "CLEAR_EXPLICIT_SCROLL_INTENT":
      return state.explicitScrollIntent ? { ...state, explicitScrollIntent: undefined } : state;

    case "CLEAR_STREAM_RETRY_BASELINE":
      return state.streamRetryCommittedText === undefined
        ? state
        : { ...state, streamRetryCommittedText: undefined };

    default:
      return state;
  }
}

export type TuiStore = {
  getState: () => TuiState;
  dispatch: (action: TuiAction) => void;
  subscribe: (listener: () => void) => () => void;
};

/** Headless store adapter over the same reducer used by the Ink UI. */
export function createTuiStore(initialState: TuiState): TuiStore {
  let current = initialState;
  const listeners = new Set<() => void>();
  return {
    getState: () => current,
    dispatch: (action) => {
      const next = tuiReducer(current, action);
      if (next === current) return;
      current = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
