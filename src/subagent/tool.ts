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
 * - Each subagent has its own `maxTurns` budget.
 * - The parent's `AbortSignal` is propagated so the whole tree can be
 *   cancelled.
 * - Optional `timeout` aborts long-running subagents.
 */

import { randomUUID } from "node:crypto";
import { contentAsString } from "../content.ts";
import { LlmTimeoutError, switchLlmModel, type LlmConfig } from "../llm/index.ts";
import {
  MaxTurnsExceededError,
  runAgentLoop,
  RunStoppedError,
  type AgentRuntimeRef,
  type GlobalBudgetState,
  type LoopEvent,
} from "../loop.ts";
import { resolveToolProvider, type Tool, type ToolExecutionOptions, type ToolProvider } from "../tools/types.ts";
import { resolveToolCapabilities } from "../runtime/tool-types.ts";
import type {
  SubagentArgs,
  SubagentBatchArgs,
  SubagentCost,
  SubagentErrorKind,
  SubagentProfile,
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

// ─── Constants ───────────────────────────────────────────────────────────────

const DEFAULT_MAX_TURNS = 8;
const DEFAULT_MAX_DEPTH = 3;
const DEFAULT_SUBAGENT_AWAIT_BUDGET_MS = 10 * 60_000;
const MAX_SUBAGENT_AWAIT_BUDGET_MS = 2_147_483_647;
const SUBAGENT_TOOL_NAME = "subagent";
const SUBAGENT_TOOL_NAMES = new Set(["subagent", "subagent_batch", "subagent_tasks", "subagent_output", "subagent_wait", "subagent_kill"]);

function modelReferenceMatchesConfig(reference: string, config: LlmConfig): boolean {
  const normalizedReference = reference.trim().toLowerCase();
  const normalizedModelId = config.model.trim().toLowerCase();
  if (!normalizedReference || !normalizedModelId) return false;
  const normalizedProvider = config.provider.trim().toLowerCase();
  return normalizedReference === normalizedModelId
    || normalizedReference === `${normalizedProvider}/${normalizedModelId}`;
}

/**
 * Session-level tools a child agent must never receive.
 *
 * `request_permission_mode` asks the *human* to change the session policy. A
 * subagent has no client to render that card, and a child silently widening
 * its parent's permissions would defeat plan mode.
 */
const SESSION_ONLY_TOOL_NAMES = new Set(["request_permission_mode"]);
const MAX_PARTIAL_TOOL_SNIPPETS = 4;
const MAX_PARTIAL_TOOL_CHARS = 400;

function resolveSubagentAwaitBudgetMs(configured?: number): number {
  if (configured !== undefined) {
    return Math.min(MAX_SUBAGENT_AWAIT_BUDGET_MS, Math.max(0, configured));
  }
  const configuredValue = process.env.MINI_AGENT_SUBAGENT_AWAIT_BUDGET_MS?.trim();
  if (configuredValue === "0") return 0;
  const environmentValue = Number(configuredValue);
  return Number.isSafeInteger(environmentValue) && environmentValue > 0
    ? Math.min(MAX_SUBAGENT_AWAIT_BUDGET_MS, environmentValue)
    : DEFAULT_SUBAGENT_AWAIT_BUDGET_MS;
}

const DEFAULT_SUBAGENT_SYSTEM_PROMPT = [
  "You are a focused sub-agent. Complete the given task precisely and return a clear, concise result.",
  "Do not ask follow-up questions — work with the information provided.",
  "When you have finished the task, respond with your final answer as plain text.",
  "Important: always end with a non-empty text answer. Tool calls alone are not enough.",
].join("\n");

type ExtractedAnswer = {
  text: string;
  /** True when we had to synthesize/fallback instead of a clean final assistant answer. */
  partial: boolean;
  source: "assistant" | "tool_results" | "none";
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

function resolveProfile(
  name: string | undefined,
  profiles: SubagentProfile[],
): SubagentProfile | undefined {
  if (!name) return undefined;
  return profiles.find((p) => p.name === name);
}

function buildChildTools(
  parentTools: ToolProvider,
  allowedNames: string[] | undefined,
  /**
   * Whether to allow the `subagent` tool itself in the child.
   * Default: false (prevents infinite recursion).
   */
  allowRecursion: boolean,
  readOnly = false,
): Tool[] {
  const all = resolveToolProvider(parentTools);
  let filtered = all;

  if (allowedNames && allowedNames.length > 0) {
    const nameSet = new Set(allowedNames);
    filtered = all.filter((t) => nameSet.has(t.name));
  }

  if (!allowRecursion) {
    filtered = filtered.filter((t) => !SUBAGENT_TOOL_NAMES.has(t.name));
  }

  // Session policy belongs to the parent's human, never to a child agent.
  filtered = filtered.filter((t) => !SESSION_ONLY_TOOL_NAMES.has(t.name));

  if (readOnly) {
    const blockedNames = new Set([
      "bash", "write", "edit", "patch", "mkdir", "copy", "move", "delete",
      "document_edit", "apply_edits", "git_checkpoint", "git_undo", "git_branch_isolate",
    ]);
    filtered = filtered.filter((tool) => {
      if (blockedNames.has(tool.name)) return false;
      // Remote tools are not assumed read-only unless they explicitly declare it.
      if (tool.source?.kind === "mcp" && tool.capabilities?.writeWorkspace !== false) return false;
      const capabilities = resolveToolCapabilities(tool);
      return !capabilities.writeWorkspace
        && !capabilities.destructive
        && !capabilities.executeProcess
        && !capabilities.network
        && !capabilities.externalData
        && capabilities.readWorkspace;
    });
  }

  return filtered;
}

/**
 * Extract the best available answer from a completed (or partial) message list.
 * Prefers the last non-empty assistant text; falls back to recent tool outputs
 * so maxTurns / empty-final-answer cases still return usable progress.
 */
function extractBestAnswer(messages: AgentMessage[]): ExtractedAnswer {
  // Prefer the latest non-empty assistant text, not merely the last assistant
  // message (which may be a tool-call-only turn with empty content).
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role !== "assistant") continue;
    const text = contentAsString(msg.content).trim();
    if (text.length > 0) {
      return { text, partial: false, source: "assistant" };
    }
  }

  const toolSnippets: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role !== "tool") continue;
    const toolMsg = msg as ToolResultMessage;
    const body = contentAsString(toolMsg.content).trim();
    if (!body) continue;
    const clipped =
      body.length > MAX_PARTIAL_TOOL_CHARS
        ? `${body.slice(0, MAX_PARTIAL_TOOL_CHARS)}…`
        : body;
    const flag = toolMsg.isError ? "error" : "ok";
    toolSnippets.push(`- ${toolMsg.name} [${flag}]: ${clipped}`);
    if (toolSnippets.length >= MAX_PARTIAL_TOOL_SNIPPETS) break;
  }

  if (toolSnippets.length > 0) {
    return {
      text: [
        "No final assistant summary was produced. Recovered recent tool output:",
        ...toolSnippets.reverse(),
      ].join("\n"),
      partial: true,
      source: "tool_results",
    };
  }

  // Last resort: mention tool-call-only assistant turns so the parent knows work happened.
  const toolOnlyTurns = messages.filter(
    (msg): msg is AssistantMessage =>
      msg.role === "assistant" && Boolean(msg.toolCalls?.length),
  ).length;
  if (toolOnlyTurns > 0) {
    return {
      text: `Sub-agent made ${toolOnlyTurns} tool-calling turn(s) but produced no textual answer or tool output to recover.`,
      partial: true,
      source: "none",
    };
  }

  return { text: "", partial: true, source: "none" };
}

