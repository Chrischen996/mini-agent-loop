/**
 * Subagent type definitions.
 *
 * A subagent is an independent, nested agent loop that the parent agent
 * can spawn as a tool call.  It has its own system prompt, tool set,
 * message history, and turn budget — completely isolated from the parent
 * context.
 */

import type { AgentRuntimeRef, GlobalBudgetState, LoopEvent } from "../loop.ts";
import type { RuntimeExecutionContext } from "../runtime/policy-types.ts";
import type { ToolExecutionAuditEvent, ToolExecutionBroker } from "../runtime/tool-execution-broker.ts";
import type { ChatFn, LlmConfig } from "../llm/index.ts";
import type { ToolProvider } from "../tools/types.ts";
import type { MessagePreprocessor } from "../preprocessors/index.ts";
import type { PermissionMode, PermissionTurnContext } from "../permissions.ts";
import type { Tool } from "../tools/types.ts";
import type { ThinkingMode } from "../thinking-policy.ts";
import type { AgentMessage } from "../types.ts";
import type { SubagentTaskRegistry } from "./task-registry.ts";

// ─── Subagent configuration ─────────────────────────────────────────────────

/**
 * Static configuration for a named subagent profile.
 *
 * Profiles let the orchestrating agent pick a pre-defined specialist
 * (e.g. "researcher", "coder", "reviewer") instead of configuring
 * everything from scratch in every tool call.
 */
export type SubagentProfile = {
  /** Unique name the parent agent uses to reference this profile. */
  name: string;
  /** Human-readable description shown to the parent LLM. */
  description: string;
  /** System prompt for the subagent. */
  systemPrompt: string;
  /**
   * Tool names the subagent is allowed to use.
   * Omit to inherit all tools from the parent (minus `subagent` itself to
   * prevent infinite recursion unless explicitly allowed).
   */
  allowedTools?: string[];
  /** Max turns before the subagent is force-stopped.  Default: 5. */
  maxTurns?: number;
  /**
   * Timeout in milliseconds for the subagent execution.
   * When exceeded, the subagent is aborted and an error is returned.
   * Omit for no timeout (only maxTurns applies).
   */
  timeout?: number;
  /**
   * Optional separate LLM config for the subagent.
   * When omitted, inherits the parent's current LLM config.
   */
  llm?: LlmConfig;
  /**
   * Thinking mode for the subagent loop. Defaults to "fixed".
   * "adaptive" enables explainable effort escalation after tool failures.
   */
  thinkingMode?: ThinkingMode;
  /**
   * Maximum adaptive effort increases after tool or validation failures.
   * Default: 2. Only used when thinkingMode is "adaptive".
   */
  maxThinkingEscalations?: number;
  /** Optional token budget limit for this profile. */
  tokenBudget?: number;
  /** Optional cost budget limit (USD) for this profile. */
  costBudget?: number;
  /** Enforce a read-only tool boundary in addition to the prompt contract. */
  readOnly?: boolean;
};

// ─── Runtime options passed when creating the subagent tool ──────────────────

