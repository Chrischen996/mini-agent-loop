/**
 * Subagent module — nested agent loop support.
 *
 * @example Basic usage
 * ```ts
 * import { createSubagentTool } from "./subagent/index.ts";
 *
 * const subagentTool = createSubagentTool({
 *   parentLlm: llmConfig,
 *   parentTools: existingTools,
 * });
 *
 * // The parent model calls the tool with { task_name, message }.
 * // Add to parent tool set
 * tools.push(subagentTool);
 * ```
 */

export { createSubagentTool, createSubagentBatchTool, allocateBatchTokenBudgets } from "./tool.ts";
export { buildRoleLlmConfigs } from "./role-configs.ts";
export { planGrowthWaves, validateGrowthRequest, MAX_GROWTH_WAVES, MAX_GROWTH_TOTAL_CHILDREN } from "./growth.ts";
export type { GrowthPlan, GrowthPlanOptions } from "./growth.ts";
export { claimAsyncBatchWorker, failAsyncBatchWorker, getAsyncBatchWorkerOptions, pendingAsyncBatchJobs, readAsyncBatch, resumeAsyncBatches, setAsyncBatchWorkerPid, submitAsyncBatch, validateAsyncDag, waitAsyncBatch } from "./async-batch.ts";
export { SubagentTaskRegistry, createSubagentTaskId } from "./task-registry.ts";
export type { SubagentTaskRecord, SubagentTaskStatus, SubagentWaitResult } from "./task-registry.ts";
export { createSubagentTaskTools } from "./task-tools.ts";
export { resolveSubagentWorktree, subagentWorktreeHint } from "./worktree.ts";
export type { SubagentWorktreeOutcome, ResolveSubagentWorktreeOptions } from "./worktree.ts";
export { gcSubagentWorktrees } from "./worktree-gc.ts";
export type { SubagentWorktreeGcResult, GcSubagentWorktreesOptions } from "./worktree-gc.ts";
export {
  restoreSubagentParentRuntime,
  snapshotSubagentParentRuntime,
  withSubagentParentRuntime,
  withWorkerRecordAgentPath,
} from "./runtime-context.ts";
export type { SubagentParentRuntimeSnapshot } from "./runtime-context.ts";

export {
  buildCoordinatorPromptFragment,
  buildPreflightTask,
  decideAutoSubagent,
  DEFAULT_MAX_DIRECT_EXPLORATION,
  DEFAULT_MIN_SCORE,
  DELEGATION_TOOL_NAMES,
  EXPLORATION_TOOL_NAMES,
  loadAutoSubagentOptionsFromEnv,
} from "./auto.ts";

export type {
  SubagentArgs,
  SubagentBatchArgs,
  SubagentBatchTask,
  SubagentCost,
  SubagentEvent,
  SubagentErrorKind,
  SubagentTokenBreakdown,
  SubagentToolOptions,
} from "./types.ts";

export { calculateSubagentCost } from "./cost.ts";

export type { GlobalBudgetState } from "../loop.ts";

export type {
  AutoSubagentDecision,
  AutoSubagentOptions,
} from "./auto.ts";

export {
  ARCHIVE_DIR,
  DEFAULT_ARCHIVE_DAYS,
  ARCHIVABLE_STATUSES,
  archiveTerminalRecords,
  archiveMonth,
  listArchivedRecords,
  restoreArchivedTask,
  resolveArchiveDays,
} from "./archive.ts";
export type {
  ArchiveCandidate,
  ArchiveOptions,
  ArchiveResult,
  ArchiveSkip,
  ArchivedRecord,
} from "./archive.ts";
