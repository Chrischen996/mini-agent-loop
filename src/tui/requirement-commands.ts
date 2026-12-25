// `/specdev` — unified requirement confirmation, execution and review.
//
// The pure decision logic lives in `src/requirement/` (prompt building,
// acceptance-criteria parsing, the coder→review round loop). This module only
// does the parts that need workspace I/O and session state:
//
//   - recognise the unified `/specdev` command (`parseRequirementCommand`),
//   - report a missing coder model instead of silently falling back to the
//     current model (`missingCoderModelNotice`),
//   - drive one `/specdev` execution: coder under bypass permissions,
//     reviewer read-only, and the permission mode restored on every exit path
//     (`runSpecCommand`).
//
// Invariants (do not weaken):
//   - the coder never runs on the planning model by accident: without
//     `/model-role coder <profile>` the command stops and explains how to set it;
//   - both executors carry explicit tool allowlists: the coder can edit within
//     its workspace-tool allowlist (host verification runs separately), while
//     the reviewer stays read-only and cannot modify the workspace;
//   - the reviewer runs with plan (read-only) permissions and an explicit
//     read-only tools allowlist, so it cannot modify the workspace;
//   - the previous permission mode is restored in a `finally`, on success,
//     failure and cancellation alike;
//   - the acceptance verdict is appended to the main session history, so the
//     next planning turn sees what passed and what did not.

import { contentAsString } from "../content.ts";
import type { LlmConfig } from "../llm/index.ts";
import type { AgentMessage } from "../types.ts";
import type { PermissionManager, PermissionMode } from "../permissions.ts";
import type { Dispatch, MutableRefObject } from "react";
import type { PlanDocument, PlanRequirementState } from "../plan/document.ts";
import { loadPlanDocument, updatePlanDocument } from "../plan/index.ts";
import { buildSpecExecutionPrompt, parseAcceptanceCriteria, SPEC_CLARIFY_SUFFIX } from "../requirement/spec.ts";
import { DEFAULT_MAX_ROUNDS, type CriterionJudgement } from "../requirement/loop.ts";
import { runRequirementLoop, type LoopResult } from "../requirement/session.ts";
import { runHostVerification, type VerificationReport } from "../requirement/verification.ts";
import { loadProfileStore, resolveProfileStorePath } from "../profile-store.ts";
import { SPAWN_AGENT_TOOL_NAME } from "../subagent/tool-helpers.ts";
import type { TuiAction } from "./state.ts";

/**
 * A pending plan/spec capture for the turn that is about to run.
 *
 * `kind` decides what `finalizePlanCapture` does with the assistant answer: a
 * plain `plan` is always saved, a `spec` is only saved once the answer contains
 * acceptance criteria (a clarification-only answer must not create a plan).
 */
export type PlanCapture = { prompt: string; kind?: "plan" | "spec" };

export type RequirementCommand =
  | { kind: "spec"; task: string; prompt: string }
  | { kind: "execute" };

export type SpecAgentRole = "coder" | "reviewer";

export type SpecAgentSubagentRequest = {
  taskName: string;
  message: string;
  agentType?: SpecAgentRole;
  tools?: string[];
};

export type SpecAgentTaskRequest = SpecAgentSubagentRequest & {
  permissionMode: PermissionMode;
};

export const SPECDEV_CODER_TOOLS = [
  "read",
  "write",
  "edit",
  "grep",
  "find",
  "ls",
  "batch_search",
  "quick_outline",
] as const;

export const SPECDEV_REVIEWER_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "batch_search",
  "quick_outline",
  "codebase_read",
  "codebase_explain",
] as const;

/** Build the dynamic subagent identity for one SpecDev role. */
export function buildSpecAgentRequest(
  agentType: SpecAgentRole,
  message: string,
): SpecAgentSubagentRequest {
  return {
    taskName: `specdev_${agentType}`,
    message,
    agentType,
    tools: [
      ...(agentType === "coder" ? SPECDEV_CODER_TOOLS : SPECDEV_REVIEWER_TOOLS),
    ],
  };
}

export const SPEC_USAGE =
  "Usage: /specdev <requirement> — clarify a spec, then a bare /specdev executes it\n" +
  "(fresh run, or a continuation when the last run ended with gaps).";

/** Notice shown when `/specdev <task>` produced a saved spec. */
export function specSavedNotice(): string {
  return [
    "Spec saved with its acceptance criteria.",
    "Next: approve with /plan-approve, then run a bare /specdev.",
  ].join("\n");
}