export type SubagentToolOptions = {
  /** LLM config the subagent inherits when no profile overrides it. */
  parentLlm: LlmConfig;
  /**
   * Timeout in milliseconds for subagent execution.
   * Profile-level timeout takes precedence when both are set.
   */
  timeout?: number;
  /**
   * Parent's thinking mode, inherited by child subagents that don't
   * explicitly override it via args or profile.
   */
  thinkingMode?: ThinkingMode;
  /**
   * Parent's max adaptive escalation count, inherited by child subagents
   * that don't explicitly override it via args or profile.
   */
  maxThinkingEscalations?: number;
  /**
   * Optional callback to retrieve the parent's current message history.
   * Used when the subagent args request `inheritContextHistory: true`.
   */
  getParentHistory?: () => import("../types.ts").AgentMessage[] | undefined;
  /**
   * Global token budget shared across all subagents (parent + children).
   * When set, each subagent checks against the budget before running.
   */
  globalTokenBudget?: number;
  /**
   * Global call budget shared across all subagents (parent + children):
   * the total number of subagent launches allowed before further launches
   * are rejected. Panels (batch waves) that cannot be covered by the
   * remaining call budget are rejected before any child launches
   * (Grok Build `agent_budget` semantics).
   */
  agentBudgetCalls?: number;
  /** Internal shared state used by nested subagents and batch siblings. */
  globalBudgetState?: GlobalBudgetState;
  /**
   * Callback to deduct tokens from the global budget and check limits.
   * Called with accumulated tokens after each assistant event.
   */
  checkGlobalBudget?: (tokens: number) => void;
  /**
   * Maximum concurrent subagents across all batches (global limit).
   * 0 or undefined means no global limit.
   */
  globalConcurrencyLimit?: number;
  /** Full tool set available to the parent; subagent picks a subset. */
  parentTools: ToolProvider;
  /** Shared task registry for background lifecycle and transcript recovery. */
  taskRegistry?: SubagentTaskRegistry;
  /** Start a detached worker for background tasks when the client supports it. */
  launchBackgroundTask?: (input: {
    taskId: string;
    ownerSessionId?: string;
    args: SubagentArgs;
  }) => Promise<void>;
  /** Start a detached worker that owns a persisted asynchronous batch job. */
  launchAsyncBatch?: (input: { jobId: string; ownerSessionId?: string; workerOptions?: Record<string, unknown> }) => Promise<void>;
  /** Job ID being executed by the current detached batch worker. */
  batchWorkerJobId?: string;
  /** CLI options persisted with async jobs for restart fidelity. */
  batchWorkerOptions?: Record<string, unknown>;
  /** Internal task ID executed by a detached worker process. */
  workerTaskId?: string;
  /** Max time a foreground subagent may block before continuing in the background. */
  subagentAwaitBudgetMs?: number;
  /** Pre-defined subagent profiles. */
  profiles?: SubagentProfile[];
  /**
   * Base directory for `isolation: "worktree"` subagents: dedicated git
   * worktrees are created under it (via the parent's GitWorkflow).
   * Default: `$MINI_AGENT_WORKTREE_DIR` or `~/.mini-agent/worktrees`.
   */
  worktreeBaseDir?: string;
  /**
   * Directory of the owning git repository that sources `isolation:
   * "worktree"` worktrees. Defaults to the parent's project cwd.
   */
  worktreeSourceCwd?: string;
  /**
   * Per-session subagent concurrency cap (Grok Build coordinator admission,
   * session scope): at most this many subagents of one owning session run
   * at a time across all processes; extra spawns wait for a free slot.
   * The global limit (MINI_AGENT_GLOBAL_CONCURRENCY_LIMIT) applies on top.
   */
  sessionConcurrencyLimit?: number;
  /** Preprocessors inherited by the subagent. */
  preprocessors?: MessagePreprocessor[];
  /** Cancellation signal propagated to the subagent. */
  signal?: AbortSignal;
  /**
   * Maximum nesting depth (number of subagent levels).
   * Prevents infinite recursion.  Default: 3.
   */
  maxDepth?: number;
  /** Current nesting depth.  Managed internally; callers leave at 0. */
  currentDepth?: number;
  /** Callback to propagate subagent events to the parent. */
  onSubagentEvent?: (event: SubagentEvent) => void;
  /** Inject a faux chat function for offline tests. */
  chat?: ChatFn;
  /** Permission mode inherited from the parent execution path. */
  permissionMode?: PermissionMode;
  /** Shared immutable permission snapshot for the current parent turn. */
  permissionTurn?: PermissionTurnContext;
  /** Resolve the current parent turn while the tool is reused across turns. */
  getPermissionTurn?: () => PermissionTurnContext | undefined;
  /** Create a same-policy permission turn that can outlive the parent turn. */
  getBackgroundPermissionTurn?: () => PermissionTurnContext;
  /** Mutable parent runtime updated by the shared agent loop. */
  parentRuntime?: AgentRuntimeRef;
  /** Runtime identity and policy propagated to child tool execution. */
  runtimeContext?: RuntimeExecutionContext;
  /** Shared tool execution broker for policy checks and auditing. */
  toolExecutionBroker?: ToolExecutionBroker;
  /** Audit sink propagated to child tool execution. */
  onToolExecutionAudit?: (event: ToolExecutionAuditEvent) => void;
  /** @deprecated Use permissionTurn/getPermissionTurn. */
  getPermissionMode?: () => PermissionMode;
  /** @deprecated Use permissionTurn/getPermissionTurn. */
  authorizeTool?: (tool: Tool, args: Record<string, unknown>, signal?: AbortSignal) => Promise<void>;
  /**
   * Per-role LlmConfig overrides resolved from the profile store.
   * Maps subagent role (profile name) to a full LlmConfig built from
   * the user's saved model profiles.
   * Takes lower priority than profile.llm and args.model.
   *
   * @example { researcher: llmConfigFromProfile, coder: llmConfigFromProfile }
   */
  roleLlmConfigs?: Record<string, import("../llm/index.ts").LlmConfig>;
  /** Conversation-specific role models override global bindings and profile defaults. */
  sessionRoleLlmConfigs?: Record<string, import("../llm/index.ts").LlmConfig>;
};

