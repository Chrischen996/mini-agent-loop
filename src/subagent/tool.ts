/**
 * Subagent tool — allows the parent agent to spawn a nested agent loop.
 *
 * The tool is registered as `subagent` in the parent's tool set.  When
 * the LLM calls it, a fresh agent loop runs with the specified task,
 * system prompt, and tool subset.  The final assistant text is returned
 * to the parent as the tool result.
 *
 * Key safety measures:
 * - `maxDepth` caps nesting (default 3).
 * - The subagent tool is excluded from the child tool set by default to
 *   prevent runaway recursion.
 * - Child agents have no fixed turn cap; they exit on a final answer,
 *   cancellation, hook stop, error, or an explicit budget.
 * - The parent's `AbortSignal` is propagated so the whole tree can be
 *   cancelled.
 * - Optional `timeout` aborts long-running subagents.
 */

import { randomUUID } from "node:crypto";
import { LlmTimeoutError, switchLlmModel, type LlmConfig } from "../llm/index.ts";
import {
  runAgentLoop,
  RunStoppedError,
  type AgentRuntimeRef,
  type GlobalBudgetState,
  type LoopEvent,
} from "../loop.ts";
import type { Tool, ToolExecutionOptions } from "../tools/types.ts";
import type {
  SubagentArgs,
  SubagentBatchArgs,
  SubagentCost,
  SubagentErrorKind,
  SubagentRuntimeInfo,
  SubagentTokenBreakdown,
  SubagentToolOptions,
} from "./types.ts";
import { calculateSubagentCost } from "./cost.ts";
import { createSubagentTaskId, type SubagentTaskRecord } from "./task-registry.ts";
import { checkLaunchBudgets } from "./tool-launch.ts";
import { buildSubagentParameters } from "./tool-schemas.ts";
import { createSubagentTaskTools } from "./task-tools.ts";
import { createSubagentBatchToolImpl } from "./batch-tool.ts";
import { resolveSharedGlobalBudgetState } from "./tool-runtime.ts";
import { resolveSubagentWorktree, subagentWorktreeHint } from "./worktree.ts";
import type { ThinkingMode } from "../thinking-policy.ts";
import type { AgentMessage, AssistantMessage, ToolResultMessage } from "../types.ts";
import {
  DEFAULT_MAX_DEPTH,
  DEFAULT_SUBAGENT_SYSTEM_PROMPT,
  SUBAGENT_TOOL_NAME,
  buildChildTools,
  buildRuntimeInfo,
  classifySubagentError,
  classifySubagentStopReason,
  countTurns,
  extractBestAnswer,
  mergeAbortSignals,
  modelReferenceMatchesConfig,
  partialMessagesFromError,
  partialTextFromError,
  resolveAgentPath,
  resolveSubagentAwaitBudgetMs,
  sanitizeForkHistory,
  validateTaskName,
} from "./tool-helpers.ts";

// ─── Main factory ────────────────────────────────────────────────────────────

/**
 * Create the `subagent` {@link Tool} that spawns nested agent loops.
 *
 * The returned tool can be added to any agent's tool set.  It handles
 * dynamic task-name validation, tool filtering, depth limiting, event
 * propagation, abort signal forwarding, timeout, and token tracking.
 */
