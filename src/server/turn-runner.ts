import {
  RunStoppedError,
  runAgentTurn,
  type AgentBudgetUsage,
  type AgentRunPolicy,
  type AgentRuntimeRef,
  type AgentTurnOptions,
  type CheckpointContext,
  type LoopEvent,
  type StopReason,
} from "../loop.ts";
import type { AgentMessage } from "../types.ts";
import type { WebRunBudgetUsage, WebRunReason, WebRunState } from "../session-store.ts";
import type { ContinueBudgetMode } from "./run-policy.ts";

export type ServerTurnOptions = {
  loop: AgentTurnOptions;
  /** Persist the updated messages and runState. Calls are serialized. */
  persistCheckpoint: (messages: AgentMessage[], state: WebRunState) => Promise<void>;
  runId?: string;
  isResume?: boolean;
  startRunning?: boolean;
  runPolicy?: AgentRunPolicy;
  previousRunState?: WebRunState | null;
  budgetMode?: ContinueBudgetMode;
};

function usage(value?: WebRunBudgetUsage): AgentBudgetUsage {
  return {
    tokensUsed: value?.tokensUsed ?? 0,
    toolCallsUsed: value?.toolCallsUsed ?? 0,
    writeCallsUsed: value?.writeCallsUsed ?? 0,
    elapsedMs: value?.elapsedMs ?? 0,
  };
}

function stopReason(reason?: StopReason): WebRunReason | undefined {
  if (reason === "cancelled") return "user_stop";
  if (reason === "failed") return "model_error";
  if (!reason || reason === "completed") return undefined;
  return reason;
}

/**
 * Execute one server turn. The core loop owns all termination semantics
 * (final answer, waiting input, hooks, cancellation, errors, budgets); this
 * wrapper only mirrors checkpoints and usage into the persisted run state.
 */
