import type { AgentMessage } from "../types.ts";
import type { PermissionMode } from "../permissions.ts";
import type { ModelThinkingLevel } from "../pi-ai/types.ts";
import type { ThinkingMode } from "../thinking-policy.ts";
import type { SessionPhase, ExecutionPlan } from "../plan/types.ts";
import type { AskUserQuestion } from "../communication/ask-user.ts";
import type { TodoItem, TodoStatus, TodoViewMode } from "../todo.ts";
import type { AgentRunPolicy } from "../loop.ts";
import type { LlmConfig } from "../llm/config.ts";

export type PersistedTodoItem = {
  id: string;
  content: string;
  activeForm?: string;
  status: TodoStatus;
  source?: TodoItem["source"];
  error?: string;
};

export type WebRunStatus = "running" | "completed" | "paused" | "interrupted" | "failed";
export type WebRunReason =
  /** @deprecated Legacy persisted reason; new runs have no turn-count limit. */
  | "iteration_limit_reached"
  /** @deprecated Use `iteration_limit_reached`; retained while old sessions are still read. */
  | "step_limit"
  | "budget_exhausted"
  | "hook_stopped"
  /** @deprecated Legacy persisted reason; new runs have no turn-count limit. */
  | "safety_cap_reached"
  | "context_exhausted"
  | "stalled"
  | "waiting_user"
  | "user_stop"
  | "disconnected"
  | "server_restart"
  | "model_error"
  | "persistence_error";

export type WebRunBudgetUsage = {
  tokensUsed?: number;
  toolCallsUsed?: number;
  writeCallsUsed?: number;
  elapsedMs?: number;
};

export type WebRunState = {
  runId: string;
  status: WebRunStatus;
  reason?: WebRunReason;
  details?: string;
  stepsUsed: number;
  budgetUsage?: WebRunBudgetUsage;
  /** Usage across all allocations in this session, including the current allocation. */
  cumulativeBudgetUsage?: WebRunBudgetUsage;
  budgetPolicy?: AgentRunPolicy;
  budgetMode?: "new" | "remaining";
  lastFingerprint?: string;
  checkpointRevision: number;
  savedAt?: number;
};

export type TuiModelConfigSnapshot = Omit<LlmConfig, "getApiKey" | "sessionId"> & {
  modelId: string;
};

export type ForeignSessionOrigin = {
  source: "claude" | "codex";
  sourceSessionId: string;
  sourcePath: string;
  importedAt: number;
};

export type PendingSpecCapture = {
  prompt: string;
};

export type PersistedSession = {
  id: string;
  createdAt: number;
  /** Wall-clock time of the latest snapshot write (resume/recency ordering). */
  lastActiveAt?: number;
  modelId?: string;
  thinkingLevel?: ModelThinkingLevel;
  thinkingMode?: ThinkingMode;
  permissionMode?: PermissionMode;
  /**
   * A model-initiated mode request that was still awaiting the user's A/D when
   * the snapshot was written. Persisted so a restart does not strand the
   * transcript with a "Requested a switch" tool result and no way to answer it.
   */
  pendingModeRequest?: { mode: PermissionMode; reason: string };
  /**
   * An unanswered `ask_user` question at snapshot time. Persisted for the same
   * reason: the transcript shows "Asked the user" and the card must survive a
   * restart so there is a way to answer it. Only the question content is
   * stored; the cursor/selection are view state rebuilt on restore.
   */
  pendingQuestion?: AskUserQuestion;
  /** Original `/specdev` requirement needed to finish a clarification after resume. */
  pendingSpecCapture?: PendingSpecCapture;
  /** Set when a legacy approval-mode session was safely restored as plan. */
  permissionModeMigratedFrom?: "approval";
  /** Currently active Skill names for this session. */
  skillNames?: string[];
  /** Current phase of the Plan-Act workflow. */
  phase?: SessionPhase;
  /** Currently active execution plan. */
  currentPlan?: ExecutionPlan;
  /** Stable project/workspace scope used to prevent cross-project resume. */
  workspaceId?: string;
  /** Session-bound project cwd, equivalent to Harness SessionHeader.cwd. */
  cwd?: string;
  messages: AgentMessage[];
  todos?: PersistedTodoItem[];
  todoVersion?: number;
  /** Todo panel view mode chosen with `/tasks`; restored on resume. */
  todoViewMode?: TodoViewMode;
  runState?: WebRunState | null;
  parentSessionId?: string;
  forkedFromMessage?: number;
  forkedFromMessageId?: string;
  /** Set when this session was created from a Claude Code or Codex transcript. */
  origin?: ForeignSessionOrigin;
  /** TUI-only model connection and role overrides. */
  modelConfig?: TuiModelConfigSnapshot;
  subagentModelConfigs?: Record<string, TuiModelConfigSnapshot>;
  /** Deterministic workspace summary generated once at session start. */
  workspaceSnapshot?: {
    generatedAt: number;
    content: string;
  };
};

