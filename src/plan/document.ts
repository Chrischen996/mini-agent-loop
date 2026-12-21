/**
 * Plan document model (v2) — structured plan with lifecycle status.
 */

import { randomUUID } from "node:crypto";
import { parsePlan, type PlanSummary, type PlanStep } from "../plan-formatter.ts";

export type PlanStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "executing"
  | "completed"
  | "failed";

export type PlanStepStatus = "todo" | "doing" | "done" | "skipped" | "failed";

export type PlanDocumentStep = {
  index: number;
  text: string;
  files?: string[];
  tool?: string;
  status?: PlanStepStatus;
};

export type PlanExecutionBaseline = {
  gitHead?: string | null;
  dirtyFiles?: string[];
  dirtyFileHashes?: Record<string, string | null>;
};

export type PlanExecutionState = {
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  lastResultSummary?: string;
  /** Workspace-relative paths changed during/around execution. */
  changedFiles?: string[];
  /** Files listed in the plan but not observed as changed. */
  missingPlannedFiles?: string[];
  /** Files changed but not listed in the plan. */
  unplannedFiles?: string[];
  /** Human-readable audit report. */
  auditReport?: string;
  /** Snapshot captured before execution. */
  baseline?: PlanExecutionBaseline;
};

export type PlanRequirementState = {
  task: string;
  criteria: string[];
  round: number;
  maxRounds: number;
  phase: RequirementPhase;
  /**
   * Whether the single post-budget repair round for this spec lifecycle has
   * been reserved. Absent on documents written before the field existed, and
   * read back as `false`, so a legacy gap report still gets its one repair
   * round. Once `true` it is never cleared until the spec is re-edited (a
   * fresh lifecycle), which resets the whole requirement state.
   */
  repairUsed?: boolean;
  judgements?: CriterionJudgementSnapshot[];
};

/** A stored judgement keeps only the fields the preview and verdict need. */
export type CriterionJudgementSnapshot = {
  criterion: string;
  passed: boolean;
  evidence: string;
};

export type PlanDocument = {
  version: 2;
  id: string;
  prompt: string;
  rawMarkdown: string;
  steps?: PlanDocumentStep[];
  files: string[];
  status: PlanStatus;
  approvedBy?: string;
  createdAt: string;
  updatedAt: string;
  cwd: string;
  execution?: PlanExecutionState;
  /** Spec-loop progress for `/specdev`; absent for plain plans. */
  requirement?: PlanRequirementState;
  /**
   * Monotonic spec revision. Bumped on every spec edit so a running
   * execution can detect that the spec it started from has been replaced
   * and refuse to write its outcome back onto the newer document.
   * Absent on documents written before the field existed (reads as 0).
   */
  revision?: number;
};

/** Phases a spec run can report; mirrors `src/requirement/session.ts`. */
export type RequirementPhase =
  | "needs-approval"
  | "needs-coder-model"
  | "running"
  | "done"
  | "gap-report"
  | "cancelled";

/** Legacy v1 plan file shape (still written for compatibility). */
export type PlanFile = {
  version: 1;
  prompt: string;
  plan: string;
  /** Approval status: "pending" | "approved" | "rejected" */
  approval: "pending" | "approved" | "rejected";
  /** Approved-by: "user" | "auto--yes" */
  approvedBy?: string;
  /** Timestamp of last modification */
  updatedAt: string;
  mode: "plan";
  cwd: string;
  timestamp: string;
};

function stepsFromSummary(summary: PlanSummary): PlanDocumentStep[] {
  return summary.steps.map((s: PlanStep) => ({
    index: s.index,
    text: s.text,
    files: s.files,
    tool: s.tool,
    status: "todo" as const,
  }));
}

export function createPlanDocument(input: {
  prompt: string;
  rawMarkdown: string;
  cwd: string;
  status?: PlanStatus;
  approvedBy?: string;
  id?: string;
  requirement?: PlanRequirementState;
}): PlanDocument {
  // A freshly created plan starts a new spec lifecycle: any carried
  // requirement state (from a previous spec) must not leak into it, so the
  // repair-round reservation in particular is cleared.
  const requirement = input.requirement ? { ...input.requirement, repairUsed: false } : undefined;
  const now = new Date().toISOString();
  const summary = parsePlan(input.prompt, input.rawMarkdown);
  return {
    version: 2,
    id: input.id ?? randomUUID(),
    prompt: input.prompt,
    rawMarkdown: input.rawMarkdown,
    steps: stepsFromSummary(summary),
    files: summary.files,
    status: input.status ?? "pending",
    approvedBy: input.approvedBy,
    createdAt: now,
    updatedAt: now,
    cwd: input.cwd,
    requirement,
    revision: 0,
  };
}

/**
 * Whether a saved plan represents work that is still in flight.
 *
 * The Todo panel is a projection of the *current* session's work, so mounting
 * it from whatever happens to sit on disk is wrong: a plan left behind by a
 * previous conversation (pending, approved-and-idle, completed, rejected) is
 * history, not an active checklist. Only `executing` survives a restart as
 * something the panel should show, because it is the one status that means a
 * run was cut off mid-way. Everything else stays readable through
 * `/plan-show` without occupying rows in a brand-new terminal.
 */
export function isPlanInFlight(doc: PlanDocument): boolean {
  return doc.status === "executing";
}

export function planDocumentToSummary(doc: PlanDocument): PlanSummary {
  return parsePlan(doc.prompt, doc.rawMarkdown);
}

/** Map full v2 status onto legacy approval field. */
export function statusToLegacyApproval(
  status: PlanStatus,
): PlanFile["approval"] {
  if (status === "pending") return "pending";
  if (status === "rejected") return "rejected";
  // approved / executing / completed / failed → approved for legacy consumers
  return "approved";
}

export function legacyPlanFileToDocument(v1: PlanFile): PlanDocument {
  const summary = parsePlan(v1.prompt, v1.plan);
  const status: PlanStatus =
    v1.approval === "approved"
      ? "approved"
      : v1.approval === "rejected"
        ? "rejected"
        : "pending";
  const createdAt = v1.timestamp || v1.updatedAt;
  return {
    version: 2,
    id: randomUUID(),
    prompt: v1.prompt,
    rawMarkdown: v1.plan,
    steps: stepsFromSummary(summary),
    files: summary.files,
    status,
    approvedBy: v1.approvedBy,
    createdAt,
    updatedAt: v1.updatedAt || createdAt,
    cwd: v1.cwd,
  };
}

export function documentToLegacyPlanFile(doc: PlanDocument): PlanFile {
  return {
    version: 1,
    prompt: doc.prompt,
    plan: doc.rawMarkdown,
    approval: statusToLegacyApproval(doc.status),
    approvedBy: doc.approvedBy,
    updatedAt: doc.updatedAt,
    mode: "plan",
    cwd: doc.cwd,
    timestamp: doc.createdAt,
  };
}
