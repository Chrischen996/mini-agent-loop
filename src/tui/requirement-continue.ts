// Gap continuation for a bare `/specdev`: resume a spec run that ended
// with a gap report.
//
// The scaffolding (guards, permission switching, verdict reporting, error and
// `finally` handling) lives in `runSpecExecution`; this module only supplies
// what makes a continuation different:
//
//   - the saved plan must carry `requirement.phase === "gap-report"`, i.e. a
//     previous run ended with failing criteria;
//   - the gaps are the stored judgements with `passed === false`; when the
//     stored state has none, every criterion is retried instead;
//   - one coder round (gap-retry prompt) under `bypass` permissions, one
//     read-only review round, then the same done/gap-report decision with the
//     run's original `maxRounds` budget;
//   - the single post-budget repair round is reserved atomically: before the
//     repair coder launches, `{phase:"running", round:maxRounds+1,
//     repairUsed:true}` is persisted via the strict path, so a crash or
//     cancel after the reservation still consumes the budget and the repair
//     round can never be replayed;
//   - the verdict is appended to the session history and the requirement
//     phase is persisted, so a bare `/specdev` can be used again.

import type { CriterionJudgementSnapshot, PlanDocument } from "../plan/document.ts";
import {
  buildGapRetryPrompt,
  DEFAULT_MAX_ROUNDS,
  type CriterionJudgement,
} from "../requirement/loop.ts";
import { buildSpecVerifyPrompt, parseAcceptanceCriteria } from "../requirement/spec.ts";
import { formatVerificationReport } from "../requirement/verification.ts";
import { judgeReviewRound, type LoopResult } from "../requirement/session.ts";
import {
  buildSpecAgentRequest,
  persistRequirementStateStrict,
  runSpecExecution,
  specContinueNotReadyNotice,
  specRepairBudgetExhaustedNotice,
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

/**
 * Gating table for a gap-report continuation:
 *
 *   | stored state                              | outcome                                  |
 *   |-------------------------------------------|------------------------------------------|
 *   | phase !== "gap-report" (incl. "done")     | stop: nothing to continue                |
 *   | repairUsed === true                       | stop: the repair round already consumed  |
 *   | round + 1 <= maxRounds                    | continue in the original budget          |
 *   | round + 1 > maxRounds (initial gap report) | grant exactly one repair round           |
 *
 * The repair round is not part of `maxRounds`: it is the single post-budget
 * make-up round. Whether the granted round is that post-budget make-up round
 * (`startRound > maxRounds`) is what triggers the strict, all-or-nothing
 * reservation inside `run`, just before the repair coder launches.
 */
function prepareContinuation(
  document: PlanDocument,
): {
  criteria: string[];
  startRound: number;
  maxRounds: number;
} | { stop: string } {
  const requirementState = document.requirement;
  if (!requirementState || requirementState.phase !== "gap-report") {
    return { stop: specContinueNotReadyNotice() };
  }
  // The one repair round is strictly spent once reserved — it is never
  // replayed, even after a crash or cancel.
  if (requirementState.repairUsed === true) {
    return { stop: specRepairBudgetExhaustedNotice() };
  }
  const criteria = requirementState.criteria.length > 0
    ? requirementState.criteria
    : parseAcceptanceCriteria(document.rawMarkdown);
  const maxRounds = requirementState.maxRounds || DEFAULT_MAX_ROUNDS;
  const startRound = requirementState.round + 1;
  return { criteria, startRound, maxRounds };
}

/**
 * Continue a spec run from its gap report: one coder round against the unmet
 * criteria, one review, then the verdict written back into the session and
 * the plan document.
 */
export async function runSpecContinueCommand(
  deps: SpecRunDeps,
  options: { useSubagents?: boolean } = {},
): Promise<void> {
  await runSpecExecution(deps, {
    ...options,
    // P1-6: no approval bypass — the shared gate in runSpecExecution now
    // requires document.status === "approved" for a continuation too. After
    // /plan-edit the plan is pending and the requirement state is cleared, so
    // a bare /specdev takes the fresh path and re-enters the approval gate.
    prepare: (document) => {
      const prepared = prepareContinuation(document);
      if ("stop" in prepared) return prepared;
      // The shared start-state persistence is best-effort; the repair-round
      // reservation happens inside `run`, strictly, before its coder.
      return prepared;
    },
    startTitle: "Spec continue",
    startSummary: ({ criteria, startRound, coderModel, document }) => {
      const gaps = deriveGaps(document.requirement?.judgements, criteria).length;
      return `Retrying ${gaps} unmet criterion/criteria in round ${startRound} with the coder model ${coderModel}.`;
    },
    run: async ({ deps, document, requirement, criteria, startRound, maxRounds, useMode, callSubagent, runAgentTask, useSubagents, verify }) => {
      const carriedGaps = deriveGaps(document.requirement?.judgements, criteria);
      // The coder receives only the failing criteria plus the reviewer
      // evidence; passing work must not be redone.
      useMode("bypass");
      if (deps.abortSignal?.aborted) {
        return { kind: "cancelled" as const, rounds: startRound - 1 };
      }
      if (startRound > maxRounds) {
        // Atomic reservation of the one repair round: persisted strictly
        // (all-or-nothing) BEFORE the coder launches. A failed write stops
        // the round without consuming the budget; a crash or cancel after
        // this point leaves repairUsed=true, so the round is not replayable.
        await persistRequirementStateStrict(deps.cwd, (state) => ({
          ...state,
          phase: "running",
          round: startRound,
          repairUsed: true,
        }));
      }
      const coderPrompt = buildGapRetryPrompt(requirement, carriedGaps, document.rawMarkdown);
      const coderRequest = buildSpecAgentRequest("coder", coderPrompt);
      const coderReport = useSubagents
        ? await callSubagent(coderRequest)
        : runAgentTask
          ? await runAgentTask({ ...coderRequest, permissionMode: "bypass" })
          : (() => { throw new Error("Direct SpecDev execution is unavailable."); })();
      // P1-4: the host runs the whitelisted verification commands BEFORE the
      // reviewer, so the reviewer judges against real test output. The shared
      // verification callback uses bypass while the coder phase is active,
      // then the reviewer switches back to plan mode. The session cancel
      // signal is forwarded to the host, so an in-flight process tree is
      // killed on abort.
      const verification = await verify();
      // Cancelled between the coder and the reviewer: stop now rather than
      // spawning the reviewer for a run the user has abandoned.
      if (deps.abortSignal?.aborted) {
        return { kind: "cancelled" as const, rounds: startRound };
      }
      const hostReport = verification.results.length > 0
        ? formatVerificationReport(verification.results)
        : undefined;
      // The reviewer judges every criterion again: previously passing criteria
      // must still hold after the fix round.
      useMode("plan");
      const reviewPrompt = buildSpecVerifyPrompt(criteria, coderReport, document.rawMarkdown, hostReport);
      const reviewerRequest = buildSpecAgentRequest("reviewer", reviewPrompt);
      const verdictText = useSubagents
        ? await callSubagent(reviewerRequest)
        : runAgentTask
          ? await runAgentTask({ ...reviewerRequest, permissionMode: "plan" })
          : (() => { throw new Error("Direct SpecDev review is unavailable."); })();
      const { result }: { result: LoopResult } = judgeReviewRound({
        verdictText,
        criteria,
        round: startRound,
        maxRounds,
        // P1-4: deterministic gate — the verdict only stands when every
        // required host command actually passed.
        verification,
      });
      return result;
    },
  });
}