/** Lightweight metadata for resume pickers (CLI `--resume`, TUI `/sessions`). */
export type PersistedSessionMeta = {
  id: string;
  createdAt: number;
  lastActiveAt: number;
  modelId?: string;
  /** Whether the transcript contains a user turn; optional for old meta files. */
  hasUserMessage?: boolean;
  messageCount: number;
  parentSessionId?: string;
  forkedFromMessageId?: string;
  workspaceId?: string;
  cwd?: string;
  preview: string;
};

/** Options that configure retention and workspace scoping for a session store. */
export type SessionStoreOptions = {
  /** Maximum number of sessions to retain. Default: 100. */
  maxSessions?: number;
  /** Session time-to-live in milliseconds. Default: 30 days. */
  sessionTtlMs?: number;
  /**
   * Number of record events (snapshots + deltas) tolerated in `events.jsonl`
   * before the file is rewritten to keep only the latest snapshot. Mirrors Claude Code's
   * transcript compaction: append-only writes stay cheap, while the file does
   * not grow without bound. Default: 20.
   */
  compactThreshold?: number;
  /** Only expose sessions belonging to this workspace when set. */
  workspaceId?: string;
  /** Store this workspace under a readable project directory. */
  projectPath?: string;
};

export type SessionCreatedEvent = {
  type: "session_created";
  sessionId: string;
  createdAt: number;
  modelId?: string;
  thinkingLevel?: ModelThinkingLevel;
  thinkingMode?: ThinkingMode;
  permissionMode?: PermissionMode;
  /** Unanswered model mode request, so a restart keeps the card answerable. */
  pendingModeRequest?: { mode: PermissionMode; reason: string };
  /** Unanswered model question, so a restart keeps the card answerable. */
  pendingQuestion?: AskUserQuestion;
  /** Original `/specdev` requirement kept with an unanswered clarification. */
  pendingSpecCapture?: PendingSpecCapture;
  skillNames?: string[];
  phase?: SessionPhase;
  currentPlan?: ExecutionPlan;
  todos?: PersistedTodoItem[];
  todoVersion?: number;
  /** Todo panel view mode chosen with `/tasks`; restored on resume. */
  todoViewMode?: TodoViewMode;
  parentSessionId?: string;
  forkedFromMessage?: number;
  forkedFromMessageId?: string;
  workspaceId?: string;
  cwd?: string;
  origin?: ForeignSessionOrigin;
  modelConfig?: TuiModelConfigSnapshot;
  subagentModelConfigs?: Record<string, TuiModelConfigSnapshot>;
  workspaceSnapshot?: { generatedAt: number; content: string };
};

export type SessionSnapshotEvent = {
  type: "session_snapshot";
  sessionId: string;
  createdAt: number;
  /** Wall-clock time of the latest write; used for resume/recency ordering. */
  lastActiveAt?: number;
  modelId?: string;
  thinkingLevel?: ModelThinkingLevel;
  thinkingMode?: ThinkingMode;
  permissionMode?: PermissionMode;
  /** Unanswered model mode request, so a restart keeps the card answerable. */
  pendingModeRequest?: { mode: PermissionMode; reason: string };
  /** Unanswered model question, so a restart keeps the card answerable. */
  pendingQuestion?: AskUserQuestion;
  /** Original `/specdev` requirement kept with an unanswered clarification. */
  pendingSpecCapture?: PendingSpecCapture;
  skillNames?: string[];
  phase?: SessionPhase;
  currentPlan?: ExecutionPlan | null;
  messages: AgentMessage[];
  todos?: PersistedTodoItem[];
  todoVersion?: number;
  /** Todo panel view mode chosen with `/tasks`; restored on resume. */
  todoViewMode?: TodoViewMode;
  runState?: WebRunState | null;
  parentSessionId?: string;
  forkedFromMessage?: number;
  forkedFromMessageId?: string;
  workspaceId?: string;
  cwd?: string;
  origin?: ForeignSessionOrigin;
  modelConfig?: TuiModelConfigSnapshot;
  subagentModelConfigs?: Record<string, TuiModelConfigSnapshot>;
  workspaceSnapshot?: { generatedAt: number; content: string };
};

/** Append-only delta on top of the last snapshot/delta. */
export type SessionDeltaEvent = Omit<SessionSnapshotEvent, "type" | "messages"> & {
  type: "session_delta";
  appendedMessages: AgentMessage[];
};

export type SessionEvent = SessionCreatedEvent | SessionSnapshotEvent | SessionDeltaEvent;

/** Record fields needed to decide append safety without retaining transcript messages. */
export type SessionRecordHeader = Pick<
  PersistedSession,
  | "id"
  | "createdAt"
  | "workspaceId"
  | "origin"
  | "parentSessionId"
  | "forkedFromMessage"
  | "forkedFromMessageId"
>;

export type SessionRetentionRecord = {
  id: string;
  createdAt: number;
  lastActiveAt?: number;
  /** Whether this record should consume one of the retained session slots. */
  capacityEligible?: boolean;
};
