// `LOOP_EVENT` projection for the Ink session state.
//
// Split out of `state.ts`: 19 event kinds shared a single 458-line switch case
// inside `tuiReducer`, which made the reducer impossible to scan. The function
// is a pure projection — same state plus same event always yields the same next
// state — and returns `state` unchanged when an event has nothing to apply, so
// React can skip the re-render.
//
// Helpers it shares with the main reducer (prune/append/tool-message updates)
// stay in `../state.ts` and are imported here to avoid duplicating them.

import type { LoopEvent } from "../../loop.ts";
import { computeCommitBoundary } from "../stream-commit.ts";
import { compactText } from "../text-utils.ts";
import { isTodoRevisionNewer, TODO_WRITE_TOOL_NAME } from "../../todo.ts";
import { MODE_REQUEST_TOOL_NAME } from "../../tools/mode-request.ts";
import { isAskUserToolName } from "../../communication/ask-user.ts";
import {
  appendStreamingParts,
  appendStreamingPreview,
  offloadTranscript,
  pruneTranscriptAndDictionaries,
  resultContent,
  resultPreview,
  taskDuration,
  todoSpinnerMessage,
  toolLabel,
  toolPaths,
  updateToolMessage,
  type ChatMessage,
  type ToolCardState,
  type ToolState,
  type TuiState,
  type WorkflowStep
} from "../state.ts";