/**
 * Notice shown when a spec turn answered in prose instead of using a card.
 * The capture has already been consumed, so this is a terminal explanation.
 */
export function specNotSavedNotice(): string {
  return [
    "No plan saved: the answer contained no ## 验收标准 (acceptance criteria).",
    "A specification needs at least one checkable criterion before it can be executed.",
    "If the answer only listed questions in prose, run /specdev <requirement> again;",
    "the clarification turn will ask them as answer cards instead.",
  ].join("\n");
}

/** Notice shown when `/specdev` has no coder model bound for this conversation. */
export function missingCoderModelNotice(profileNames: readonly string[]): string {
  const choices = profileNames.length > 0
    ? profileNames.map((name) => `  ${name}`).join("\n")
    : "  (no saved model profiles)";
  return [
    "No coder model is set for this conversation.",
    "The executor never falls back to the planning model.",
    "",
    "Set one with: /specdev-model <provider/model> [base-url] [api-key]",
    "The form will ask for the base URL, API key and thinking level.",
    "Or reuse a saved profile with: /model-role coder <profile>",
    "",
    `Saved profiles (${resolveProfileStorePath()}):`,
    choices,
  ].join("\n");
}

/** Notice shown when a bare `/specdev` has no saved spec to execute. */
export function missingSpecNotice(): string {
  return ["No saved spec.", SPEC_USAGE].join("\n");
}

/** Notice shown when the saved plan has no acceptance criteria. */
export function specWithoutCriteriaNotice(): string {
  return [
    "The saved plan has no ## 验收标准 (acceptance criteria), so nothing can be judged.",
    "Re-run /specdev <requirement> and make sure the answer lists checkable criteria.",
  ].join("\n");
}

/** Notice shown when a bare `/specdev` has nothing to continue. */
export function specContinueNotReadyNotice(): string {
  return [
    "Nothing to continue: the last spec run did not end with a gap report.",
    "A bare /specdev starts a fresh run; a continuation happens automatically",
    "when the previous run ended with failing criteria.",
  ].join("\n");
}

/** Notice shown when a saved spec has not been approved for execution. */
export function specNotApprovedNotice(status: PlanDocument["status"]): string {
  return [
    `The saved spec is not approved for execution (status: ${status}).`,
    "Approve it with /plan-approve, then run a bare /specdev.",
  ].join("\n");
}

/** Notice shown when the one post-budget repair round has already been consumed. */
export function specRepairBudgetExhaustedNotice(): string {
  return [
    "The one post-budget repair round has already been used; it cannot be replayed.",
    "A crash or cancel after the repair round started still consumes the budget.",
    "Re-run /specdev <requirement> to start a new run with a fresh budget.",
  ].join("\n");
}

/**
 * Recognise the unified `/specdev` command.
 *
 * `/specdev <requirement>` — clarify the requirement in plan mode and save its
 * acceptance criteria. A bare `/specdev` — execute the saved spec; whether it
 * is a fresh run or a gap continuation is decided from the saved state, not
 * from the typed text. Only an exact single-token `run` / `continue` keeps its
 * old meaning for muscle memory; any other text after `/specdev` is part of
 * the requirement.
 */
export function parseRequirementCommand(input: string): RequirementCommand | undefined {
  const trimmed = input.trim();
  if (!/^\/specdev(?:\s+([\s\S]+))?$/i.test(trimmed)) return undefined;
  const task = (trimmed.replace(/^\/specdev/i, "").trim());
  if (!task) return { kind: "execute" };
  if (task === "run" || task === "continue") return { kind: "execute" };
  return {
    kind: "spec",
    task,
    prompt: `${task}${SPEC_CLARIFY_SUFFIX}`,
  };
}