function countTurns(messages: AgentMessage[]): number {
  return messages.filter((message) => message.role === "assistant").length;
}

function classifySubagentError(error: unknown): SubagentErrorKind {
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : "";
  if (name === "AbortError" || /\babort(?:ed)?\b/i.test(message)) return "abort";
  if (name === "LlmTimeoutError" || /timed out|timeout/i.test(message)) return "timeout";
  if (/permission denied|plan mode|authorization|policy revision|sandbox policy/i.test(message)) return "permission";
  if (/context (?:window|length)|too many tokens|prompt is too long|token limit/i.test(message)) return "compaction";
  if (/budget|tokens? exhausted|cost budget/i.test(message)) return "budget";
  const numericStatus = (error as { status?: unknown })?.status;
  const numericCode = (error as { code?: unknown })?.code;
  if (numericStatus === 429 || numericCode === 429) return "rate_limit";
  if (/\b429\b|rate.?limit|too many requests|overloaded|quota exceeded/i.test(message)) {
    return "rate_limit";
  }
  if (/model .*not found|invalid model|thinking cannot be disabled|reasoning without a final answer/i.test(message)) return "model";
  return "api";
}

function partialMessagesFromError(error: unknown): AgentMessage[] | undefined {
  if (!error || typeof error !== "object") return undefined;
  const messages = (error as { messages?: unknown }).messages;
  return Array.isArray(messages) ? messages as AgentMessage[] : undefined;
}