export async function runServerAgentTurn(
  history: AgentMessage[],
  prompt: string,
  options: ServerTurnOptions,
): Promise<AgentMessage[]> {
  const {
    loop,
    persistCheckpoint,
    runId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    isResume = false,
    startRunning = false,
    runPolicy,
    previousRunState,
    budgetMode = "new",
  } = options;
  const initialUsage = usage(budgetMode === "remaining" ? previousRunState?.budgetUsage : undefined);
  const previousTotal = usage(previousRunState?.cumulativeBudgetUsage ?? previousRunState?.budgetUsage);
  const cumulativeBase = Object.fromEntries(Object.keys(previousTotal).map((key) => {
    const field = key as keyof AgentBudgetUsage;
    return [field, Math.max(0, previousTotal[field] - initialUsage[field])];
  })) as AgentBudgetUsage;
  let tokensUsed = initialUsage.tokensUsed;
  let toolCallsUsed = initialUsage.toolCallsUsed;
  let writeCallsUsed = initialUsage.writeCallsUsed;
  const startedAt = Date.now();
  const currentUsage = (): AgentBudgetUsage => ({
    tokensUsed,
    toolCallsUsed,
    writeCallsUsed,
    elapsedMs: initialUsage.elapsedMs + Date.now() - startedAt,
  });
  const cumulativeUsage = (current: AgentBudgetUsage): AgentBudgetUsage => ({
    tokensUsed: cumulativeBase.tokensUsed + current.tokensUsed,
    toolCallsUsed: cumulativeBase.toolCallsUsed + current.toolCallsUsed,
    writeCallsUsed: cumulativeBase.writeCallsUsed + current.writeCallsUsed,
    elapsedMs: cumulativeBase.elapsedMs + current.elapsedMs,
  });
  const writeToolNames = new Set([
    "write", "edit", "apply_edits", "delete", "mkdir", "copy", "move", "patch", "document_edit",
  ]);
  const runtimeRef: AgentRuntimeRef = loop.runtimeRef ?? {};
  let stepsUsed = 0;
  let checkpointRevision = previousRunState?.checkpointRevision ?? 0;
  let lastFingerprint = previousRunState?.lastFingerprint;
  let currentRunState: WebRunState | undefined;
  let persistenceFailed = false;

  const saveState = async (
    messages: AgentMessage[],
    status: WebRunState["status"],
    reason?: WebRunReason,
    extraSteps = 0,
    details?: string,
  ): Promise<void> => {
    const budgetUsage = currentUsage();
    const state: WebRunState = {
      runId,
      status,
      reason,
      details,
      stepsUsed: stepsUsed + extraSteps,
      budgetUsage,
      cumulativeBudgetUsage: cumulativeUsage(budgetUsage),
      budgetPolicy: runPolicy,
      budgetMode,
      lastFingerprint,
      checkpointRevision: ++checkpointRevision,
      savedAt: Date.now(),
    };
    if (persistenceFailed) throw new Error("Checkpoint persistence already failed");
    try {
      await persistCheckpoint(messages, state);
    } catch (error) {
      persistenceFailed = true;
      throw error;
    }
    currentRunState = state;
  };

  if (isResume || startRunning) await saveState(history, "running");

  let terminalEvent: Extract<LoopEvent, { type: "done" | "aborted" }> | undefined;
  let messages: AgentMessage[];
  try {
    messages = await runAgentTurn(history, prompt, {
      ...loop,
      runtimeRef,
      isContinuation: isResume,
      runPolicy,
      initialBudgetUsage: runPolicy ? initialUsage : undefined,
      onCheckpoint: async (ctx: CheckpointContext) => {
        if (ctx.turn !== undefined) stepsUsed = Math.max(stepsUsed, ctx.turn);
        if (ctx.lastFingerprint) lastFingerprint = ctx.lastFingerprint;
        let status: WebRunState["status"] = "running";
        let reason: WebRunReason | undefined;
        if (ctx.reason === "completed") status = "completed";
        else if (ctx.reason === "paused") {
          status = "paused";
          reason = stopReason(ctx.stopReason);
        } else if (ctx.reason === "interrupted") {
          status = "interrupted";
          reason = loop.signal?.aborted ? "user_stop" : "disconnected";
        } else if (ctx.reason === "failed") {
          status = "failed";
          reason = "model_error";
        }
        await saveState(ctx.messages, status, reason, 0, ctx.details);
      },
      onEvent: (event) => {
        if (event.type === "assistant") tokensUsed += event.usage?.totalTokens ?? 0;
        else if (event.type === "tool_start") {
          toolCallsUsed += 1;
          if (writeToolNames.has(event.call.name)) writeCallsUsed += 1;
        }
        if (event.type === "done" || event.type === "aborted") terminalEvent = event;
        else if (event.type === "run_stopped") {
          loop.onEvent?.({
            ...event,
            budgetUsage: usage(currentRunState?.budgetUsage),
            cumulativeBudgetUsage: usage(currentRunState?.cumulativeBudgetUsage),
            budgetPolicy: runPolicy,
          });
        } else {
          loop.onEvent?.(event);
        }
      },
    });
  } catch (error) {
    if (persistenceFailed) throw error;
    const partial = error instanceof RunStoppedError
      ? error.messages
      : runtimeRef.history ?? [...history];
    if (error instanceof RunStoppedError) {
      if (currentRunState?.status !== "paused") {
        await saveState(partial, "paused", stopReason(error.stopReason), 0, error.details);
      }
      throw error;
    }
    const aborted = [loop.permissionTurn?.signal, loop.signal].some((signal) => signal?.aborted);
    const status = aborted ? "interrupted" : "failed";
    if (currentRunState?.status !== status) {
      await saveState(partial, status, aborted ? "user_stop" : "model_error");
    }
    throw error;
  }

  const status = terminalEvent?.type === "aborted" ? "interrupted" : "completed";
  if (currentRunState?.status !== status) {
    await saveState(messages, status, status === "interrupted" ? "user_stop" : undefined);
  }
  if (terminalEvent) loop.onEvent?.(terminalEvent);
  return messages;
}
