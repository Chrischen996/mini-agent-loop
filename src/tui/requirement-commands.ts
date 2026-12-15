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
//   - the reviewer runs with plan (read-only) permissions and the `reviewer`
//     sub-agent profile, so it cannot modify the workspace;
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
import { loadProfileStore, resolveProfileStorePath } from "../profile-store.ts";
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

/** Notice shown when the original round budget has already been spent. */
export function specRoundBudgetExhaustedNotice(round: number, maxRounds: number): string {
  return [
    `The spec round budget is already spent (${round}/${maxRounds}).`,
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
  dispatch: Dispatch<TuiAction>;
  setInput: (value: string) => void;
  historyRef: MutableRefObject<AgentMessage[]>;
  localRoleLlmConfigsRef: MutableRefObject<Record<string, LlmConfig>>;
  getPermissionManager: () => PermissionManager;
  runDirectToolRef: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  persistSessionSnapshot: (messages: AgentMessage[], config?: LlmConfig) => Promise<void>;
};

/** Extract the text (and error flag) of a direct `subagent` tool call. */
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

/** Verdict lines for gap reports: list only the criteria that still fail. */
export function formatGaps(criteria: string[], gaps: CriterionJudgement[]): string {
  const lines: string[] = [];
  for (const gap of gaps) {
    if (gap.passed) continue;
    const index = criteria.findIndex((criterion) => criterion.trim() === gap.criterion.trim());
    if (index < 0) continue;
    const evidence = gap.evidence?.trim();
    lines.push(`${index + 1}. [FAIL] ${gap.criterion}${evidence ? ` — ${evidence}` : ""}`);
  }
  return lines.join("\n");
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
  notify: (title: string, text: string) => void;
  /** Switch the session permission mode, keeping the UI in sync. */
  useMode: (mode: PermissionMode) => void;
  /** Run one sub-agent turn and return its report, throwing on error. */
  callSubagent: (profile: "coder" | "reviewer", task: string) => Promise<string>;
};

/** Guards that run after the plan loaded; `stop` aborts with a notice. */
export type SpecRunPreparation =
  | { criteria: string[]; startRound: number; maxRounds: number }
  | { stop: string };

export type SpecRunOptions = {
  /** Skip the approved-plan gate (used only by an already-approved continuation). */
  requireApproval?: boolean;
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
  const notify = (title: string, text: string): void => {
    dispatch({ type: "ADD_NOTICE", title, text });
  };

  let document: PlanDocument | null;
  try {
    document = await loadPlanDocument(cwd);
  } catch (error) {
    deps.setInput("");
    notify("Spec error", error instanceof Error ? error.message : String(error));
    return;
  }
  if (!document) {
    deps.setInput("");
    notify("Spec", missingSpecNotice());
    return;
  }

  const approvalGate = options.requireApproval === false
    ? undefined
    : document.status === "approved"
      ? undefined
      : specNotApprovedNotice(document.status);
  if (approvalGate) {
    deps.setInput("");
    notify("Spec", approvalGate);
    return;
  }

  const coderConfig = deps.localRoleLlmConfigsRef.current.coder;
  if (!coderConfig) {
    await checkCoderModelBinding(deps);
    return;
  }

  const prepared: SpecRunPreparation = options.prepare
    ? options.prepare(document)
    : {
        criteria: parseAcceptanceCriteria(document.rawMarkdown),
        startRound: 0,
        maxRounds: DEFAULT_MAX_ROUNDS,
      };
  if ("stop" in prepared) {
    deps.setInput("");
    notify("Spec", prepared.stop);
    return;
  }
  const { criteria, startRound, maxRounds } = prepared;
  if (criteria.length === 0) {
    deps.setInput("");
    notify("Spec", specWithoutCriteriaNotice());
    return;
  }

  deps.setInput("");
  const requirement = document.prompt;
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

  const permissionManager = deps.getPermissionManager();
  const previousMode: PermissionMode = permissionManager.getMode();

  const useMode = (mode: PermissionMode): void => {
    if (permissionManager.getMode() === mode) return;
    permissionManager.setMode(mode);
    dispatch({ type: "SET_PERMISSION_MODE", mode });
  };

  const callSubagent = async (profile: "coder" | "reviewer", task: string): Promise<string> => {
    const raw = await deps.runDirectToolRef("subagent", {
      profile,
      task,
      runInBackground: false,
    });
    const { text, isError } = readSubagentResult(raw);
    if (isError) throw new Error(text || `${profile} sub-agent failed`);
    return text;
  };

  notify(
    options.startTitle,
    options.startSummary({ criteria, startRound, coderModel: coderConfig.model, document }),
  );

  try {
    const result = await options.run({
      deps,
      document,
      requirement,
      criteria,
      startRound,
      maxRounds,
      coderModel: coderConfig.model,
      notify,
      useMode,
      callSubagent,
    });
    const described = describeResult(result, criteria);
    await persistLoopOutcome(cwd, result);
    appendVerdictToHistory(deps, requirement, criteria, described);
    notify(described.title, `${described.summary}\n\n${described.detail}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const described = {
      status: "cancelled" as const,
      title: "Spec failed",
      summary: `The spec run stopped with an error: ${message}`,
      detail: formatVerdict(criteria, undefined),
    };
    // A crash is not a verdict: record it as not-passing, never as success.
    appendVerdictToHistory(deps, requirement, criteria, described);
    await persistRequirementState(cwd, (state) => ({
      ...state,
      phase: "cancelled",
      judgements: undefined,
    }));
    notify(described.title, `${described.summary}\n\n${described.detail}`);
  } finally {
    // Restore on every exit path: success, failure, cancellation.
    if (permissionManager.getMode() !== previousMode) {
      permissionManager.setMode(previousMode);
      dispatch({ type: "SET_PERMISSION_MODE", mode: previousMode });
    }
    try {
      await deps.persistSessionSnapshot(deps.historyRef.current);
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
export async function runSpecCommand(deps: SpecRunDeps): Promise<void> {
  await runSpecExecution(deps, {
    startTitle: "Spec run",
    startSummary: ({ criteria, coderModel }) =>
      `Running ${criteria.length} acceptance criterion/criteria with the coder model ${coderModel}.`,
    run: async ({ requirement, criteria, useMode, callSubagent }) => {
      // Round 1 hands the coder the requirement together with every criterion,
      // so it knows what will be judged. Later rounds receive the gap-retry
      // prompt, which already names only the unmet criteria.
      let coderRound = 0;
      return runRequirementLoop({
        task: requirement,
        criteria,
        runCoder: async (prompt) => {
          // The executor needs write permissions; the plan-mode default would
          // reject every edit.
          useMode("bypass");
          coderRound += 1;
          return callSubagent(
            "coder",
            coderRound === 1 ? buildSpecExecutionPrompt(requirement, criteria) : prompt,
          );
        },
        runReview: async (prompt) => {
          // The reviewer must never be able to modify the workspace, even
          // though its profile is already read-only.
          useMode("plan");
          return callSubagent("reviewer", prompt);
        },
      });
    },
  });
}