function partialTextFromError(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const content = (error as { partialContent?: unknown }).partialContent;
  return typeof content === "string" && content.trim() ? content.trim() : undefined;
}

/**
 * Build runtime info for a resolved LLM config.
 * Tracks whether the model switch succeeded or fell back.
 */
function buildRuntimeInfo(
  llm: LlmConfig,
  requestedModel: string | undefined,
  switchSucceeded: boolean,
  thinkingMode: ThinkingMode,
): SubagentRuntimeInfo {
  return {
    model: llm.model,
    provider: llm.provider,
    baseUrl: llm.baseUrl,
    thinkingMode,
    thinkingLevel: llm.thinkingLevel,
    modelSwitchSucceeded: switchSucceeded,
    requestedModel,
  };
}

/**
 * Merge multiple abort signals into one native composite signal.
 *
 * Returns a signal that aborts when ANY of the input signals fires.
 */
function mergeAbortSignals(
  ...signals: (AbortSignal | undefined)[]
): { signal: AbortSignal; cleanup: () => void } {
  const active = [...new Set(
    signals.filter((signal): signal is AbortSignal => Boolean(signal)),
  )];
  if (active.length === 0) {
    return { signal: new AbortController().signal, cleanup: () => {} };
  }
  if (active.length === 1) return { signal: active[0]!, cleanup: () => {} };
  return { signal: AbortSignal.any(active), cleanup: () => {} };
}

// ─── Main factory ────────────────────────────────────────────────────────────

