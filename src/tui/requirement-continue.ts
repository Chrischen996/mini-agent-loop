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
//   - the verdict is appended to the session history and the requirement
//     phase is persisted, so a bare `/specdev` can be used again.

import type { CriterionJudgementSnapshot } from "../plan/document.ts";
import {
  buildGapRetryPrompt,
  DEFAULT_MAX_ROUNDS,
  type CriterionJudgement,
} from "../requirement/loop.ts";
import { buildSpecVerifyPrompt, parseAcceptanceCriteria } from "../requirement/spec.ts";
import { judgeReviewRound, type LoopResult } from "../requirement/session.ts";
import {
  runSpecExecution,
  specRoundBudgetExhaustedNotice,
  specContinueNotReadyNotice,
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
 * Continue a spec run from its gap report: one coder round against the unmet
 * criteria, one review, then the verdict written back into the session and
 * the plan document.
 */
export async function runSpecContinueCommand(deps: SpecRunDeps): Promise<void> {
  await runSpecExecution(deps, {
    // A gap report is already an approved run paused by failed criteria; do not
    // re-require approval after the user restored a missing coder binding.
    requireApproval: false,
    // A continuation only makes sense after a gap report; anything else means
    // there is nothing to resume.
    prepare: (document) => {
      const requirementState = document.requirement;
      if (!requirementState || requirementState.phase !== "gap-report") {
        return { stop: specContinueNotReadyNotice() };
      }
      const criteria = requirementState.criteria.length > 0
        ? requirementState.criteria
        : parseAcceptanceCriteria(document.rawMarkdown);
      const maxRounds = requirementState.maxRounds || DEFAULT_MAX_ROUNDS;
      const startRound = requirementState.round + 1;
      if (startRound > maxRounds) {
        return { stop: specRoundBudgetExhaustedNotice(requirementState.round, maxRounds) };
      }
      return {
        criteria,
        startRound,
        maxRounds,
      };
    },
    startTitle: "Spec continue",
    startSummary: ({ criteria, startRound, coderModel, document }) => {
      const gaps = deriveGaps(document.requirement?.judgements, criteria).length;
      return `Retrying ${gaps} unmet criterion/criteria in round ${startRound} with the coder model ${coderModel}.`;
    },
    run: async ({ document, requirement, criteria, startRound, maxRounds, useMode, callSubagent }) => {
      const carriedGaps = deriveGaps(document.requirement?.judgements, criteria);
      // The coder receives only the failing criteria plus the reviewer
      // evidence; passing work must not be redone.
      useMode("bypass");
      const coderReport = await callSubagent("coder", buildGapRetryPrompt(requirement, carriedGaps));
      // The reviewer judges every criterion again: previously passing criteria
      // must still hold after the fix round.
      useMode("plan");
      const verdictText = await callSubagent(
        "reviewer",
        // Same review prompt as the loop, so a continuation is judged exactly
        // like a normal round.
        buildSpecVerifyPrompt(criteria, coderReport),
      );
      const { result }: { result: LoopResult } = judgeReviewRound({
        verdictText,
        criteria,
        round: startRound,
        maxRounds,
      });
      return result;
    },
  });
}