export function reduceLoopEvent(
  state: TuiState,
  event: LoopEvent,
  /** Re-dispatch hook: some loop events are projected onto another action. */
  reducer: (state: TuiState, action: import("../state.ts").TuiAction) => TuiState,
): TuiState {
    switch (event.type) {
      case "todo_updated":
        if (!isTodoRevisionNewer(state.todoRevision, event.revision)) return state;
        return {
          ...state,
          todos: event.todos,
          todoItems: event.todos,
          todoRevision: event.revision,
          status: "Todos updated",
          spinnerMessage: todoSpinnerMessage(event.todos),
        };

      case "assistant_delta": {
        const answer = event.kind === "answer" ? event.text : "";
        const reasoning = event.kind === "reasoning" ? event.text : "";
        return {
          ...state,
          streamingText: appendStreamingPreview(state.streamingText, answer),
          streamingReasoning: appendStreamingPreview(state.streamingReasoning, reasoning),
          streamingTextParts: appendStreamingParts(state.streamingTextParts, answer || undefined),
          streamingReasoningParts: appendStreamingParts(state.streamingReasoningParts, reasoning || undefined),
          lastStreamAt: Date.now(),
          status: "Responding…",
        };
      }

      case "assistant_deltas": {
        // Coalesced by TurnEventBuffer.flush(): at most one reasoning chunk and
        // one answer chunk per 80 ms window. Keep the hot preview bounded;
        // full chunks are joined only when the assistant message is finalized.
        const answer = event.answer ?? "";
        const reasoning = event.reasoning ?? "";
        return {
          ...state,
          streamingText: appendStreamingPreview(state.streamingText, answer),
          streamingReasoning: appendStreamingPreview(state.streamingReasoning, reasoning),
          streamingTextParts: appendStreamingParts(state.streamingTextParts, answer || undefined),
          streamingReasoningParts: appendStreamingParts(state.streamingReasoningParts, reasoning || undefined),
          lastStreamAt: Date.now(),
          status: "Responding…",
        };
      }

      case "assistant": {
        // Prefer streamed text; the final assistant event often has content=""
        const contentText = typeof event.message.content === "string"
          ? event.message.content
          : "";
        const streamedText = state.streamingTextParts.join("") || state.streamingText;
        const streamedReasoning = state.streamingReasoningParts.join("") || state.streamingReasoning;
        const text = contentText || streamedText;
        let lastUserIndex = -1;
        for (let index = state.messages.length - 1; index >= 0; index -= 1) {
          if (state.messages[index]?.kind === "user") {
            lastUserIndex = index;
            break;
          }
        }
        let previousAssistant: Extract<ChatMessage, { kind: "assistant" }> | undefined;
        for (let index = state.messages.length - 1; index > lastUserIndex; index -= 1) {
          const message = state.messages[index];
          if (message?.kind === "assistant") {
            previousAssistant = message;
            break;
          }
        }
        const previousReasoning = previousAssistant?.reasoning;
        const completedReasoning = (event.message.thinking ?? [])
          .map((part) => part.thinking)
          .filter((thinking) => thinking.trim().length > 0)
          .join("\n");
        const reasoning = completedReasoning || streamedReasoning || previousReasoning;
        const hasTools = (event.message.toolCalls?.length ?? 0) > 0;
        // Only skip if we genuinely have nothing to show
        if (!text && !reasoning && !hasTools) return {
          ...state,
          streamingText: "",
          streamingReasoning: "",
          streamingTextParts: [],
          streamingReasoningParts: [],
          // Keep streamRetryCommittedText: a pending retry seal still needs
          // the frozen-prefix baseline for dedup; it clears with the next
          // user turn or terminal event.
        };

        const isDuplicate = previousAssistant?.text === text
          && previousAssistant.reasoning === reasoning;
        const reasoningOnlyAssistant = previousAssistant?.text === ""
          && previousAssistant.reasoning !== undefined
          && Boolean(text);
        const removedAssistantIndex = reasoningOnlyAssistant
          ? previousAssistant
            ? state.messages.indexOf(previousAssistant)
            : -1
          : -1;
        const baseMessages = reasoningOnlyAssistant
          ? state.messages.filter((message) => message !== previousAssistant)
          : state.messages;
        
        const assistantMsg: ChatMessage = { kind: "assistant", text: text || "", ...(reasoning ? { reasoning } : {}) };
        const newMessages: ChatMessage[] = (text || reasoning) && !isDuplicate
          ? [...baseMessages, assistantMsg]
          : baseMessages;
        const remapMessageIndex = (index: number): number => {
          if (removedAssistantIndex < 0 || index < 0) return index;
          if (index === removedAssistantIndex) return newMessages.length - 1;
          return index > removedAssistantIndex ? index - 1 : index;
        };
        const expandedThinking = state.expandedThinking
          .map(remapMessageIndex)
          .sort((a, b) => a - b);
        const focusedMessageIndex = remapMessageIndex(state.focusedMessageIndex);
        // The fast prune path trusts the incrementally maintained index maps.
        // Removing a reasoning-only assistant message shifts every later
        // index, so remap them here instead of rebuilding from the transcript
        // on every assistant event.
        const remapIndexMap = (map: Readonly<Record<string, number>>): Record<string, number> => {
          if (removedAssistantIndex < 0) return map as Record<string, number>;
          const next: Record<string, number> = {};
          for (const [id, index] of Object.entries(map)) next[id] = remapMessageIndex(index);
          return next;
        };
        const remapDynamicChange = <T extends { index: number } | undefined>(change: T): T => {
          if (!change || removedAssistantIndex < 0) return change;
          return { ...change, index: remapMessageIndex(change.index) };
        };
        const usedTokens = event.usage?.totalTokens ?? state.usedTokens;
        // A usage payload with promptTokens === 0 carries no context
        // measurement; keep the previous reading instead of zeroing the
        // Context segment.
        const hasPromptUsage = event.usage?.promptTokens !== undefined && event.usage.promptTokens > 0;
        const contextTokens = hasPromptUsage ? event.usage!.promptTokens : state.contextTokens;
        // Calibration invariant: numerator and denominator in the status
        // line must come from the SAME turn's usage. When this usage carries
        // a prompt count but no cache fields (a cache-miss turn), the stale
        // numerator from the previous turn must be dropped instead of being
        // paired with the new denominator. A cache payload without a prompt
        // count cannot be paired either, so it is dropped rather than paired
        // with an older denominator.
        const hasCacheUsage = event.usage?.cacheReadTokens !== undefined || event.usage?.cacheWriteTokens !== undefined;
        const cacheReadTokens = hasPromptUsage
          ? event.usage?.cacheReadTokens
          : hasCacheUsage
            ? undefined
            : (event.usage?.cacheReadTokens ?? state.cacheReadTokens);
        const cacheWriteTokens = hasPromptUsage
          ? event.usage?.cacheWriteTokens
          : hasCacheUsage
            ? undefined
            : (event.usage?.cacheWriteTokens ?? state.cacheWriteTokens);
        const baseNext: TuiState = {
          ...state,
          messages: newMessages,
          expandedThinking,
          focusedMessageIndex,
          subagentIndexById: remapIndexMap(state.subagentIndexById),
          toolIndexById: remapIndexMap(state.toolIndexById),
          ...(removedAssistantIndex >= 0
            ? {
                subagentChange: remapDynamicChange(state.subagentChange),
                toolChange: remapDynamicChange(state.toolChange),
              }
            : {}),
          streamingText: "",
          streamingReasoning: "",
          streamingTextParts: [],
          streamingReasoningParts: [],
          // Do NOT clear streamRetryCommittedText here: in a pure-text turn
          // this assistant event seals the retried stream, and the seal
          // dedup needs the frozen-prefix baseline set by attempt_reset.
          // USER_MESSAGE / error / run_stopped / max_turns clear it.
          status: hasTools ? "Running tool…" : "Finalizing response…",
          // Track the frozen streaming prefix of the just-finalized message
          // so the document-layout frame can drop those rows when the
          // sealed prefix stops at an un-sealable entry (subagent card).
          // The retry baseline takes precedence: during a retried stream the
          // commit channel is suppressed, so only the frozen prefix was
          // ever committed.
          streamSealPending:
            (text || reasoning) && !isDuplicate
              ? {
                  message: assistantMsg as Extract<ChatMessage, { kind: "assistant" }>,
                  committedText:
                    state.streamRetryCommittedText ??
                    (state.streamingText.slice(0, computeCommitBoundary(state.streamingText)) || ""),
                }
              : state.streamSealPending,
          usedTokens,
          taskTokens: state.taskTokens + (event.usage?.totalTokens ?? 0),
          contextTokens,
          cacheReadTokens,
          cacheWriteTokens,
        };
        return pruneTranscriptAndDictionaries(baseNext);
      }

      case "error": {
        const isTruncated = /max_tokens|output reached|OutputTruncatedError/i.test(event.message);
        const errorText = isTruncated
          ? `${event.message}\n\n💡 Tip: Use /continue to resume the response, or switch to a model with higher max_tokens.`
          : event.message;
        const newMessages: ChatMessage[] = [...state.messages, { kind: "error", text: errorText }];
        const baseNext: TuiState = {
          ...state,
          busy: false,
          messages: newMessages,
          streamingText: "",
          streamingReasoning: "",
          streamingTextParts: [],
          streamingReasoningParts: [],
          streamRetryCommittedText: undefined,
          streamSealPending: undefined,
          turnStartedAt: undefined,
          lastStreamAt: undefined,
          pendingPermission: undefined,
          spinnerMessage: undefined,
          status: isTruncated ? "Output truncated" : "Request failed",
          taskStatus: "failed",
          taskDurationMs: taskDuration(state.taskStartedAt),
        };
        return pruneTranscriptAndDictionaries(baseNext);
      }

      case "attempt_reset":
        // A retried stream may reproduce the answer prefix that has already
        // been frozen into document-mode scrollback. Preserve that prefix
        // for seal dedup and stop incremental commits until sealing.
        return {
          ...state,
          streamingText: "",
          streamingReasoning: "",
          streamingTextParts: [],
          streamingReasoningParts: [],
          // An existing baseline already tracks everything frozen in the
          // scrollback (the commit effect is suppressed while it is set),
          // so a second truncation during the retried stream must keep it
          // rather than mix uncommitted re-streamed text into the dedup
          // baseline.
          streamRetryCommittedText: state.streamRetryCommittedText
            || state.streamingText.slice(0, computeCommitBoundary(state.streamingText))
            || undefined,
          lastStreamAt: undefined,
          status: event.reason === "stream_truncated"
            ? `Connection lost, retrying (${event.attempt})…`
            : `Incomplete reasoning, retrying (${event.attempt})…`,
        };

      case "retry_attempt":
        return {
          ...state,
          streamingText: "",
          streamingReasoning: "",
          streamingTextParts: [],
          streamingReasoningParts: [],
          streamRetryCommittedText: state.streamRetryCommittedText
            || state.streamingText.slice(0, computeCommitBoundary(state.streamingText))
            || undefined,
          lastStreamAt: undefined,
          status: event.errorType === "timeout"
            ? `Request timed out, retrying (${event.attempt}/${event.maxRetries})…`
            : `Request failed, retrying (${event.attempt}/${event.maxRetries})…`,
        };

      case "run_stopped":
      case "max_turns": {
        const details = event.type === "max_turns"
          ? "Run stopped by its safety cap."
          : event.details ?? event.message ?? `Run stopped: ${event.stopReason}.`;
        const usage = event.type === "run_stopped" ? event.budgetUsage : undefined;
        const consumption = usage
          ? `\nUsed: ${usage.tokensUsed} tokens · ${usage.toolCallsUsed} tool calls · ${usage.writeCallsUsed} writes · ${Math.ceil(usage.elapsedMs / 1000)}s.`
          : "";
        const newMessages: ChatMessage[] = [...state.messages, {
          kind: "notice", title: "Run paused",
          text: `${details}${consumption}\nUse /continue to resume with a new run budget, or submit new instructions.`,
        }];
        const baseNext: TuiState = {
          ...state,
          messages: newMessages,
          busy: false,
          taskStatus: "paused",
          taskDurationMs: taskDuration(state.taskStartedAt),
          streamingText: "",
          streamingReasoning: "",
          streamingTextParts: [],
          streamingReasoningParts: [],
          streamRetryCommittedText: undefined,
          streamSealPending: undefined,
          turnStartedAt: undefined,
          lastStreamAt: undefined,
          pendingPermission: undefined,
          spinnerMessage: undefined,
          status: "Paused · /continue to resume",
        };
        return pruneTranscriptAndDictionaries(baseNext);
      }

      case "context_compacted": {
        const compaction = {
          before: event.beforeTokens,
          after: event.afterTokens,
          reason: event.reason,
          // LoopEvent currently does not expose the model turn number. Keep
          // a stable ordinal until that event contract gains one.
          turn: state.contextCompactions.length + 1,
        };
        // Compaction already reduces the model context (`historyRef`) and the
        // persisted snapshot. Do NOT delete the visible transcript here — that
        // would re-break scrolling history. Only offload oldest entries from
        // memory past the (opt-in) threshold; the full canonical history stays
        // reachable for rewind/fork and for the user paging back.
        const messages = offloadTranscript(state.messages, state.transcriptOffloadThreshold);
        return {
          ...state,
          messages,
          contextTokens: event.afterTokens,
          // The old numerator is paired against a compacted context now; the
          // hit rate is meaningless until the next real usage arrives.
          cacheReadTokens: undefined,
          cacheWriteTokens: undefined,
          contextCompactions: [...state.contextCompactions, compaction],
          status: `Context compacted ${event.beforeTokens} → ${event.afterTokens} tokens`,
        };
      }

      case "plan_act_event":
        // Keep plan lifecycle events on the same reducer path regardless of
        // which agent-loop consumer dispatched them.
        return reducer(state, { type: "PLAN_ACT_EVENT", event: event.event });

      case "auto_subagent":
        return {
          ...state,
          status: event.executed
            ? `Auto subagent started (${event.profile}, score=${event.score})`
            : event.shouldDelegate
              ? `Subagent delegation suggested (${event.profile}, score=${event.score})`
              : `No auto delegation (score=${event.score})`,
        };

      case "coordinator_mode":
        return {
          ...state,
          status: event.active
            ? `Orchestration: ${event.profile} (exploration ${event.directExplorationUsed}/${event.maxDirectExploration})`
            : "Orchestration disabled",
        };

      case "thinking_policy":
        return {
          ...state,
          status: `Adaptive thinking: ${event.level} (${event.reasons.join(", ")})`,
        };

      case "tool_start": {
        if (event.call.name === TODO_WRITE_TOOL_NAME) {
          return { ...state, status: "Updating todos…", spinnerMessage: undefined };
        }
        if (isAskUserToolName(event.call.name)) {
          return { ...state };
        }
        const rawArgs = (event.call.arguments ?? {}) as Record<string, unknown>;
        const args = compactText(JSON.stringify(rawArgs), 120, "…");
        const startedAt = Date.now();
        const paths = toolPaths(rawArgs);
        const card: ChatMessage = {
          kind: "tool_call",
          id: event.call.id,
          name: event.call.name,
          args,
          rawArgs,
          status: "running",
          startedAt,
        };
        const sidebarCard: ToolCardState = {
          id: event.call.id,
          name: event.call.name,
          args,
          status: "running",
          startedAt,
        };
        const step: WorkflowStep = {
          id: event.call.id,
          label: toolLabel(event.call.name, rawArgs),
          status: "running",
        };
        const newMessages: ChatMessage[] = [...state.messages, card];
        const toolRevision = state.toolRevision + 1;
        const baseNext: TuiState = {
          ...state,
          messages: newMessages,
          toolById: { ...state.toolById, [event.call.id]: card },
          toolIndexById: { ...state.toolIndexById, [event.call.id]: newMessages.length - 1 },
          toolRevision,
          toolChange: { id: event.call.id, index: newMessages.length - 1, revision: toolRevision },
          activeToolId: event.call.id,
          steps: [...state.steps.filter((item) => item.id !== step.id), step],
          touchedFiles: [...state.touchedFiles, ...paths.filter((path) => !state.touchedFiles.includes(path))].slice(-50),
          toolCards: [...state.toolCards.filter((item) => item.id !== sidebarCard.id), sidebarCard],
          status: `${event.call.name}...`,
          spinnerMessage: undefined,
        };
        return pruneTranscriptAndDictionaries(baseNext);
      }

      case "tool_end": {
        if (event.call.name === TODO_WRITE_TOOL_NAME) {
          return {
            ...state,
            status: event.result.isError ? "Todo update failed" : "Todos updated",
          };
        }
        if (isAskUserToolName(event.call.name)) {
          return { ...state };
        }
        // The mode-request tool's own name contains "permission", which the
        // generic status translator maps to "Waiting for permission". Give it
        // dedicated wording so the status row does not claim a tool approval
        // is pending when only a mode switch is.
        if (event.call.name === MODE_REQUEST_TOOL_NAME) {
          const nextState = updateToolMessage(state, event.call.id, (message) => ({
            ...message,
            status: (event.result.isError ? "error" : "done") as ToolState,
            result: resultContent(event.result.content),
            durationMs: Date.now() - message.startedAt,
          }));
          return {
            ...nextState,
            toolCards: state.toolCards.map((card) => card.id === event.call.id
              ? { ...card, status: event.result.isError ? "error" : "done" } satisfies ToolCardState
              : card),
            status: event.result.isError
              ? "Mode request rejected"
              : state.pendingModeRequest
                ? `Mode switch requested: ${state.pendingModeRequest.mode}`
                : "Mode request recorded",
            spinnerMessage: undefined,
          };
        }
        if (event.call.name === "validate_workspace") {
          // This tool gets dedicated status wording, but it must still go
          // through the same completion bookkeeping as every other tool:
          // leaving the card "running" kept `activeToolId` set forever, so the
          // activity row showed "Running validate_workspace…" and kept
          // accumulating elapsed time long after the command finished.
          const now = Date.now();
          const transcriptResult = resultContent(event.result.content);
          const nextState = updateToolMessage(state, event.call.id, (message) => ({
            ...message,
            status: (event.result.isError ? "error" : "done") as ToolState,
            result: transcriptResult,
            durationMs: now - message.startedAt,
          }));
          return {
            ...nextState,
            toolCards: state.toolCards.map((card) => card.id === event.call.id
              ? {
                  ...card,
                  status: event.result.isError ? "error" : (event.result.partial ? "partial" : "done"),
                  preview: resultPreview(event.result.content) || undefined,
                  durationMs: card.startedAt ? Math.max(0, now - card.startedAt) : undefined,
                } satisfies ToolCardState
              : card),
            steps: state.steps.map((step) =>
              step.id === event.call.id
                ? { ...step, status: event.result.isError ? ("error" as const) : ("done" as const) }
                : step,
            ),
            status: event.result.isError ? "Post-edit verification failed, repairing" : "Post-edit verification passed",
            spinnerMessage: undefined,
          };
        }
        const now = Date.now();
        const result = resultPreview(event.result.content);
        const transcriptResult = resultContent(event.result.content);
        const nextState = updateToolMessage(state, event.call.id, (message) => ({
          ...message,
          status: (event.result.isError ? "error" : "done") as ToolState,
          result: transcriptResult,
          durationMs: now - message.startedAt,
        }));
        const updatedCards = state.toolCards.map((card) => {
          if (card.id !== event.call.id) return card;
          return {
            ...card,
            status: event.result.isError ? "error" : (event.result.partial ? "partial" : "done"),
            preview: result || undefined,
            durationMs: card.startedAt ? Math.max(0, now - card.startedAt) : undefined,
          } satisfies ToolCardState;
        });
        const updatedSteps = state.steps.map((step) =>
          step.id === event.call.id
            ? { ...step, status: event.result.isError ? ("error" as const) : ("done" as const) }
            : step,
        );
        return {
          ...nextState,
          steps: updatedSteps,
          toolCards: updatedCards,
          status: event.result.isError ? `${event.call.name} failed` : `${event.call.name} completed`,
          spinnerMessage: undefined,
        };
      }

      case "permission_required":
        return {
          ...state,
          pendingPermission: {
            requestId: event.request.id,
            sessionId: event.request.sessionId,
            tool: event.request.tool,
            arguments: event.request.arguments,
            risk: event.request.risk,
          },
          status: `Waiting for permission: ${event.request.tool} (${event.request.risk}) [A allow / D deny / Enter deny / Esc cancel]`,
        };

      case "permission_mode_requested":
        // The model only *asked*; the mode is unchanged until the user accepts.
        // Asking for the mode that is already active would show a card whose
        // only possible outcome is "nothing changes", so it never opens.
        if (state.permissionMode === event.mode) {
          return {
            ...state,
            status: `Already in ${event.mode} mode`,
          };
        }
        return {
          ...state,
          pendingModeRequest: { mode: event.mode, reason: event.reason },
          status: `Mode switch requested: ${event.mode}`,
        };

      case "user_question":
        // The model asked and ended its turn. Options get a cursor so the
        // panel can render a selection; free-form questions wait for the
        // normal prompt input instead.
        return {
          ...state,
          busy: false,
          pendingQuestion: {
            question: event.question,
            ...(event.title ? { title: event.title } : {}),
            ...(event.options ? { options: event.options } : {}),
            ...(event.recommended ? { recommended: event.recommended } : {}),
            ...(event.actions ? { actions: event.actions } : {}),
            ...(event.multiSelect ? { multiSelect: true } : {}),
            ...(event.reason ? { reason: event.reason } : {}),
            ...(event.workflow ? { workflow: event.workflow } : {}),
            // Start on the model's first recommendation so Enter accepts the
            // suggested answer, while every option and Other stay reachable.
            cursor: event.recommended?.[0] ?? 0,
            selected: [],
          },
          status: event.options?.length ? "Answer the question: ↑/↓ select, Enter confirm" : "Answer the question in the prompt",
        };

      case "aborted":
        return {
          ...state,
          busy: false,
          streamingText: "",
          streamingReasoning: "",
          streamingTextParts: [],
          streamingReasoningParts: [],
          streamRetryCommittedText: undefined,
          streamSealPending: undefined,
          turnStartedAt: undefined,
          lastStreamAt: undefined,
          pendingPermission: undefined,
          pendingModeRequest: undefined,
          spinnerMessage: undefined,
          status: "Aborted",
          taskStatus: "cancelled",
          taskDurationMs: taskDuration(state.taskStartedAt),
        };

      case "done": {
        const baseNext: TuiState = {
          ...state,
          busy: false,
          streamingText: "",
          streamingReasoning: "",
          streamingTextParts: [],
          streamingReasoningParts: [],
          streamRetryCommittedText: undefined,
          streamSealPending: undefined,
          turnStartedAt: undefined,
          lastStreamAt: undefined,
          pendingPermission: undefined,
          spinnerMessage: undefined,
          // A mode request outlives the turn on purpose: the model asks, ends
          // its turn, and the card must stay until the user answers A/D. A
          // pending question does too — `ask_user` ends the turn by design, so
          // the card and its status hint survive here until it is answered.
          status: state.pendingModeRequest
            ? `Mode switch requested: ${state.pendingModeRequest.mode}`
            : state.pendingQuestion
              ? (state.pendingQuestion.options?.length
                  ? "Answer the question: ↑/↓ select, Enter confirm"
                  : "Answer the question in the prompt")
              : "Ready",
          taskStatus: state.taskStatus === "failed" || state.taskStatus === "cancelled" ? state.taskStatus : "completed",
          taskDurationMs: taskDuration(state.taskStartedAt),
        };
        return pruneTranscriptAndDictionaries(baseNext);
      }

      default:
        return state;
    }
}
