/**
 * Public package entry point for embedding mini-agent-loop in applications.
 * Keep exports here intentional so package consumers do not depend on internal
 * source paths.
 */

export {
  MaxTurnsExceededError,
  RunStoppedError,
  runAgentLoop,
  runAgentTurn,
} from "./loop.ts";
export type {
  AgentLoopOptions,
  AgentRuntimeRef,
  AgentTurnOptions,
  CheckpointContext,
  CheckpointReason,
  LoopEvent,
  NextTurnUpdate,
  TurnContext,
} from "./loop.ts";
export type {
  AgentMessage,
  AssistantMessage,
  MessageContent,
  ToolCall,
  ToolResultMessage,
} from "./types.ts";

export {
  PERMISSION_MODES,
  PermissionManager,
  PermissionModeChangedError,
  askPermissionModeMessage,
  isHeadlessPermissionMode,
  isPermissionMode,
  removedApprovalModeMessage,
} from "./permissions.ts";
export type {
  HeadlessPermissionMode,
  PermissionDecision,
  PermissionManagerOptions,
  PermissionMode,
  PermissionModeChange,
  PermissionModeChangeSource,
  PermissionRequest,
  PermissionRisk,
  PermissionTurnContext,
} from "./permissions.ts";

export {
  createAllTools,
  createDefaultTools,
  createTools,
} from "./tools/index.ts";
export type {
  Tool,
  ToolCapabilities,
  ToolName,
  ToolResult,
  ToolSelection,
} from "./tools/index.ts";
export type { ToolProvider } from "./tools/types.ts";

export {
  loadLlmConfigFromEnv,
  makeLlmConfig,
} from "./llm/index.ts";
export type { ChatFn, LlmConfig, ModelSwitchOverrides } from "./llm/index.ts";

export {
  createSubagentTool,
  createSubagentBatchTool,
  defaultProfiles,
  researcherProfile,
  webResearcherProfile,
  coderProfile,
  reviewerProfile,
} from "./subagent/index.ts";
export {
  SubagentTaskRegistry,
  createSubagentTaskId,
  createSubagentTaskTools,
  claimAsyncBatchWorker,
  getAsyncBatchWorkerOptions,
  pendingAsyncBatchJobs,
  readAsyncBatch,
  resumeAsyncBatches,
  setAsyncBatchWorkerPid,
  submitAsyncBatch,
  validateAsyncDag,
  waitAsyncBatch,
} from "./subagent/index.ts";
export type {
  SubagentProfile,
  SubagentToolOptions,
  SubagentArgs,
  SubagentBatchArgs,
  SubagentBatchTask,
} from "./subagent/index.ts";
export type {
  SubagentTaskRecord,
  SubagentTaskStatus,
  SubagentWaitResult,
} from "./subagent/index.ts";

export { createAgentServer } from "./server.ts";
export type { AgentServerOptions, Session } from "./server.ts";

export { JobManager, JobStore } from "./orchestration/index.ts";
export type {
  JobRetentionOptions,
  JobRunner,
  JobRunnerContext,
  JobKind,
  JobStatus,
  OrchestrationEvent,
  OrchestrationJob,
  WorkOrder,
  WorkerReport,
  ReviewReport,
} from "./orchestration/index.ts";