// ─── Tool call arguments (what the LLM sends) ───────────────────────────────

export type SubagentArgs = {
  /** Internal stable task ID supplied by a persisted batch job. */
  taskId?: string;
  /** Internal marker for a batch whose call slots were reserved atomically. */
  _callBudgetReserved?: boolean;
  /** The task / prompt to send to the subagent. */
  task: string;
  /** Return immediately with a task ID. Defaults to true when a registry is configured. */
  runInBackground?: boolean;
  /** Continue a completed subagent transcript under the same task ID. */
  resumeFrom?: string;
  /**
   * Name of a pre-defined profile to use.
   * When omitted, `systemPrompt` / `tools` / `maxTurns` can be set ad-hoc.
   */
  profile?: string;
  /** Ad-hoc system prompt (ignored when a profile is selected). */
  systemPrompt?: string;
  /** Ad-hoc tool whitelist (ignored when a profile is selected). */
  tools?: string[];
  /** Ad-hoc max turns (overrides profile default). */
  maxTurns?: number;
  /**
   * Model identifier for this subagent (e.g. "openai/gpt-4o-mini").
   * When set, overrides both profile.llm and parent LLM config.
   */
  model?: string;
  /**
   * Context string shared from the parent agent.
   * Prepended to the subagent's system prompt as background knowledge.
   */
  sharedContext?: string;
  /**
   * Thinking mode for the subagent loop. Overrides profile default.
   * "adaptive" enables explainable effort escalation after failures.
   */
  thinkingMode?: ThinkingMode;
  /**
   * Maximum adaptive effort increases after tool or validation failures.
   * Only meaningful when thinkingMode is "adaptive".
   */
  maxThinkingEscalations?: number;
  /**
   * Optional context compaction policy inherited from the parent.
   * Controls how messages are compressed for long-running sessions.
   */
  contextPolicy?: import("../context.ts").ContextManagerOptions;
  /**
   * Skill names to activate for this subagent loop.
   * Skills contribute system prompt fragments, tools, and preprocessors.
   */
  skillNames?: string[];
  /**
   * Whether to inherit the parent's message history (for session continuity).
   * Default: false — subagent starts with a fresh context.
   */
  inheritContextHistory?: boolean;
  /**
   * Filesystem isolation for this subagent: "none" (default, shared
   * workspace) or "worktree" (the child runs inside a dedicated Git
   * worktree, so its edits never touch the parent workspace until the
   * branch is merged). Ignored for nested subagents and when the child
   * has no git repository to base a worktree on; creation failures
   * fall back to the shared workspace instead of hard-failing.
   */
  isolation?: SubagentIsolationMode;
  /**
   * Optional parent message history to pass to the subagent when
   * `inheritContextHistory` is true. Used internally by the subagent tool.
   */
  _parentHistory?: AgentMessage[];
  /** Optional token budget limit for this specific subagent call. */
  tokenBudget?: number;
};

/**
 * Filesystem isolation modes for subagents (Grok Build-style task isolation).
 * "none" keeps the child in the parent workspace; "worktree" gives it a
 * dedicated git worktree whose branch can be reviewed and merged separately.
 */
export type SubagentIsolationMode = "none" | "worktree";

// ─── Parallel subagent batch arguments ───────────────────────────────────────

/**
 * A single task within a parallel batch.
 */
export type SubagentBatchTask = {
  /** Internal marker for a batch whose call slots were reserved atomically. */
  _callBudgetReserved?: boolean;
  /** Unique label for this task within the batch. */
  label: string;
  /** Labels that must complete successfully before this task starts. */
  dependsOn?: string[];
  /** The task / prompt for this subagent. */
  task: string;
  /** Profile name to use. */
  profile?: string;
  /** Model override for this specific task. */
  model?: string;
  /** Max turns override. */
  maxTurns?: number;
  /** Shared context for this task. */
  sharedContext?: string;
  /** Thinking mode override. */
  thinkingMode?: ThinkingMode;
  /** Max adaptive escalation override. */
  maxThinkingEscalations?: number;
  /** Context compaction policy override. */
  contextPolicy?: import("../context.ts").ContextManagerOptions;
  /** Skill names override. */
  skillNames?: string[];
  /** Whether to inherit the parent's current message history. */
  inheritContextHistory?: boolean;
  /** Filesystem isolation override for this batch task ("worktree" = dedicated git worktree). */
  isolation?: SubagentIsolationMode;
  /** Optional token budget limit for this specific batch task. */
  tokenBudget?: number;
};