export type SpecRunDeps = {
  cwd: string;
  /** False when the TUI switched conversations after this run started. */
  isCurrentSession?: () => boolean;
  dispatch: Dispatch<TuiAction>;
  setInput: (value: string) => void;
  historyRef: MutableRefObject<AgentMessage[]>;
  localRoleLlmConfigsRef: MutableRefObject<Record<string, LlmConfig>>;
  getPermissionManager: () => PermissionManager;
  runDirectToolRef: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  runAgentTask?: (request: SpecAgentTaskRequest) => Promise<string>;
  currentModel?: LlmConfig;
  persistSessionSnapshot: (messages: AgentMessage[], config?: LlmConfig) => Promise<void>;
  /**
   * P1-4: the host's real verification executor (runs the whitelisted test /
   * typecheck / build scripts, captures structured results). When omitted the
   * run performs no host verification and the reviewer verdict alone drives the
   * outcome (the pre-P1-4 / preview behaviour, which keeps the test harnesses
   * that never wire it green). The permission mode and cancel signal come from
   * the caller so the host never inherits the coder's temporary bypass.
   */
  runHostVerification?: (options: {
    cwd: string;
    permissionMode: PermissionMode;
    signal?: AbortSignal;
  }) => Promise<VerificationReport>;
  /** Session cancel signal, forwarded to the host verification process tree. */
  abortSignal?: AbortSignal;
};

/** Extract the text (and error flag) of a direct `spawn_agent` tool call. */
export function readSubagentResult(value: unknown): { text: string; isError: boolean } {
  if (!value || typeof value !== "object") return { text: "", isError: true };
  const result = (value as { result?: unknown }).result;
  if (!result || typeof result !== "object") return { text: "", isError: true };
  const { content, isError } = result as { content?: unknown; isError?: unknown };
  const text = typeof content === "string" ? content : contentAsString(content as never);
  return { text, isError: isError === true };
}

/** One line per criterion, in the same shape the reviewer saw. */
export function formatVerdict(criteria: string[], judgements: CriterionJudgement[] | undefined): string {
  return criteria
    .map((criterion, index) => {
      const verdict = judgements?.find((item) => item.criterion.trim() === criterion.trim());
      const mark = verdict?.passed ? "PASS" : "FAIL";
      const evidence = verdict?.evidence?.trim();
      return `${index + 1}. [${mark}] ${criterion}${evidence ? ` — ${evidence}` : ""}`;
    })
    .join("\n");
}

/**
 * Verdict lines for gap reports: list only the criteria that still fail.
 * Gaps whose criterion is not in the original criteria list (e.g. the
 * synthetic `host verification` gap) are appended after the numbered
 * criteria so the user can see WHAT failed, not just that something did.
 */
export function formatGaps(criteria: string[], gaps: CriterionJudgement[]): string {
  const lines: string[] = [];
  const extras: string[] = [];
  for (const gap of gaps) {
    if (gap.passed) continue;
    const index = criteria.findIndex((criterion) => criterion.trim() === gap.criterion.trim());
    const evidence = gap.evidence?.trim();
    if (index < 0) {
      // A synthetic / out-of-list gap (host verification): keep its concrete
      // evidence so the failure is visible and actionable.
      extras.push(`[FAIL] ${gap.criterion}${evidence ? ` — ${evidence}` : ""}`);
      continue;
    }
    lines.push(`${index + 1}. [FAIL] ${gap.criterion}${evidence ? ` — ${evidence}` : ""}`);
  }
  return [...lines, ...extras].join("\n");
}

/** Result shape reported back into the session. */
export function describeResult(result: LoopResult, criteria: string[]): {
  status: "completed" | "gaps" | "cancelled";
  title: string;
  summary: string;
  detail: string;
} {
  if (result.kind === "done") {
    return {
      status: "completed",
      title: "Spec complete",
      summary: `Every acceptance criterion passed after ${result.rounds} round(s).`,
      detail: formatVerdict(criteria, result.judgements),
    };
  }
  if (result.kind === "gap-report") {
    const gaps = result.gaps.filter((gap) => !gap.passed).length;
    return {
      status: "gaps",
      title: "Spec gaps",
      summary: `${gaps} acceptance criterion/criteria still fail after ${result.rounds} round(s).`,
      detail: formatGaps(criteria, result.gaps),
    };
  }
  return {
    status: "cancelled",
    title: "Spec cancelled",
    summary: `The spec run was cancelled after ${result.rounds} round(s); nothing was marked complete.`,
    detail: formatVerdict(criteria, undefined),
  };
}

/**
 * Append the acceptance verdict to the main session history.
 *
 * The conclusion is a model-visible session event, not a transcript-only
 * notice: the planning model must see which criteria passed before it reports
 * the requirement as met.
 */