/**
 * Create the `subagent` {@link Tool} that spawns nested agent loops.
 *
 * The returned tool can be added to any agent's tool set.  It handles
 * profile resolution, tool filtering, depth limiting, event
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
    profiles = [],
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

  // Build the parameter schema dynamically to include available profile names.
  const profileEnum =
    profiles.length > 0
      ? profiles.map((p) => p.name)
      : undefined;

  const profileDescription = profiles.length > 0
    ? `Available profiles: ${profiles.map((p) => `"${p.name}" — ${p.description}`).join("; ")}.`
    : "No pre-defined profiles available. Use systemPrompt and tools for ad-hoc configuration.";

  return {
    name: SUBAGENT_TOOL_NAME,
    displayName: "Sub-Agent",
    description: [
      "Spawn a sub-agent to handle a focused sub-task independently.",
      taskRegistry
        ? "By default the sub-agent runs in the background and this tool returns a task ID; use subagent_tasks, subagent_output, subagent_wait, or subagent_kill to manage it. Set runInBackground=false to wait for the text result in this call. Use resumeFrom with the task ID and a new task prompt to continue a completed transcript."
        : "The sub-agent runs in its own context with its own tool set and returns a text result.",
      "Use this to delegate complex or independent pieces of work.",
      profileDescription,
    ].join(" "),
    annotations: {
      title: "Sub-Agent",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    parameters: buildSubagentParameters({
      profileEnum,
      profileDescription,
      defaultMaxTurns: DEFAULT_MAX_TURNS,
    }),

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
        args = { ...resumeRecord.args, ...args, task: resumeRecord.task };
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
        args = { ...resumeRecord.args, ...args, task: args.task };
      }
      const runInBackground = args.runInBackground ?? Boolean(taskRegistry);
      if (runInBackground && !taskRegistry) {
        return { content: "runInBackground requires sub-agent task management to be configured.", isError: true };
      }
      const invocationId = workerTaskId ?? resumeRecord?.taskId ?? args.taskId ?? (taskRegistry ? createSubagentTaskId() : randomUUID());
      const depth = currentDepth + 1;

      // ── Resolve configuration ───────────────────────────────────
      const profile = resolveProfile(args.profile, profiles);
      const baseSystemPrompt =
        profile?.systemPrompt ?? args.systemPrompt ?? DEFAULT_SUBAGENT_SYSTEM_PROMPT;
      // Keep static system prompt prefix first for prompt cache matching
      const systemPrompt = args.sharedContext
        ? `${baseSystemPrompt}

[Shared context from parent agent]
${args.sharedContext}
[End shared context]`
        : baseSystemPrompt;
      const allowedTools = profile?.allowedTools ?? args.tools;
      const maxTurns = args.maxTurns ?? profile?.maxTurns ?? DEFAULT_MAX_TURNS;
      // Resolve timeout: profile.timeout > constructor timeout
      const timeout = profile?.timeout ?? constructorTimeout;

      // ── Thinking mode & escalation: args > profile > parent > default ──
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
      const inheritedParentHistory = !resumeRecord && args.inheritContextHistory
        ? parentRuntime?.history ?? getParentHistory?.()
        : undefined;
      const effectiveThinkingMode: ThinkingMode =
        args.thinkingMode ?? profile?.thinkingMode ?? effectiveParentThinkingMode ?? "fixed";
      const effectiveMaxEscalations =
        args.maxThinkingEscalations ?? profile?.maxThinkingEscalations ?? effectiveParentMaxEscalations ?? 2;

      // Track whether the model switch actually succeeded.
      let llm: LlmConfig = profile?.llm ?? effectiveParentLlm;
      let modelSwitchSucceeded = true;

      // Per-role resolution: explicit model > session role > profile > global role > parent.
      const sessionRoleLlmOverride = args.profile ? sessionRoleLlmConfigs[args.profile] : undefined;
      const globalRoleLlmOverride = args.profile ? roleLlmConfigs[args.profile] : undefined;
      if (!args.model && sessionRoleLlmOverride) {
        llm = sessionRoleLlmOverride;
      } else if (!args.model && profile?.llm) {
        llm = profile.llm;
      } else if (!args.model && globalRoleLlmOverride) {
        llm = globalRoleLlmOverride;
      }
      if (args.model) {
        try {
          // A model hint can repeat the current model either qualified or bare.
          // Keep the full active config in that case so private gateways and
          // profile-owned credentials are not replaced by catalog defaults.
          llm = modelReferenceMatchesConfig(args.model, llm)
            ? llm
            : switchLlmModel(effectiveParentLlm, args.model);
        } catch (error) {
          // Explicit model override failed — return isError instead of
          // silently falling back to the profile or parent model.
          return {
            content: `model "${args.model}" not found or invalid: ${error instanceof Error ? error.message : String(error)}`,
            isError: true,
          };
        }
      } else if (resumeRecord?.runtime?.model && !profile?.llm && !sessionRoleLlmOverride && !globalRoleLlmOverride) {
        try {
          llm = switchLlmModel(effectiveParentLlm, resumeRecord.runtime.model);
        } catch {
          // Keep the current parent model if the saved model is no longer available.
        }
      }

      const effectiveTokenBudget = args.tokenBudget ?? profile?.tokenBudget;
      const effectiveCostBudget = profile?.costBudget;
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
      const childTools = buildChildTools(parentTools, allowedTools, false, profile?.readOnly === true);
      // Leaf children (read-only, or already at max depth) cannot spawn sub-agents,
      // so they get no sub-agent management tools either. Every tool schema is resent each turn.
      const canSpawnChildren = depth < maxDepth && profile?.readOnly !== true;
      if (taskRegistry && canSpawnChildren) {
        for (const tool of createSubagentTaskTools(taskRegistry)) {
          if (!childTools.some((existing) => existing.name === tool.name)) childTools.push(tool);
        }
      }
      const childRuntimeRef: AgentRuntimeRef = globalBudgetState
        ? { globalBudgetState }
        : {};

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
          profiles,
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
          task: args.task,
          ...(args.profile ? { profile: args.profile } : {}),
          args,
          status: effectiveRunInBackground && launchBackgroundTask ? "queued" : "running",
          runInBackground: effectiveRunInBackground,
          ...(resumeRecord?.workerPid ? { workerPid: resumeRecord.workerPid } : {}),
          ...(resumeRecord?.workerOptions ? { workerOptions: resumeRecord.workerOptions } : {}),
          ...(args.isolation ? { isolation: args.isolation } : {}),
          ...(isolatedWorktree ? { worktreePath: isolatedWorktree.worktreePath, worktreeBranch: isolatedWorktree.worktreeBranch } : {}),
          createdAt: resumeRecord?.createdAt ?? now,
          startedAt: now,
          ...(resumeRecord?.messages ? { messages: resumeRecord.messages } : {}),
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
        task: args.task,
        profile: args.profile,
        depth,
        runtime: runtimeInfo,
      });

      if (effectiveRunInBackground && launchBackgroundTask) {
        onSubagentEvent?.({
          type: "subagent_backgrounded",
          id: invocationId,
          task: args.task,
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
          task: args.task,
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
          task: args.task,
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
      let hitMaxTurns = false;

      try {
        finalMessages = await runAgentLoop(args.task, {
          llm,
          tools: childTools,
          systemPrompt,
          maxTurns,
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
          ...(resumeRecord?.messages ? { initialMessages: resumeRecord.messages } : {}),
          ...(resumeRecord?.messages?.length && (
            workerTaskId || (resumeRecord.status === "interrupted" && resumeRecord.task === args.task)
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
                throw new Error(`Sub-agent token budget exceeded (${effectiveTokenBudget}).`);
              }

              if (effectiveCostBudget !== undefined) {
                const { estimatedCost } = getBreakdownAndCost();
                if (estimatedCost && estimatedCost.total > effectiveCostBudget) {
                  throw new Error(
                    `Sub-agent cost budget exceeded ($${estimatedCost.total.toFixed(6)} > $${effectiveCostBudget}).`,
                  );
                }
              }

              options.checkGlobalBudget?.(globalBudgetState?.used ?? accumulatedTokens);
            }

            // Capture notable errors for subagent_end reporting
            if (event.type === "error") {
              errors.push({ message: event.message, kind: "api" });
            }
            if (event.type === "max_turns") {
              hitMaxTurns = true;
              errors.push({
                message: `maxTurns exceeded (${event.maxTurns})`,
                kind: "max_turns",
              });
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
        // maxTurns is partial success when we already have messages/progress.
        if (err instanceof MaxTurnsExceededError || (err instanceof Error && err.name === "MaxTurnsExceededError")) {
          hitMaxTurns = true;
          finalMessages = err instanceof MaxTurnsExceededError
            ? err.messages
            : ((err as { messages?: AgentMessage[] }).messages ?? []);
          if (!errors.some((item) => item.kind === "max_turns")) {
            errors.push({
              message: err instanceof Error ? err.message : String(err),
              kind: "max_turns",
            });
          }
        } else if (err instanceof RunStoppedError || (err instanceof Error && err.name === "RunStoppedError")) {
          // Bounded loop stop (safety cap / run budgets / block boundary):
          // the error carries the partial history, so recover it the same
          // way as maxTurns instead of hard-failing. The parent can adopt
          // the findings, retry with a bigger budget, or continue the run.
          const stopped = err as RunStoppedError;
          hitMaxTurns = true;
          finalMessages = stopped.messages ?? [];
          const stopKind: SubagentErrorKind =
            stopped.stopReason === "budget_exhausted" ? "budget"
            : stopped.stopReason === "cancelled" ? "abort"
            : stopped.stopReason === "context_exhausted" ? "compaction"
            : "max_turns";
          if (!errors.some((item) => item.kind === stopKind)) {
            errors.push({ message: stopped.message, kind: stopKind });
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

      // ── Extract best available result (including partial progress) ─
      const extracted = extractBestAnswer(finalMessages ?? []);
      const turns = countTurns(finalMessages ?? []);
      const partial = extracted.partial || hitMaxTurns;
      // Partial progress is still useful to the parent; only hard-fail when
      // we truly recovered nothing.
      success = extracted.text.length > 0 && !partial;

      const { tokenBreakdown, estimatedCost } = getBreakdownAndCost();
      await taskRegistry?.finish(invocationId, {
        status: childController.signal.aborted ? "cancelled" : extracted.text ? "completed" : "failed",
        result: extracted.text,
        isError: !extracted.text,
        partial: partial || undefined,
        error: extracted.text ? undefined : "Sub-agent completed without a recoverable final answer.",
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
          content: hitMaxTurns
            ? `Sub-agent stopped after maxTurns=${maxTurns} without recoverable progress. Narrow the task or raise maxTurns.`
            : "Sub-agent completed but produced no final answer.",
          isError: true,
        };
      }

      const prefix = hitMaxTurns
        ? `[Partial: maxTurns=${maxTurns}] `
        : extracted.partial
          ? "[Partial] "
          : "";

      const isolationNote = isolatedWorktree
        ? subagentWorktreeHint(isolatedWorktree.worktreePath, isolatedWorktree.worktreeBranch)
        : worktreeNote
          ? `\n\n${worktreeNote}`
          : "";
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
