// Gap continuation for a bare `/specdev`: resume a spec run that ended
// with a gap report.
//
// Kept in a separate module from `runSpecCommand` so the two executors share
// helpers (permission bridging, verdict reporting, persistence) without
// growing one file. The semantics mirror the final round of a spec run:
//
//   - the saved plan must carry `requirement.phase === "gap-report"`, i.e. a
//     previous run ended with failing criteria;
//   - the gaps are the stored judgements with `passed === false`; when the
//     stored state has none, every criterion is retried instead;
//   - one coder round (gap-retry prompt) under `bypass` permissions, one
//     read-only review round, then the same done/gap-report decision with the
//     run's original `maxRounds` budget;
//   - the verdict is appended to the session history and the requirement
//     phase is persisted, so a bare `/specdev` can be used again.

import type { PermissionMode } from "../permissions.ts";
import type { PlanDocument, CriterionJudgementSnapshot } from "../plan/document.ts";
import { loadPlanDocument } from "../plan/index.ts";
import {
  buildGapRetryPrompt,
  decideNextRound,
  DEFAULT_MAX_ROUNDS,
  type CriterionJudgement,
} from "../requirement/loop.ts";
import {
  buildSpecVerifyPrompt,
  parseAcceptanceCriteria,
  parseJudgements,
  verdictCoversAll,
} from "../requirement/spec.ts";
import type { LoopResult } from "../requirement/session.ts";
import {
  appendVerdictToHistory,
  checkCoderModelBinding,
  describeResult,
  formatVerdict,
  missingSpecNotice,
  persistRequirementState,
  readSubagentResult,
  specContinueNotReadyNotice,
  specWithoutCriteriaNotice,
  type SpecRunDeps,
} from "./requirement-commands.ts";

/**
 * The gaps a continue round must fix: the stored failed judgements, or — when
 * the previous run persisted none — every criterion, so nothing silently
 * passes without being re-checked.
 */
function deriveGaps(
  judgements: CriterionJudgementSnapshot[] | undefined,
  criteria: string[],
): CriterionJudgement[] {
  const failed = judgements?.filter((judgement) => !judgement.passed) ?? [];
  if (failed.length > 0) return failed;
  return criteria.map((criterion) => ({
    criterion,
    passed: false,
    evidence: "carried over from the previous gap report",
  }));
}

/** Fill in any criterion the verdict left out as failing (mirrors session.ts). */
function normalizeVerdict(
  parsed: CriterionJudgement[] | undefined,
  criteria: string[],
): CriterionJudgement[] {
  return criteria.map(
    (criterion) =>
      parsed?.find((judgement) => judgement.criterion.trim() === criterion.trim()) ?? {
        criterion,
        passed: false,
        evidence: parsed ? "missing from verdict" : "review verdict could not be parsed",
      },
  );
}

/**
 * Continue a spec run from its gap report: one coder round against the unmet
 * criteria, one review, then the verdict written back into the session and
 * the plan document. Permission mode is switched per call and always restored
 * in `finally`, exactly like `runSpecCommand`.
 */
export async function runSpecContinueCommand(deps: SpecRunDeps): Promise<void> {
  const { dispatch, cwd } = deps;
  const notify = (title: string, text: string): void => {
    dispatch({ type: "ADD_NOTICE", title, text });
  };

  const coderConfig = deps.localRoleLlmConfigsRef.current.coder;
  if (!coderConfig) {
    await checkCoderModelBinding(deps);
    return;
  }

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
  const requirementState = document.requirement;
  if (!requirementState || requirementState.phase !== "gap-report") {
    deps.setInput("");
    notify("Spec", specContinueNotReadyNotice());
    return;
  }
  const criteria = requirementState.criteria.length > 0
    ? requirementState.criteria
    : parseAcceptanceCriteria(document.rawMarkdown);
  if (criteria.length === 0) {
    deps.setInput("");
    notify("Spec", specWithoutCriteriaNotice());
    return;
  }
  const carriedGaps = deriveGaps(requirementState.judgements, criteria);
  const startRound = requirementState.round + 1;
  const maxRounds = requirementState.maxRounds || DEFAULT_MAX_ROUNDS;

  deps.setInput("");
  const requirement = document.prompt;
  // Record that the continue round started, so /plan-show shows progress if
  // the session dies mid-run. Best-effort, like every persistence call here.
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
    "Spec continue",
    `Retrying ${carriedGaps.length} unmet criterion/criteria in round ${startRound} with the coder model ${coderConfig.model}.`,
  );

  try {
    // The coder receives only the failing criteria plus the reviewer evidence;
    // passing work must not be redone.
    useMode("bypass");
    const coderReport = await callSubagent("coder", buildGapRetryPrompt(requirement, carriedGaps));
    // The reviewer judges every criterion again: previously passing criteria
    // must still hold after the fix round.
    useMode("plan");
    const verdictText = await callSubagent("reviewer", buildSpecVerifyPrompt(criteria, coderReport));
    const parsed = parseJudgements(verdictText);
    const judgements = verdictCoversAll(parsed, criteria)
      ? parsed!
      : normalizeVerdict(parsed, criteria);
    // Same decision rule as the loop's last round, with the same maxRounds:
    // all pass → done, anything else stays a gap report for the next continue.
    const decision = decideNextRound(judgements, startRound, maxRounds, criteria);
    const result: LoopResult = decision.kind === "done"
      ? { kind: "done", rounds: startRound, judgements }
      : { kind: "gap-report", rounds: startRound, gaps: decision.gaps };
    const described = describeResult(result, criteria);
    await persistRequirementState(cwd, (state) =>
      result.kind === "done"
        ? { ...state, phase: "done", round: result.rounds, judgements: result.judgements }
        : { ...state, phase: "gap-report", round: result.rounds, judgements: result.gaps },
    );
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
    await persistRequirementState(cwd, (state) => ({ ...state, phase: "cancelled" }));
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