export function appendVerdictToHistory(
  deps: SpecRunDeps,
  requirement: string,
  criteria: string[],
  described: ReturnType<typeof describeResult>,
): void {
  const body = [
    "<system-reminder>",
    `Spec run for "${requirement.slice(0, 120)}" finished: ${described.status}.`,
    "Treat a PASS below as evidence checked by the read-only reviewer, and a FAIL as remaining work.",
    "</system-reminder>",
    described.summary,
    "",
    described.detail,
  ].join("\n");
  deps.historyRef.current = [...deps.historyRef.current, { role: "user", content: body }];
}

/**
 * Shared `/specdev` guard: without a bound coder model
 * the executor stops with an explanatory notice instead of falling back to
 * the planning model. Returns true when a coder model is available.
 */
export async function checkCoderModelBinding(deps: SpecRunDeps): Promise<boolean> {
  if (deps.localRoleLlmConfigsRef.current.coder) return true;
  if (deps.isCurrentSession?.() === false) return false;
  deps.setInput("");
  // Do not overwrite a persisted gap report: the binding can be restored and
  // the saved continuation state must still be available. An existing run that
  // was not awaiting approval is marked paused so /plan-show explains it.
  await persistRequirementState(deps.cwd, (state) => (
    state.phase === "gap-report"
      ? state
      : { ...state, phase: "needs-coder-model" }
  ));
  let profileNames: string[] = [];
  try {
    const store = await loadProfileStore();
    profileNames = Object.keys(store.profiles);
  } catch {
    profileNames = [];
  }
  if (deps.isCurrentSession?.() === false) return false;
  deps.dispatch({ type: "ADD_NOTICE", title: "Spec", text: missingCoderModelNotice(profileNames) });
  return false;
}

/**
 * Best-effort persistence of the spec-run progress into the plan document.
 *
 * Persistence must never break a running spec: if no plan exists yet or the
 * write fails, the error is swallowed and the run continues. `update` receives
 * the previously stored requirement state (or a fresh placeholder when the
 * plan has none) and returns the state to store.
 */
export async function persistRequirementState(
  cwd: string,
  update: (state: PlanRequirementState) => PlanRequirementState,
): Promise<void> {
  try {
    await updatePlanDocument(cwd, (doc) => {
      doc.requirement = update(
        doc.requirement ??
          { task: "", criteria: [], round: 0, maxRounds: DEFAULT_MAX_ROUNDS, phase: "needs-approval" },
      );
    });
  } catch {
    // Best-effort: the plan may not exist or the write may fail mid-run.
  }
}

/**
 * Strict counterpart of `persistRequirementState`: it throws on any failure
 * (including "No plan found") instead of swallowing it. Use it when a state
 * transition must be all-or-nothing — the repair-round reservation in
 * particular: if the write fails, the caller must not launch the coder, and
 * a crash or cancel after a successful write still consumes the budget.
 */
export async function persistRequirementStateStrict(
  cwd: string,
  update: (state: PlanRequirementState) => PlanRequirementState,
): Promise<void> {
  await updatePlanDocument(cwd, (doc) => {
    doc.requirement = update(
      doc.requirement ??
        { task: "", criteria: [], round: 0, maxRounds: DEFAULT_MAX_ROUNDS, phase: "needs-approval" },
    );
  });
}

/** Resolved inputs of a spec execution, after the shared guards passed. */
export type SpecRunContext = {
  deps: SpecRunDeps;
  document: PlanDocument;
  requirement: string;
  criteria: string[];
  /** Round the execution starts at (0 for a fresh run, last round + 1 to continue). */
  startRound: number;
  maxRounds: number;
  /** Name of the coder model, for the start notice. */
  coderModel: string;
  /** Whether this run delegates coder and reviewer stages to subagents. */
  useSubagents: boolean;
  notify: (title: string, text: string) => void;
  /** Switch the session permission mode, keeping the UI in sync. */
  useMode: (mode: PermissionMode) => void;
  /** Run one sub-agent turn and return its report, throwing on error. */
  callSubagent: (request: SpecAgentSubagentRequest) => Promise<string>;
  /** Run a coder/reviewer turn directly in the host session without delegation. */
  runAgentTask?: (request: SpecAgentTaskRequest) => Promise<string>;
  /**
   * P1-4: run the host's whitelisted verification commands for this round and
   * return their structured report. The deterministic gate in the loop only
   * honours a reviewer "all passed" verdict when this report's required
   * commands actually passed; the permission mode is the one captured before
   * the run began (never the coder's temporary bypass), and cancellation is
   * wired in so the process tree is killed on abort.
   */
  verify: () => Promise<VerificationReport>;
};