/**
 * Arguments for the `subagent_batch` tool — runs multiple subagents in parallel.
 */
export type SubagentBatchArgs = {
  /** Use async actions to submit and inspect a process-local DAG job. */
  mode?: "sync" | "async";
  action?: "submit" | "status" | "result" | "wait";
  jobId?: string;
  waitTimeoutMs?: number;
  /** Array of tasks to run in parallel or as a dependency graph. */
  tasks?: SubagentBatchTask[];
  /** Compile a bounded, parent-planned growth DAG into `tasks`. */
  growth?: {
    rootTask: string;
    growthFactor: number;
    maxWaves: number;
    maxTotalChildren: number;
    isolation?: "none" | "worktree";
  };
  /**
   * Maximum concurrent subagents. When undefined or 0, all tasks run
   * concurrently (original behavior). When set, batches are processed
   * with the specified concurrency limit.
   */
  maxConcurrency?: number;
  /**
   * Budget allocation strategy for parallel tasks.
   * "equal" – divide remaining global budget evenly across tasks.
   * "priority" – use task.tokenBudget when provided, otherwise fall back to equal share.
   * "dynamic" – wave-level rebalancing: the remaining global token budget is
   * re-split evenly at the start of each dependency wave (sync batches only).
   */
  budgetAllocation?: {
    strategy: "equal" | "priority" | "dynamic";
    /** Optional hard ceiling applied to each task after strategy allocation. */
    perTaskLimit?: number;
  };
};

// ─── Subagent-specific events ────────────────────────────────────────────────

/**
 * Metadata about the resolved LLM config for observability.
 */
export type SubagentRuntimeInfo = {
  /** The model identifier actually used (may differ from requested on fallback). */
  model: string;
  /** Provider name (e.g. "openai", "anthropic", "faux"). */
  provider: string;
  /** Base URL for API requests. */
  baseUrl: string;
  /** The thinking mode in effect ("fixed" | "adaptive"). */
  thinkingMode: ThinkingMode;
  /** The thinking level applied to the model (e.g. "off", "low", "medium", ...). */
  thinkingLevel?: import("../pi-ai/types.ts").ModelThinkingLevel;
  /** Whether the requested model was resolved successfully. */
  modelSwitchSucceeded: boolean;
  /** The originally requested model (empty if none was requested). */
  requestedModel?: string;
};

export type SubagentTokenBreakdown = {
  promptTokens: number;
  inputTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};

export type SubagentCost = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
};

export type SubagentErrorKind =
  | "timeout"
  | "api"
  | "rate_limit"
  | "compaction"
  | "max_turns"
  | "abort"
  | "permission"
  | "budget"
  | "model";

export type SubagentEvent =
  | {
      type: "subagent_start";
      /** Unique id for this subagent invocation. */
      id: string;
      task: string;
      profile?: string;
      depth: number;
      /** Runtime info about the resolved LLM configuration. */
      runtime: SubagentRuntimeInfo;
    }
  | {
      type: "subagent_event";
      /** Same id as the matching subagent_start. */
      id: string;
      /** The inner loop event. */
      inner: LoopEvent;
      depth: number;
    }
  | {
      type: "budget_warning";
      id: string;
      used: number;
      limit: number;
      percentage: 80 | 90 | 100;
      depth: number;
    }
  | {
      type: "subagent_backgrounded";
      id: string;
      task: string;
      depth: number;
      ownerSessionId?: string;
    }
  | {
      type: "subagent_end";
      /** Unique id for this subagent invocation. */
      id: string;
      result: string;
      /** Whether the subagent finished normally (no truncation or fallback). */
      success: boolean;
      /** Present when the subagent returned a usable but incomplete result. */
      partial?: boolean;
      depth: number;
      turns: number;
      /** Cumulative token usage across all turns (0 when unavailable). */
      totalTokens: number;
      /** Detailed token breakdown across prompt, input, completion, cache. */
      tokenBreakdown?: SubagentTokenBreakdown;
      /** Estimated monetary cost in USD based on model rates. */
      estimatedCost?: SubagentCost;
      /** Runtime info recorded at subagent start (for observability). */
      runtime: SubagentRuntimeInfo;
      /** Any errors encountered during execution. */
      errors?: Array<{ message: string; kind: SubagentErrorKind }>;
      /** Whether auto-delegation was inherited from the parent (false = deliberate isolation). */
      autoDelegationInherited: boolean;
      /** Isolated git worktree the sub-agent executed in (worktree isolation). */
      worktreePath?: string;
      /** Branch of the isolated worktree; merge it to bring changes into the main checkout. */
      worktreeBranch?: string;
    };
