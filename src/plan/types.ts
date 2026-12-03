/**
 * Plan workflow phase types — moved from `src/plan-act/types.ts`.
 *
 * The permission model is exactly two modes: `plan` (read-only planning)
 * and `bypass` (unrestricted execution). The phase workflow is deliberately
 * coupled to those two modes: planning/review hard-bind to `plan`, acting
 * hard-binds to `bypass` for the duration of an execution turn only.
 */

/**
 * Session phase in the Plan workflow.
 * - planning: Agent is generating an execution plan (read-only)
 * - review: Plan is ready, waiting for user approval
 * * - acting: Executing the approved plan
 * - completed: All steps finished successfully
 * - cancelled: User or system cancelled the operation
 * - failed: Execution failed
 */
export type SessionPhase = "planning" | "review" | "acting" | "completed" | "cancelled" | "failed";

export const SESSION_PHASES: readonly SessionPhase[] = [
  "planning",
  "review",
  "acting",
  "completed",
  "cancelled",
] as const;

export function isSessionPhase(value: unknown): value is SessionPhase {
  return typeof value === "string" && (SESSION_PHASES as readonly string[]).includes(value);
}

/** Risk level for a plan step (display metadata only, never a security decision). */
export type PlanStepRisk = "safe" | "medium" | "high";

/** Execution status of a plan step. */
export type StepStatus = "pending" | "running" | "completed" | "failed" | "skipped";

/** Category of risk assessment. */
export type RiskCategory =
  | "file_modification"
  | "command_execution"
  | "network_access"
  | "mcp_tool"
  | "data_deletion"
  | "other";

/** Risk level for assessment. */
export type RiskLevel = "low" | "medium" | "high" | "critical";

/** A single step in an execution plan. */
export interface ExecutionStep {
  /** Unique identifier for the step. */
  id: string;
  /** Execution order (1-based). */
  order: number;
  /** Human-readable description. */
  description: string;
  /** Tool name to execute. */
  tool: string;
  /** Tool arguments. */
  arguments: Record<string, unknown>;
  /** Risk level of this step. */
  risk: PlanStepRisk;
  /** Rationale for including this step. */
  rationale: string;
  /** Execution status (filled during Acting phase). */
  status?: StepStatus;
  /** Result of execution (filled when status is completed/failed). */
  result?: import("../tools/types.ts").ToolResult;
  /** Error message if step failed. */
  error?: string;
  /** Timestamp when step started execution. */
  executedAt?: number;
  /** Timestamp when step completed. */
  completedAt?: number;
  /** Optional dependencies on other step IDs. */
  dependencies?: string[];
}

/** Risk assessment for a plan (display metadata for the approval UI). */
export interface RiskAssessment {
  category: RiskCategory;
  level: RiskLevel;
  description: string;
  mitigation: string;
}

/** Status of the execution plan. */
export type PlanStatus =
  | "draft"
  | "pending_review"
  | "approved"
  | "rejected"
  | "modified"
  | "executing"
  | "completed"
  | "failed";

/**
 * A structured execution plan generated during Planning phase.
 *
 * There is deliberately no `executionMode` field: the permission mode for
 * the acting phase is derived from the approval action itself (acting turns
 * run in `bypass` inside the turn and restore afterwards), never stored on
 * the plan.
 */
export interface ExecutionPlan {
  /** Unique plan identifier. */
  id: string;
  /** Session this plan belongs to. */
  sessionId: string;
  /** Plan creation timestamp. */
  createdAt: number;

  /** High-level summary of the plan. */
  summary: string;
  /** Execution steps in order. */
  steps: ExecutionStep[];
  /** Risk assessments. */
  risks: RiskAssessment[];
  /** Tools required by this plan. */
  requiredTools: string[];

  /** Current status. */
  status: PlanStatus;
  /** Timestamp when plan was reviewed. */
  reviewedAt?: number;
  /** User notes during review. */
  reviewNotes?: string;
  /** Who reviewed the plan (user ID or "auto"). */
  reviewedBy?: string;

  /** Overall timeout in seconds. */
  timeoutSeconds?: number;
  /** Per-step timeout in seconds. */
  stepTimeoutSeconds?: number;
  /** Whether to auto-rollback on failure (git checkpoint/undo). */
  autoRollback?: boolean;

  /** Number of steps completed. */
  completedSteps?: number;
  /** Number of steps failed. */
  failedSteps?: number;
  /** Total execution time in milliseconds. */
  executionDurationMs?: number;
  /** Timestamp when execution started. */
  executionStartedAt?: number;
  /** Timestamp when execution completed. */
  executionCompletedAt?: number;

  /** Version for migration tracking. */
  version?: number;
}

/**
 * Request to approve a plan.
 */
export interface PlanApprovalRequest {
  planId: string;
  /** User notes or feedback. */
  notes?: string;
}

/**
 * Event emitted during the Plan workflow.
 */
export type PlanActEvent =
  | { type: "planning_started"; sessionId: string }
  | { type: "plan_generated"; plan: ExecutionPlan }
  | { type: "plan_approved"; planId: string; sessionId: string; notes?: string }
  | { type: "plan_rejected"; planId: string; sessionId: string; reason?: string }
  | { type: "plan_modified"; plan: ExecutionPlan }
  | { type: "acting_started"; planId: string; sessionId: string }
  | { type: "step_started"; stepId: string; planId: string; step: ExecutionStep }
  | { type: "step_completed"; stepId: string; planId: string; result: import("../tools/types.ts").ToolResult }
  | { type: "step_failed"; stepId: string; planId: string; error: string }
  | { type: "all_steps_completed"; planId: string; sessionId: string; durationMs: number }
  | { type: "execution_failed"; planId: string; sessionId: string; error: string; completedSteps: ExecutionStep[] }
  | { type: "phase_changed"; sessionId: string; from: SessionPhase; to: SessionPhase };

/**
 * Result of a phase transition validation.
 */
export interface PhaseTransitionResult {
  allowed: boolean;
  from: SessionPhase;
  to: SessionPhase;
  reason?: string;
}

/**
 * Context for plan generation.
 */
export interface PlanGenerationContext {
  sessionId: string;
  prompt: string;
  /** Number of previous planning turns in this session. */
  planningTurns?: number;
}

/**
 * Result of parsing an LLM output into a plan.
 */
export interface ParsedPlan {
  valid: boolean;
  summary: string;
  steps: ExecutionStep[];
  risks: RiskAssessment[];
  requiredTools: string[];
  error?: string;
}