/** Guards that run after the plan loaded; `stop` aborts with a notice. */
export type SpecRunPreparation =
  | { criteria: string[]; startRound: number; maxRounds: number }
  | { stop: string };

export type SpecRunOptions = {
  /** Whether coder and reviewer should run as subagents for this invocation. */
  useSubagents?: boolean;
  /** Extra guard after loading the plan (used by the gap continuation). */
  prepare?: (document: PlanDocument) => SpecRunPreparation;
  /** Title of the start notice. */
  startTitle: string;
  /** One line describing what is about to run. */
  startSummary: (input: {
    criteria: string[];
    startRound: number;
    coderModel: string;
    document: PlanDocument;
  }) => string;
  /** Drive the coder/reviewer rounds. */
  run: (context: SpecRunContext) => Promise<LoopResult>;
};

/**
 * Persist a loop outcome as the plan document's requirement phase.
 *
 * `done` keeps the judgements, a gap report keeps the failing criteria, and a
 * cancellation keeps only the round count — a crash is not a verdict.
 * The repair-round reservation (`repairUsed`) is never cleared by an outcome:
 * a repair round that ended in `done`, a new gap report or `cancelled` still
 * consumed the budget.
 */
export function persistLoopOutcome(cwd: string, result: LoopResult): Promise<void> {
  return persistRequirementState(cwd, (state) => {
    if (result.kind === "done") {
      return { ...state, phase: "done", round: result.rounds, judgements: result.judgements };
    }
    if (result.kind === "gap-report") {
      return { ...state, phase: "gap-report", round: result.rounds, judgements: result.gaps };
    }
    return { ...state, phase: "cancelled", round: result.rounds, judgements: undefined };
  });
}

/**
 * Run one `/specdev` execution end to end.
 *
 * Both executors share this scaffolding — coder-model guard, plan loading,
 * start-state persistence, permission switching, error handling, verdict
 * reporting and the `finally` restore — so neither can drift from the other's
 * invariants. They differ only in the rounds they drive and in the extra
 * pre-flight guard they supply.
 */