export function createSubagentTool(options: SubagentToolOptions): Tool<SubagentArgs> {
  const {
    parentLlm,
    parentTools,
    taskRegistry,
    launchBackgroundTask,
    workerTaskId,
    subagentAwaitBudgetMs: configuredAwaitBudgetMs,
    preprocessors = [],
    signal,
    maxDepth = DEFAULT_MAX_DEPTH,
    currentDepth = 0,
    onSubagentEvent,
    chat: injectedChat,
    permissionMode,
    permissionTurn,
    getPermissionTurn,
    getBackgroundPermissionTurn,
    getPermissionMode,
    authorizeTool,
    timeout: constructorTimeout,
    thinkingMode: parentThinkingMode,
    maxThinkingEscalations: parentMaxEscalations,
    getParentHistory,
    parentRuntime,
    runtimeContext,
    toolExecutionBroker,
    onToolExecutionAudit,
    globalConcurrencyLimit,
    roleLlmConfigs = {},
    sessionRoleLlmConfigs = {},
    worktreeBaseDir,
    worktreeSourceCwd,
    sessionConcurrencyLimit,
  } = options;
  const foregroundAwaitBudgetMs = resolveSubagentAwaitBudgetMs(configuredAwaitBudgetMs);
  const configuredGlobalBudgetState = resolveSharedGlobalBudgetState(options);
  const resolveGlobalBudgetState = (): GlobalBudgetState | undefined =>
    options.parentRuntime?.globalBudgetState ?? configuredGlobalBudgetState;

  return {
    name: SUBAGENT_TOOL_NAME,
    displayName: "Spawn Agent",
    description: [
      "Spawn a child agent dynamically with a model-chosen task_name and message.",
      "The child inherits the parent's tools and model configuration unless overridden; there are no pre-defined specialist profiles.",
      taskRegistry
        ? "By default the sub-agent runs in the background and this tool returns a task ID; use subagent_tasks, subagent_output, subagent_wait, or subagent_kill to manage it. Set runInBackground=false to wait for the text result in this call. Use resumeFrom with the task ID and a new task prompt to continue a completed transcript."
        : "The sub-agent runs in its own context with its own tool set and returns a text result.",
      "Use this to delegate complex or independent pieces of work.",
    ].join(" "),
    annotations: {
      title: "Spawn Agent",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    parameters: buildSubagentParameters(),

    execute: async (args: SubagentArgs, execSignal?: AbortSignal, execution?: ToolExecutionOptions): Promise<import("../tools/types.ts").ToolResult> => {
      // ── Depth check ─────────────────────────────────────────────
      if (currentDepth >= maxDepth) {
        return {
          content: `Sub-agent nesting depth limit reached (max ${maxDepth}). Cannot spawn further sub-agents. Please complete this task directly.`,
          isError: true,
        };
      }

      const ownerSessionId = execution?.sessionId ?? parentRuntime?.executionContext?.sessionId ?? runtimeContext?.sessionId;
      let resumeRecord: SubagentTaskRecord | undefined;
      if (workerTaskId) {
        if (!taskRegistry) {
          return { content: "Detached worker requires sub-agent task management.", isError: true };
        }
        resumeRecord = await taskRegistry.get(workerTaskId, ownerSessionId);
        if (!resumeRecord || resumeRecord.killed || (resumeRecord.status !== "queued" && resumeRecord.status !== "running")) {
          return { content: "Detached sub-agent task is missing or no longer active.", isError: true };
        }
        args = { ...resumeRecord.args, ...args, task: resumeRecord.task, message: resumeRecord.task };
      } else if (args.resumeFrom) {
        if (!taskRegistry) {
          return { content: "resumeFrom requires sub-agent task management to be configured.", isError: true };
        }
        resumeRecord = await taskRegistry.get(args.resumeFrom, ownerSessionId);
        if (!resumeRecord || !(resumeRecord.status === "completed" || resumeRecord.status === "interrupted")) {
          return { content: "resumeFrom must reference a completed or interrupted sub-agent task from this session.", isError: true };
        }
        if (resumeRecord.status === "completed" && !resumeRecord.messages?.length) {
          return { content: "This completed sub-agent task has no saved transcript to resume.", isError: true };
        }
        const resumeMessage = args.message ?? args.task;
        args = { ...resumeRecord.args, ...args, task: resumeMessage, message: resumeMessage };
      }
      const messageText = (args.message ?? args.task ?? "").trim();
      if (!messageText) {
        return { content: "message is required to spawn a sub-agent.", isError: true };
      }
      if (args.fork_turns !== undefined && args.fork_turns !== "all" && args.fork_turns !== "none") {
        return {
          content: `Invalid fork_turns "${String(args.fork_turns)}": use "all" or "none".`,
          isError: true,
        };
      }
      const fallbackResumeName = resumeRecord
        ? `agent_${resumeRecord.taskId.replace(/[^a-z0-9]/gi, "").slice(-8).toLowerCase()}`
        : undefined;
      const taskNameInput =
        resumeRecord?.taskName
        ?? args.task_name
        ?? (resumeRecord?.agentPath ? resumeRecord.agentPath.split("/").pop() : undefined)
        ?? fallbackResumeName;
      const taskNameError = validateTaskName(taskNameInput);
      if (taskNameError) return { content: taskNameError, isError: true };
      const taskName = taskNameInput!;
      const agentPath =
        resumeRecord?.agentPath
        ?? args.agentPath
        ?? resolveAgentPath(parentRuntime?.agentPath, taskName);
      const legacyProfile =
        typeof (args as { profile?: unknown }).profile === "string"
          ? (args as { profile?: string }).profile
          : resumeRecord?.profile;
      const agentType =
        args.agent_type
        ?? resumeRecord?.agentType
        ?? (legacyProfile?.trim() || undefined);
      const { profile: _legacyProfile, ...normalizedArgs } = args as SubagentArgs & { profile?: string };
      args = {
        ...normalizedArgs,
        message: messageText,
        task: messageText,
        task_name: taskName,
        agentPath,
        ...(agentType ? { agent_type: agentType } : {}),
      };

      const runInBackground = args.runInBackground ?? Boolean(taskRegistry);
      if (runInBackground && !taskRegistry) {
        return { content: "runInBackground requires sub-agent task management to be configured.", isError: true };
      }
      const invocationId = workerTaskId ?? resumeRecord?.taskId ?? args.taskId ?? (taskRegistry ? createSubagentTaskId() : randomUUID());
      const depth = currentDepth + 1;

      // ── Resolve configuration ───────────────────────────────────
      const baseSystemPrompt = args.systemPrompt ?? DEFAULT_SUBAGENT_SYSTEM_PROMPT;
      // Keep static system prompt prefix first for prompt cache matching
      const systemPrompt = args.sharedContext
        ? `${baseSystemPrompt}

[Shared context from parent agent]
${args.sharedContext}
[End shared context]`
        : baseSystemPrompt;
      const allowedTools = args.tools;
      const timeout = constructorTimeout;

      // ── Thinking mode & escalation: args > parent > default ──
      const effectiveParentLlm = parentRuntime?.llm ?? parentLlm;
      const effectiveParentThinkingMode = parentRuntime?.thinkingMode ?? parentThinkingMode;
      const effectiveParentMaxEscalations = parentRuntime?.maxThinkingEscalations ?? parentMaxEscalations;
      const effectiveContextPolicy = args.contextPolicy ?? parentRuntime?.context;
      const effectiveRuntimeContext = parentRuntime?.executionContext ?? runtimeContext;
      // ── Worktree isolation (Grok Build-style task isolation) ─────
      // A worktree-isolated child runs its tool calls inside a dedicated
      // git worktree so its edits do not touch the parent workspace until
      // the branch is merged. Resuming inherits the source task's actual
      // environment (reused/rehydrated worktree, or the original shared
      // workspace when the source had none); creation failures fall back
      // to the shared workspace instead of hard-failing.
      let isolatedWorktree: { worktreePath: string; worktreeBranch: string } | undefined;
      let worktreeNote: string | undefined;
      if (args.isolation === "worktree") {
        const sourceCwd = worktreeSourceCwd ?? effectiveRuntimeContext?.cwd ?? process.cwd();
        const resumeWorktree = resumeRecord?.worktreePath && resumeRecord.worktreeBranch
          ? { worktreePath: resumeRecord.worktreePath, worktreeBranch: resumeRecord.worktreeBranch }
          : undefined;
        if (resumeRecord) {
          if (resumeWorktree) {
            const outcome = await resolveSubagentWorktree({ sourceCwd, taskId: invocationId, worktreeBaseDir, resume: resumeWorktree });
            if (outcome.kind === "isolated") isolatedWorktree = outcome;
            else worktreeNote = outcome.reason;
          } else {
            // Grok Build semantics: a resumed source without a worktree keeps
            // its original shared workspace; the override is ignored.
            worktreeNote = "The resumed task had no isolated worktree; isolation is ignored and it continues in its original workspace.";
          }
        } else {
          const outcome = await resolveSubagentWorktree({ sourceCwd, taskId: invocationId, worktreeBaseDir });
          if (outcome.kind === "isolated") isolatedWorktree = outcome;
          else worktreeNote = outcome.reason;
        }
      }
      const childRuntimeContext = isolatedWorktree
        ? { ...effectiveRuntimeContext, cwd: isolatedWorktree.worktreePath }
        : effectiveRuntimeContext;
      const effectiveToolExecutionBroker = parentRuntime?.toolExecutionBroker ?? toolExecutionBroker;
      const effectiveAudit = parentRuntime?.onToolExecutionAudit ?? onToolExecutionAudit;
      const forkTurns = args.fork_turns ?? (args.inheritContextHistory === false ? "none" : "all");
      const initialWorkerRun = Boolean(workerTaskId)
        && resumeRecord?.taskId === workerTaskId
        && !resumeRecord?.messages?.length;
      const forkSource = (initialWorkerRun ? resumeRecord?.forkedHistory : undefined)
        ?? parentRuntime?.history
        ?? getParentHistory?.()
        ?? args._parentHistory;
      const inheritedParentHistory =
        (!resumeRecord || initialWorkerRun) && forkTurns === "all" && forkSource
          ? sanitizeForkHistory(structuredClone(forkSource))
          : undefined;
      const forkedHistoryForRecord = !resumeRecord || initialWorkerRun
        ? inheritedParentHistory
          ?? (resumeRecord?.forkedHistory
            ? sanitizeForkHistory(structuredClone(resumeRecord.forkedHistory))
            : undefined)
        : undefined;
      const resumedMessages = resumeRecord?.messages
        ? sanitizeForkHistory(structuredClone(resumeRecord.messages))
        : undefined;
      const effectiveThinkingMode: ThinkingMode =
        args.thinkingMode ?? effectiveParentThinkingMode ?? "fixed";
      const effectiveMaxEscalations =
        args.maxThinkingEscalations ?? effectiveParentMaxEscalations ?? 2;

      // Track whether the model switch actually succeeded.
      let llm: LlmConfig = effectiveParentLlm;
      let modelSwitchSucceeded = true;

      // Optional agent_type config layer: explicit model > session role > global role > parent.
      const sessionRoleLlmOverride = agentType ? sessionRoleLlmConfigs[agentType] : undefined;
      const globalRoleLlmOverride = agentType ? roleLlmConfigs[agentType] : undefined;
      if (!args.model) llm = sessionRoleLlmOverride ?? globalRoleLlmOverride ?? llm;
      if (args.model) {
        try {
          // A model hint can repeat the current model either qualified or bare.
          // Keep the full active config in that case so private gateways and
          // saved credentials are not replaced by catalog defaults.
          llm = modelReferenceMatchesConfig(args.model, llm)
            ? llm
            : switchLlmModel(effectiveParentLlm, args.model);
        } catch (error) {
          // Explicit model override failed — return isError instead of
          // silently falling back to the parent model.
          return {
            content: `model "${args.model}" not found or invalid: ${error instanceof Error ? error.message : String(error)}`,
            isError: true,
          };
        }
      } else if (resumeRecord?.runtime?.model && !sessionRoleLlmOverride && !globalRoleLlmOverride) {
        try {
          llm = switchLlmModel(effectiveParentLlm, resumeRecord.runtime.model);
        } catch {
          // Keep the current parent model if the saved model is no longer available.
        }
      }

      const effectiveTokenBudget = args.tokenBudget;
      if (effectiveTokenBudget !== undefined && effectiveTokenBudget <= 0) {
        return {
          content: `Sub-agent token budget exhausted (${effectiveTokenBudget}).`,
          isError: true,
        };
      }

      const globalBudgetState = resolveGlobalBudgetState();
      const budgetRejection = await checkLaunchBudgets(globalBudgetState, args);
      if (budgetRejection) return budgetRejection;

      const backgroundPermissionTurn = getBackgroundPermissionTurn?.();
      const childPermissionTurn = backgroundPermissionTurn ?? getPermissionTurn?.() ?? permissionTurn;
      const childPermissionMode = childPermissionTurn?.mode ?? permissionMode;
      const childController = new AbortController();
      const effectiveRunInBackground = runInBackground;
      let isBackgrounded = effectiveRunInBackground;

      // Build runtime info for observability events
      const runtimeInfo = buildRuntimeInfo(
        llm,
        args.model,
        modelSwitchSucceeded,
        effectiveThinkingMode,
      );

      // ── Build child tool set ────────────────────────────────────
      const childTools = buildChildTools(parentTools, allowedTools, false);
      const canSpawnChildren = depth < maxDepth;
      if (taskRegistry && canSpawnChildren) {
        for (const tool of createSubagentTaskTools(taskRegistry)) {
          if (!childTools.some((existing) => existing.name === tool.name)) childTools.push(tool);
        }
      }
      const childRuntimeRef: AgentRuntimeRef = {
        agentPath,
        ...(globalBudgetState ? { globalBudgetState } : {}),
      };

      // If the child is allowed to spawn sub-agents itself (depth < maxDepth),
      // add a nested subagent tool with incremented depth.
      if (canSpawnChildren) {
        // Nested spawns source their worktrees from the original repository
        // (Grok Build-style reparenting), not from an intermediate worktree.
        const nestedWorktreeSourceCwd =
          worktreeSourceCwd ?? (isolatedWorktree ? effectiveRuntimeContext?.cwd : undefined);
        const nestedSubagentTool = createSubagentTool({
          parentLlm: llm,
          parentTools: childTools,
          taskRegistry,
          launchBackgroundTask,
          preprocessors,
          signal: childController.signal,
          maxDepth,
          currentDepth: depth,
          onSubagentEvent,
          chat: injectedChat,
          permissionMode: childPermissionMode,
          permissionTurn: childPermissionTurn,
          getPermissionTurn: () => childPermissionTurn,
          getBackgroundPermissionTurn,
          getPermissionMode,
          authorizeTool,
          timeout,
          thinkingMode: effectiveThinkingMode,
          maxThinkingEscalations: effectiveMaxEscalations,
          parentRuntime: childRuntimeRef,
          runtimeContext: childRuntimeContext,
          toolExecutionBroker: effectiveToolExecutionBroker,
          onToolExecutionAudit: effectiveAudit,
          globalBudgetState,
          globalConcurrencyLimit,
          sessionConcurrencyLimit,
          roleLlmConfigs,
          sessionRoleLlmConfigs,
          checkGlobalBudget: options.checkGlobalBudget,
          ...(worktreeBaseDir ? { worktreeBaseDir } : {}),
          ...(nestedWorktreeSourceCwd ? { worktreeSourceCwd: nestedWorktreeSourceCwd } : {}),
        });
        childTools.push(nestedSubagentTool as Tool);
      }

      if (taskRegistry) {
        const now = new Date().toISOString();
        await taskRegistry.start({
          taskId: invocationId,
          ...(ownerSessionId ? { ownerSessionId } : {}),
          task: messageText,
          taskName,
          agentPath,
          ...(agentType ? { agentType } : {}),
          ...(forkedHistoryForRecord ? { forkedHistory: forkedHistoryForRecord } : {}),
          args,
          status: effectiveRunInBackground && launchBackgroundTask ? "queued" : "running",
          runInBackground: effectiveRunInBackground,
          ...(resumeRecord?.workerPid ? { workerPid: resumeRecord.workerPid } : {}),
          ...(resumeRecord?.workerOptions ? { workerOptions: resumeRecord.workerOptions } : {}),
          ...(args.isolation ? { isolation: args.isolation } : {}),
          ...(isolatedWorktree ? { worktreePath: isolatedWorktree.worktreePath, worktreeBranch: isolatedWorktree.worktreeBranch } : {}),
          createdAt: resumeRecord?.createdAt ?? now,
          startedAt: now,
          ...(resumedMessages ? { messages: resumedMessages } : {}),
          runtime: runtimeInfo,
          killed: false,
          blockWaited: false,
          completionConsumed: false,
          wakeDelivered: false,
        }, childController);
      }

      // ── Emit start event (with runtime info) ────────────────────
      onSubagentEvent?.({
        type: "subagent_start",
        id: invocationId,
        task: messageText,
        taskName,
        agentPath,
        ...(agentType ? { agentType } : {}),
        depth,
        runtime: runtimeInfo,
      });

      if (effectiveRunInBackground && launchBackgroundTask) {
        onSubagentEvent?.({
          type: "subagent_backgrounded",
          id: invocationId,
          task: messageText,
          depth,
          ownerSessionId,
        });
        try {
          await launchBackgroundTask({ taskId: invocationId, ownerSessionId, args });
          await taskRegistry?.detach(invocationId);
          return { content: `Started sub-agent task ${invocationId} in the background. Use subagent_output or subagent_wait to retrieve its result.` };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await taskRegistry?.finish(invocationId, {
            status: "failed",
            result: message,
            isError: true,
            error: `Could not start detached worker: ${message}`,
            messages: [],
            runtime: runtimeInfo,
          });
          onSubagentEvent?.({
            type: "subagent_end",
            id: invocationId,
            result: message,
            success: false,
            depth,
            turns: 0,
            totalTokens: 0,
            runtime: runtimeInfo,
            errors: [{ message, kind: "api" }],
            autoDelegationInherited: false,
            ...(isolatedWorktree
              ? { worktreePath: isolatedWorktree.worktreePath, worktreeBranch: isolatedWorktree.worktreeBranch }
              : {}),
          });
          return { content: `Could not start detached sub-agent worker: ${message}`, isError: true };
        }
      }

      // Background children are detached from the parent turn's cancellation.
      const parentSignals = mergeAbortSignals(execSignal, signal);
      let resolveDetached!: () => void;
      const detachedPromise = new Promise<void>((resolve) => { resolveDetached = resolve; });
      const markBackgrounded = (): boolean => {
        if (isBackgrounded) return false;
        isBackgrounded = true;
        onSubagentEvent?.({
          type: "subagent_backgrounded",
          id: invocationId,
          task: messageText,
          depth,
          ownerSessionId,
        });
        return true;
      };
      const onParentAbort = () => {
        if (isBackgrounded) return;
        if (parentSignals.signal.reason === "send_now" && backgroundPermissionTurn) {
          if (markBackgrounded()) void taskRegistry?.markBackground(invocationId);
          resolveDetached();
          return;
        }
        if (!childController.signal.aborted) childController.abort(parentSignals.signal.reason);
      };
      if (parentSignals.signal.aborted) onParentAbort();
      else parentSignals.signal.addEventListener("abort", onParentAbort, { once: true });

      // ── Timeout support ─────────────────────────────────────────
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      let timeoutController: AbortController | undefined;
      if (timeout && timeout > 0) {
        timeoutController = new AbortController();
        timeoutId = setTimeout(() => timeoutController!.abort(new Error("Sub-agent timeout exceeded")), timeout);
      }
      const merged = mergeAbortSignals(childController.signal, timeoutController?.signal);

      let releaseConcurrencySlot = async (): Promise<void> => undefined;
      if (taskRegistry && globalBudgetState?.scopeId && globalConcurrencyLimit && globalConcurrencyLimit > 0) {
        try {
          await taskRegistry.acquireGlobalConcurrencySlot(globalBudgetState.scopeId, invocationId, globalConcurrencyLimit, merged.signal);
          releaseConcurrencySlot = () => taskRegistry!.releaseGlobalConcurrencySlot(globalBudgetState!.scopeId!, invocationId);
        } catch (error) {
          if (timeoutId !== undefined) clearTimeout(timeoutId);
          merged.cleanup();
          parentSignals.signal.removeEventListener("abort", onParentAbort);
          parentSignals.cleanup();
          backgroundPermissionTurn?.close();
          const message = error instanceof Error ? error.message : String(error);
          await taskRegistry.finish(invocationId, {
            status: childController.signal.aborted ? "cancelled" : "failed",
            result: message,
            isError: true,
            error: message,
            messages: resumeRecord?.messages ?? [],
            runtime: runtimeInfo,
          });
          return { content: message, isError: true };
        }
      }

      // Per-session admission (Grok Build coordinator, session scope): the
      // owning session's own subagents share this cap across processes, so
      // one busy conversation cannot starve its queued spawns while other
      // sessions stay idle. No owner session or cap → skip (queue-admission
      // only makes sense with a durable session key).
      let releaseSessionSlot = async (): Promise<void> => undefined;
      if (taskRegistry && ownerSessionId && sessionConcurrencyLimit && sessionConcurrencyLimit > 0) {
        try {
          await taskRegistry.acquireSessionConcurrencySlot(ownerSessionId, invocationId, sessionConcurrencyLimit, merged.signal);
          releaseSessionSlot = () => taskRegistry!.releaseSessionConcurrencySlot(ownerSessionId, invocationId);
        } catch (error) {
          if (timeoutId !== undefined) clearTimeout(timeoutId);
          merged.cleanup();
          parentSignals.signal.removeEventListener("abort", onParentAbort);
          parentSignals.cleanup();
          backgroundPermissionTurn?.close();
          const message = error instanceof Error ? error.message : String(error);
          await taskRegistry.finish(invocationId, {
            status: childController.signal.aborted ? "cancelled" : "failed",
            result: message,
            isError: true,
            error: message,
            messages: resumeRecord?.messages ?? [],
            runtime: runtimeInfo,
          });
          return { content: message, isError: true };
        }
      }

      if (effectiveRunInBackground) {
        onSubagentEvent?.({
          type: "subagent_backgrounded",
          id: invocationId,
          task: messageText,
          depth,
          ownerSessionId,
        });
      }

      // ── Token & cost tracking ────────────────────────────────────
      let accumulatedTokens = 0;
      let accumulatedPromptTokens = 0;
      let accumulatedInputTokens = 0;
      let accumulatedCompletionTokens = 0;
      let accumulatedCacheReadTokens = 0;
      let accumulatedCacheWriteTokens = 0;

      const getBreakdownAndCost = (): {
        tokenBreakdown?: SubagentTokenBreakdown;
        estimatedCost?: SubagentCost;
      } => {
        if (accumulatedTokens <= 0) return {};
        const tokenBreakdown: SubagentTokenBreakdown = {
          promptTokens: accumulatedPromptTokens,
          inputTokens: accumulatedInputTokens,
          completionTokens: accumulatedCompletionTokens,
          totalTokens: accumulatedTokens,
          ...(accumulatedCacheReadTokens > 0 ? { cacheReadTokens: accumulatedCacheReadTokens } : {}),
          ...(accumulatedCacheWriteTokens > 0 ? { cacheWriteTokens: accumulatedCacheWriteTokens } : {}),
        };
        const estimatedCost = calculateSubagentCost(llm, tokenBreakdown);
        return { tokenBreakdown, estimatedCost };
      };

      type ErrorKind = SubagentErrorKind;
      const errors: Array<{ message: string; kind: ErrorKind }> = [];
      const emittedWarnings = new Set<80 | 90 | 100>();

      // ── Run the nested loop ─────────────────────────────────────
      const runPromise = (async (): Promise<import("../tools/types.ts").ToolResult> => {
      let finalMessages: AgentMessage[] = [];
      let success = true;
      let stoppedEarly = false;
      let stopOutcome: ReturnType<typeof classifySubagentStopReason> | undefined;
      let stopMessage: string | undefined;
      let abortedBySignal = false;

      try {
        finalMessages = await runAgentLoop(messageText, {
          llm,
          tools: childTools,
          systemPrompt,
          signal: merged.signal,
          ...(taskRegistry ? { getPendingUserMessages: () => taskRegistry.takeInputMessages(invocationId) } : {}),
          preprocessors,
          permissionMode: childPermissionMode,
          permissionTurn: childPermissionTurn,
          authorizeTool,
          ...(injectedChat ? { chat: injectedChat } : {}),
          // ── Pass through thinking mode & escalation ─────────────
          thinkingMode: effectiveThinkingMode,
          maxThinkingEscalations: effectiveMaxEscalations,
          // ── Pass through context policy if provided ─────────────
          ...(effectiveContextPolicy ? { context: effectiveContextPolicy } : {}),
          ...(childRuntimeContext ? { runtimeContext: childRuntimeContext } : {}),
          ...(effectiveToolExecutionBroker ? { toolExecutionBroker: effectiveToolExecutionBroker } : {}),
          ...(effectiveAudit ? { onToolExecutionAudit: effectiveAudit } : {}),
          ...(resumedMessages ? { initialMessages: resumedMessages } : {}),
          ...(resumedMessages?.length && (
            workerTaskId || (resumeRecord?.status === "interrupted" && resumeRecord.task === messageText)
          ) ? { isContinuation: true } : {}),
          ...(taskRegistry ? {
            onCheckpoint: async (checkpoint: import("../loop.ts").CheckpointContext) => {
              await taskRegistry.checkpoint(invocationId, checkpoint.messages);
            },
          } : {}),
          // ── Pass through explicit skill names, otherwise inherit parent ──
          ...(() => {
            const inheritedSkillNames = args.skillNames?.length
              ? args.skillNames
              : parentRuntime?.skillNames;
            return inheritedSkillNames && inheritedSkillNames.length > 0
              ? { skillNames: inheritedSkillNames }
              : {};
          })(),
          // ── Inherit parent history when requested ───────────────
          ...(inheritedParentHistory ? { _parentHistory: inheritedParentHistory } : {}),
          runtimeRef: childRuntimeRef,
          onEvent: (event: LoopEvent) => {
            if (event.type === "aborted") abortedBySignal = true;
            // Accumulate token usage from assistant events
            if (event.type === "assistant" && event.usage) {
              const delta = event.usage.totalTokens;
              accumulatedTokens += delta;
              accumulatedPromptTokens += event.usage.promptTokens ?? 0;
              accumulatedInputTokens += event.usage.inputTokens ?? 0;
              accumulatedCompletionTokens += event.usage.completionTokens ?? 0;
              accumulatedCacheReadTokens += event.usage.cacheReadTokens ?? 0;
              accumulatedCacheWriteTokens += event.usage.cacheWriteTokens ?? 0;

              // Budget warning thresholds (emit once per threshold)
              const budgetLimit = effectiveTokenBudget ?? globalBudgetState?.limit;
              if (budgetLimit && budgetLimit > 0) {
                const pct = Math.floor((accumulatedTokens / budgetLimit) * 100);
                const thresholds: Array<80 | 90 | 100> = [80, 90, 100];
                for (const t of thresholds) {
                  if (pct >= t && !emittedWarnings.has(t)) {
                    emittedWarnings.add(t);
                    onSubagentEvent?.({
                      type: "budget_warning",
                      id: invocationId,
                      used: accumulatedTokens,
                      limit: budgetLimit,
                      percentage: t,
                      depth,
                    });
                  }
                }
              }

              if (effectiveTokenBudget !== undefined && accumulatedTokens > effectiveTokenBudget) {
                throw new RunStoppedError(
                  [...(childRuntimeRef.history ?? [])],
                  "budget_exhausted",
                  `Sub-agent token budget exceeded (${effectiveTokenBudget}); partial progress was preserved.`,
                );
              }

              options.checkGlobalBudget?.(globalBudgetState?.used ?? accumulatedTokens);
            }

            // Capture notable errors for subagent_end reporting
            if (event.type === "error") {
              errors.push({ message: event.message, kind: "api" });
            }

            onSubagentEvent?.({
              type: "subagent_event",
              id: invocationId,
              inner: event,
              depth,
            });
          },
        });
      } catch (err) {
        if (err instanceof RunStoppedError || (err instanceof Error && err.name === "RunStoppedError")) {
          // Budget, hook, or cancellation stop: preserve partial history so
          // the parent can adopt findings, adjust the budget, or continue.
          const stopped = err as RunStoppedError;
          stoppedEarly = true;
          success = false;
          finalMessages = stopped.messages ?? [];
          const outcome = classifySubagentStopReason(stopped.stopReason);
          stopOutcome = outcome;
          stopMessage = stopped.message;
          if (!errors.some((item) => item.kind === outcome.kind)) {
            errors.push({ message: stopped.message, kind: outcome.kind });
          }
        } else {
          success = false;
          const errorMessage =
            err instanceof Error ? err.message : String(err);

          // Classify the error kind
          const timeoutError = err instanceof LlmTimeoutError ? err : undefined;
          const isTimeout = timeoutController?.signal.aborted === true || timeoutError !== undefined;

          const errorKind: SubagentErrorKind = isTimeout ? "timeout" : classifySubagentError(err);
          const timeoutPhase = timeoutError?.phase ? ` (${timeoutError.phase})` : "";
          const timeoutMessage = `Sub-agent timed out${timeoutPhase} after ${timeout}ms. Consider increasing the timeout or simplifying the task.`;
          errors.push({
            message: isTimeout ? timeoutMessage : errorMessage,
            kind: errorKind,
          });

          // Provider failures can happen after useful tool work. Preserve the
          // partial history carried by typed loop errors so the parent can
          // decide whether to continue, retry, or use the recovered findings.
          const partialMessages = timeoutError?.messages ?? partialMessagesFromError(err) ?? childRuntimeRef.history;
          if (partialMessages) finalMessages = partialMessages;
          const extracted = extractBestAnswer(finalMessages);
          const partialContent = extracted.text || partialTextFromError(err);
          const partialResult = isTimeout && partialContent ? `[Partial] ${partialContent}` : partialContent;

          const { tokenBreakdown, estimatedCost } = getBreakdownAndCost();
          if (isBackgrounded) await taskRegistry?.markBackground(invocationId);
          await taskRegistry?.finish(invocationId, {
            status: childController.signal.aborted ? "cancelled" : "failed",
            result: partialContent ?? "",
            isError: true,
            error: isTimeout ? timeoutMessage : errorMessage,
            messages: finalMessages,
            runtime: runtimeInfo,
          });
          onSubagentEvent?.({
            type: "subagent_end",
            id: invocationId,
            result: partialContent ?? "",
            success: false,
            depth,
            turns: countTurns(finalMessages),
            totalTokens: accumulatedTokens,
            tokenBreakdown,
            estimatedCost,
            runtime: runtimeInfo,
            errors,
            autoDelegationInherited: false, // auto-delegation is deliberately not inherited
            ...(isolatedWorktree
              ? { worktreePath: isolatedWorktree.worktreePath, worktreeBranch: isolatedWorktree.worktreeBranch }
              : {}),
          });

          return {
            content: [
              isTimeout ? timeoutMessage : `Sub-agent failed (${errorKind}): ${errorMessage}`,
              isTimeout
                ? (partialResult || "No partial progress was recovered.")
                : (partialContent ? `Recovered partial progress:\n${partialContent}` : "No partial progress was recovered."),
            ].filter(Boolean).join("\n\n"),
            isError: true,
          };
        }
      }

      // ── Post-run timeout check ───────────────────────────────────
      // The timeout may have fired during runAgentLoop but not thrown
      // (e.g. when the injected chat completes before the timeout). Check
      // here to report it as a timeout error.
      if (timeoutController?.signal.aborted === true && !success) {
        // Already handled in catch above
      } else if (timeoutController?.signal.aborted === true) {
        // Timeout fired but runAgentLoop returned normally — treat as timeout
        const recovered = extractBestAnswer(finalMessages ?? []).text.trim();
        const partialResult = recovered ? `[Partial] ${recovered}` : "";
        const timeoutMessage = `Sub-agent timed out after ${timeout}ms. Consider increasing the timeout or simplifying the task.`;
        const { tokenBreakdown, estimatedCost } = getBreakdownAndCost();
        if (isBackgrounded) await taskRegistry?.markBackground(invocationId);
        await taskRegistry?.finish(invocationId, {
          status: "failed",
          result: partialResult,
          isError: true,
          error: timeoutMessage,
          partial: Boolean(recovered),
          messages: finalMessages ?? [],
          runtime: runtimeInfo,
        });
        onSubagentEvent?.({
          type: "subagent_end",
          id: invocationId,
          result: partialResult,
          success: false,
          depth,
          turns: countTurns(finalMessages ?? []),
          totalTokens: accumulatedTokens,
          tokenBreakdown,
          estimatedCost,
          runtime: runtimeInfo,
          errors: [{ message: timeoutMessage, kind: "timeout" }],
          autoDelegationInherited: false,
          ...(isolatedWorktree
            ? { worktreePath: isolatedWorktree.worktreePath, worktreeBranch: isolatedWorktree.worktreeBranch }
            : {}),
        });
        return {
          content: recovered ? `${partialResult}\n\n${timeoutMessage}` : timeoutMessage,
          isError: true,
        };
      }

      if (!stoppedEarly && abortedBySignal) {
        stoppedEarly = true;
        success = false;
        stopOutcome = classifySubagentStopReason("cancelled");
        stopMessage = "Sub-agent was cancelled before producing a final answer.";
        if (!errors.some((item) => item.kind === stopOutcome!.kind)) {
          errors.push({ message: stopMessage, kind: stopOutcome.kind });
        }
      }

      // ── Extract best available result (including partial progress) ─
      const extracted = extractBestAnswer(finalMessages ?? []);
      const turns = countTurns(finalMessages ?? []);
      const partial = extracted.partial || stoppedEarly;
      success = !stoppedEarly && extracted.text.length > 0 && !partial;
      const isolationNote = isolatedWorktree
        ? subagentWorktreeHint(isolatedWorktree.worktreePath, isolatedWorktree.worktreeBranch)
        : worktreeNote
          ? `\n\n${worktreeNote}`
          : "";
      const terminalStatus = stoppedEarly
        ? stopOutcome?.status ?? "failed"
        : childController.signal.aborted
          ? "cancelled"
          : extracted.text
            ? "completed"
            : "failed";
      const terminalError = stoppedEarly
        ? stopMessage
        : extracted.text
          ? undefined
          : "Sub-agent completed without a recoverable final answer.";

      const { tokenBreakdown, estimatedCost } = getBreakdownAndCost();
      await taskRegistry?.finish(invocationId, {
        status: terminalStatus,
        result: extracted.text,
        isError: stoppedEarly || !extracted.text,
        partial: partial || undefined,
        error: terminalError,
        messages: finalMessages ?? [],
        runtime: runtimeInfo,
      });
      onSubagentEvent?.({
        type: "subagent_end",
        id: invocationId,
        result: extracted.text,
        success,
        partial: partial || undefined,
        depth,
        turns,
        totalTokens: accumulatedTokens,
        tokenBreakdown,
        estimatedCost,
        runtime: runtimeInfo,
        errors: errors.length > 0 ? errors : undefined,
        autoDelegationInherited: false,
        ...(isolatedWorktree
          ? { worktreePath: isolatedWorktree.worktreePath, worktreeBranch: isolatedWorktree.worktreeBranch }
          : {}),
      });

      if (!extracted.text) {
        return {
          content: stoppedEarly
            ? `Sub-agent stopped (${stopOutcome?.label ?? "stopped"}) before producing a recoverable final answer: ${stopMessage ?? "No final answer was produced."}`
            : "Sub-agent completed but produced no final answer.",
          isError: true,
          ...(stoppedEarly ? { partial: true } : {}),
        };
      }

      if (stoppedEarly) {
        return {
          content: `[Partial: stopped early] ${extracted.text}${isolationNote}\n\nSub-agent stopped (${stopOutcome?.label ?? "stopped"}): ${stopMessage ?? "No final answer was produced."}`,
          isError: true,
          partial: true,
        };
      }
      const prefix = extracted.partial ? "[Partial] " : "";
      return { content: prefix + extracted.text + isolationNote, partial: partial || undefined };
      })().finally(async () => {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        merged.cleanup();
        parentSignals.signal.removeEventListener("abort", onParentAbort);
        parentSignals.cleanup();
        backgroundPermissionTurn?.close();
        await releaseConcurrencySlot();
        await releaseSessionSlot();
      });

      const completed = runPromise.then(
        (result) => ({ kind: "completed" as const, result }),
        (error: unknown) => ({ kind: "failed" as const, error }),
      );
      const reportBackgroundFailure = (completion: Awaited<typeof completed>): void => {
        if (completion.kind !== "failed") return;
        const message = completion.error instanceof Error ? completion.error.message : String(completion.error);
        void taskRegistry?.finish(invocationId, {
          status: "failed",
          result: message,
          isError: true,
          error: message,
          messages: childRuntimeRef.history ?? [],
          runtime: runtimeInfo,
        });
        onSubagentEvent?.({
          type: "subagent_end",
          id: invocationId,
          result: message,
          success: false,
          depth,
          turns: 0,
          totalTokens: accumulatedTokens,
          runtime: runtimeInfo,
          errors: [{ message, kind: "api" }],
          autoDelegationInherited: false,
          ...(isolatedWorktree
            ? { worktreePath: isolatedWorktree.worktreePath, worktreeBranch: isolatedWorktree.worktreeBranch }
            : {}),
        });
      };
      if (effectiveRunInBackground) {
        void completed.then(reportBackgroundFailure);
        return { content: `Started sub-agent task ${invocationId} in the background. Use subagent_output or subagent_wait to retrieve its result.` };
      }
      let awaitBudgetTimer: ReturnType<typeof setTimeout> | undefined;
      const awaitBudget = taskRegistry && foregroundAwaitBudgetMs > 0
        ? new Promise<{ kind: "background" }>((resolve) => {
            awaitBudgetTimer = setTimeout(() => resolve({ kind: "background" }), foregroundAwaitBudgetMs);
          })
        : new Promise<never>(() => {});
      const outcome = await Promise.race([
        completed,
        detachedPromise.then(() => ({ kind: "background" as const })),
        awaitBudget,
      ]);
      if (awaitBudgetTimer !== undefined) clearTimeout(awaitBudgetTimer);
      if (outcome.kind === "background") {
        if (markBackgrounded()) await taskRegistry?.markBackground(invocationId);
        void completed.then(reportBackgroundFailure);
        return { content: `Sub-agent ${invocationId} continues in the background; its result will be sent to the owning session when it finishes.` };
      }
      if (outcome.kind === "failed") throw outcome.error;
      return outcome.result;
    },
  };
}

// ─── Parallel batch tool ──────────────────────────────────────────────────────

export { allocateBatchTokenBudgets } from "./batch-tool.ts";

/** Preserve the public factory while keeping batch orchestration in its own module. */
export function createSubagentBatchTool(options: SubagentToolOptions): Tool<SubagentBatchArgs> {
  return createSubagentBatchToolImpl(options, createSubagentTool);
}
