/**
 * Requirement → execution → self-review controller.
 *
 * Pure orchestration: the coder and reviewer are injected as functions, so the
 * loop can be tested without the TUI. Permission switching (bypass for the
 * coder, read-only for the reviewer) is the caller's job and must be restored
 * in a finally block there.
 */

import {
  buildGapRetryPrompt,
  decideNextRound,
  DEFAULT_MAX_ROUNDS,
  type CriterionJudgement,
} from "./loop.ts";
import { buildSpecVerifyPrompt, parseJudgements, verdictCoversAll } from "./spec.ts";

export type RunCoder = (prompt: string) => Promise<string>;
export type RunReview = (prompt: string) => Promise<string>;

export type LoopResult =
  | { kind: "done"; rounds: number; judgements: CriterionJudgement[] }
  | { kind: "gap-report"; rounds: number; gaps: CriterionJudgement[] }
  | { kind: "cancelled"; rounds: number };

export type LoopOptions = {
  task: string;
  criteria: string[];
  runCoder: RunCoder;
  runReview: RunReview;
  maxRounds?: number;
  signal?: AbortSignal;
};

/**
 * Run coder → review rounds until every criterion passes, the round budget is
 * spent, or the run is cancelled. A missing or unparseable verdict counts as
 * failing, so success is never reported without evidence.
 */
export async function runRequirementLoop(opts: LoopOptions): Promise<LoopResult> {
  const maxRounds = opts.maxRounds ?? DEFAULT_MAX_ROUNDS;
  let prompt = opts.task;
  let round = 1;

  for (;;) {
    if (opts.signal?.aborted) return { kind: "cancelled", rounds: round - 1 };

    const coderReport = await opts.runCoder(prompt);
    if (opts.signal?.aborted) return { kind: "cancelled", rounds: round };

    const verdictText = await opts.runReview(buildSpecVerifyPrompt(opts.criteria, coderReport));
    if (opts.signal?.aborted) return { kind: "cancelled", rounds: round };

    const parsed = parseJudgements(verdictText);
    const judgements = verdictCoversAll(parsed, opts.criteria)
      ? parsed!
      : normalize(parsed, opts.criteria);

    const decision = decideNextRound(judgements, round, maxRounds, opts.criteria);
    if (decision.kind === "done") {
      return { kind: "done", rounds: round, judgements };
    }
    if (decision.kind === "gap-report") {
      return { kind: "gap-report", rounds: round, gaps: decision.gaps };
    }
    prompt = buildGapRetryPrompt(opts.task, decision.gaps);
    round = decision.round;
  }
}

/** Fill in any criterion the verdict left out as failing, keeping parsed evidence. */
function normalize(
  parsed: CriterionJudgement[] | undefined,
  criteria: string[],
): CriterionJudgement[] {
  return criteria.map(
    (criterion) =>
      parsed?.find((j) => j.criterion.trim() === criterion.trim()) ?? {
        criterion,
        passed: false,
        evidence: parsed ? "missing from verdict" : "review verdict could not be parsed",
      },
  );
}