export async function runSpecExecution(
  deps: SpecRunDeps,
  options: SpecRunOptions,
): Promise<void> {
  const { dispatch, cwd } = deps;
  const isCurrentSession = deps.isCurrentSession ?? (() => true);
  const clearInput = (): void => {
    if (isCurrentSession()) deps.setInput("");
  };
  const notify = (title: string, text: string): void => {
    if (isCurrentSession()) dispatch({ type: "ADD_NOTICE", title, text });
  };

  let document: PlanDocument | null;
  try {
    document = await loadPlanDocument(cwd);
  } catch (error) {
    if (!isCurrentSession()) return;
    clearInput();
    notify("Spec error", error instanceof Error ? error.message : String(error));
    return;
  }
  if (!isCurrentSession()) return;
  if (!document) {
    clearInput();
    notify("Spec", missingSpecNotice());
    return;
  }

  // P1-6: the approval gate is unconditional — a continuation may only resume
  // a spec whose plan is still approved. After /plan-edit the plan is
  // pending and the requirement state is cleared, so a bare /specdev takes
  // the fresh path and re-enters this gate instead of bypassing it.
  const approvalGate = document.status === "approved"
    ? undefined
    : specNotApprovedNotice(document.status);
  if (approvalGate) {
    clearInput();
    notify("Spec", approvalGate);
    return;
  }

  const useSubagents = options.useSubagents !== false;
  const coderConfig = useSubagents ? deps.localRoleLlmConfigsRef.current.coder : undefined;
  if (useSubagents && !coderConfig) {
    if (!isCurrentSession()) return;
    await checkCoderModelBinding(deps);
    return;
  }
  const coderModel = coderConfig?.model ?? deps.currentModel?.model ?? "current session model";

  const prepared: SpecRunPreparation = options.prepare
    ? options.prepare(document)
    : {
        criteria: parseAcceptanceCriteria(document.rawMarkdown),
        startRound: 0,
        maxRounds: DEFAULT_MAX_ROUNDS,
      };
  if ("stop" in prepared) {
    clearInput();
    notify("Spec", prepared.stop);
    return;
  }
  // P1-2: the repair budget is per spec *lifecycle*. If the stored state
  // already consumed its one post-budget repair round (repairUsed=true), a
  // bare /specdev must not silently re-grant rounds by re-entering the fresh
  // path on the same unchanged spec. The user re-saves the spec (/specdev
  // <requirement>) to start a new lifecycle with a fresh budget.
  if (!options.prepare && document.requirement?.repairUsed === true) {
    clearInput();
    notify("Spec", specRepairBudgetExhaustedNotice());
    return;
  }
  const { criteria, startRound, maxRounds } = prepared;
  if (criteria.length === 0) {
    clearInput();
    notify("Spec", specWithoutCriteriaNotice());
    return;
  }

  clearInput();
  const requirement = document.prompt;
  // P1-6: the run is bound to THIS document identity (id + revision). If the
  // spec is edited or replaced mid-run, the outcome belongs to the old spec
  // and must not be written back onto the new one.
  const specDocumentId = document.id;
  const specRevision = document.revision ?? 0;
  const specStale = async (): Promise<boolean> => {
    try {
      const current = await loadPlanDocument(cwd);
      return current === null
        || current.id !== specDocumentId
        || (current.revision ?? 0) !== specRevision;
    } catch {
      return true; // unreadable: treat as stale rather than writing a verdict
    }
  };
  // Record that the run started, so /plan-show shows progress if the session
  // dies mid-run. Best-effort: a failed write must not stop the spec.
  await persistRequirementState(cwd, (state) => ({
    ...state,
    task: requirement,
    criteria,
    round: startRound,
    maxRounds,
    phase: "running",
  }));
  if (!isCurrentSession()) return;

  const permissionManager = deps.getPermissionManager();
  const previousMode: PermissionMode = permissionManager.getMode();

  const useMode = (mode: PermissionMode): void => {
    if (permissionManager.getMode() === mode) return;
    permissionManager.setMode(mode);
    dispatch({ type: "SET_PERMISSION_MODE", mode });
  };

  const callSubagent = async (request: SpecAgentSubagentRequest): Promise<string> => {
    const raw = await deps.runDirectToolRef(SPAWN_AGENT_TOOL_NAME, {
      task_name: request.taskName,
      message: request.message,
      fork_turns: "none",
      ...(request.agentType ? { agent_type: request.agentType } : {}),
      ...(request.tools ? { tools: [...request.tools] } : {}),
      runInBackground: false,
    });
    const { text, isError } = readSubagentResult(raw);
    if (isError) throw new Error(text || `${request.agentType ?? request.taskName} sub-agent failed`);
    return text;
  };

  // P1-4: host verification runs after the coder and before the reviewer.
  // Use the caller's pre-run mode for direct/manual verification invocations;
  // the normal spec loop has deliberately switched to bypass before calling
  // this function, so its fixed, host-owned npm script whitelist can run.
  // Reviewer execution switches back to plan immediately after verification.
  // When no executor is wired the round simply has no host evidence.
  const verify = async (): Promise<VerificationReport> => {
    if (!deps.runHostVerification) {
      // No host executor wired (preview/test path): no host evidence at all,
      // so the deterministic gate is inactive for this run.
      return { cwd, results: [], permissionMode: previousMode, executed: false };
    }
    return deps.runHostVerification({ cwd, permissionMode: permissionManager.getMode(), signal: deps.abortSignal });
  };

  notify(
    options.startTitle,
    options.startSummary({ criteria, startRound, coderModel, document }),
  );

  try {
    const result = await options.run({
      deps,
      document,
      requirement,
      criteria,
      startRound,
      maxRounds,
      coderModel,
      useSubagents,
      notify,
      useMode,
      callSubagent,
      ...(deps.runAgentTask ? { runAgentTask: deps.runAgentTask } : {}),
      verify,
    });
    if (!isCurrentSession()) return;
    const described = describeResult(result, criteria);
    // P1-6: if the spec was edited or replaced while the run was in flight,
    // this verdict belongs to the old document. Discard it instead of
    // resurrecting a stale requirement state onto the newer spec.
    if (await specStale()) {
      notify(
        "Spec",
        [
          "The spec was changed while this run was in progress, so its result was discarded.",
          "Re-approve the edited spec, then run a bare /specdev again.",
        ].join("\n"),
      );
      return;
    }
    if (!isCurrentSession()) return;
    await persistLoopOutcome(cwd, result);
    if (!isCurrentSession()) return;
    appendVerdictToHistory(deps, requirement, criteria, described);
    notify(described.title, `${described.summary}\n\n${described.detail}`);
  } catch (error) {
    if (!isCurrentSession()) return;
    const message = error instanceof Error ? error.message : String(error);
    const described = {
      status: "cancelled" as const,
      title: "Spec failed",
      summary: `The spec run stopped with an error: ${message}`,
      detail: formatVerdict(criteria, undefined),
    };
    // A crash is not a verdict: record it as not-passing, never as success.
    // But a mid-run spec edit makes even the crash state stale, so only
    // persist (and report) when the document the run started from is intact.
    if (await specStale()) {
      notify(
        "Spec",
        [
          `The spec run stopped with an error: ${message}`,
          "The spec changed mid-run, so no state was written back to it.",
          "Re-approve the edited spec, then run a bare /specdev again.",
        ].join("\n"),
      );
      return;
    }
    if (!isCurrentSession()) return;
    appendVerdictToHistory(deps, requirement, criteria, described);
    await persistRequirementState(cwd, (state) => ({
      ...state,
      phase: "cancelled",
      judgements: undefined,
    }));
    notify(described.title, `${described.summary}\n\n${described.detail}`);
  } finally {
    // Restore on every exit path: success, failure, cancellation.
    if (isCurrentSession() && permissionManager.getMode() !== previousMode) {
      permissionManager.setMode(previousMode);
      dispatch({ type: "SET_PERMISSION_MODE", mode: previousMode });
    }
    try {
      if (isCurrentSession()) await deps.persistSessionSnapshot(deps.historyRef.current);
    } catch {
      // Persistence is best-effort; the verdict is already in memory.
    }
  }
}

/**
 * Execute the saved spec: coder rounds under `bypass`, read-only review rounds,
 * then the verdict written back into the session.
 *
 * Permission mode is switched per call and always restored in `finally`, so a
 * failed, aborted or partially-completed run cannot leave the session elevated.
 */
export async function runSpecCommand(
  deps: SpecRunDeps,
  options: Pick<SpecRunOptions, "useSubagents"> = {},
): Promise<void> {
  await runSpecExecution(deps, {
    ...options,
    startTitle: "Spec run",
    startSummary: ({ criteria, coderModel }) =>
      `Running ${criteria.length} acceptance criterion/criteria with the coder model ${coderModel}.`,
    run: async ({ requirement, criteria, document, useMode, callSubagent, runAgentTask, useSubagents, verify }) => {
      // Round 1 hands the coder the requirement together with every criterion,
      // so it knows what will be judged. Later rounds receive the gap-retry
      // prompt, which already names only the unmet criteria.
      let coderRound = 0;
      return runRequirementLoop({
        task: requirement,
        criteria,
        // P1-3: the full clarified spec (scope / boundary / exclusions /
        // criteria) rides the retry prompts and the reviewer's verify prompt
        // as well, so the scope boundary never drops out of the loop.
        specMarkdown: document.rawMarkdown,
        // P1-4: host verification between coder and reviewer, plus the
        // deterministic gate that only a reviewer "all passed" is honoured.
        verify,
        // P1-4 (quality): the session cancel signal is checked between every
        // coder / host-verification / reviewer step, so an aborted run stops
        // before spawning the next sub-agent instead of continuing in the
        // background. The host verification executor also receives the same
        // signal, so an in-flight command is killed on cancel.
        ...(deps.abortSignal ? { signal: deps.abortSignal } : {}),
        runCoder: async (prompt) => {
          // The executor needs write permissions; the plan-mode default would
          // reject every edit.
          useMode("bypass");
          coderRound += 1;
          const coderPrompt = coderRound === 1
            ? buildSpecExecutionPrompt(document.rawMarkdown, criteria, requirement)
            : prompt;
          const coderRequest = buildSpecAgentRequest("coder", coderPrompt);
          return useSubagents
            ? callSubagent(coderRequest)
            : runAgentTask
              ? runAgentTask({ ...coderRequest, permissionMode: "bypass" })
              : Promise.reject(new Error("Direct SpecDev execution is unavailable."));
        },
        runReview: async (prompt) => {
          // The reviewer must never be able to modify the workspace, even
          // though its explicit tool list is already read-only.
          useMode("plan");
          const reviewerRequest = buildSpecAgentRequest("reviewer", prompt);
          return useSubagents
            ? callSubagent(reviewerRequest)
            : runAgentTask
              ? runAgentTask({ ...reviewerRequest, permissionMode: "plan" })
              : Promise.reject(new Error("Direct SpecDev review is unavailable."));
        },
      });
    },
  });
}
