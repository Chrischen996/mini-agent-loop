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
  normalizeJudgements,
  parseJudgements,
  type CriterionJudgement,
} from "./loop.ts";
import { buildSpecVerifyPrompt, verdictCoversAll } from "./spec.ts";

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
      : normalizeJudgements(parsed, opts.criteria);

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

/**
 * Judge one review verdict against the criteria and decide the next step.
 *
 * Shared by the round loop above and the gap-continuation executor so both
 * apply the same rules: an unparseable or incomplete verdict never counts as
 * a pass, and the round budget decides retry vs. gap report.
 */
export function judgeReviewRound(input: {
  verdictText: string;
  criteria: string[];
  round: number;
  maxRounds?: number;
}): { judgements: CriterionJudgement[]; result: LoopResult } {
  const { verdictText, criteria, round } = input;
  const maxRounds = input.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const parsed = parseJudgements(verdictText);
  const judgements = verdictCoversAll(parsed, criteria)
    ? parsed!
    : normalizeJudgements(parsed, criteria);
  const decision = decideNextRound(judgements, round, maxRounds, criteria);
  if (decision.kind === "done") {
    return { judgements, result: { kind: "done", rounds: round, judgements } };
  }
  // Both a retry and an exhausted budget mean the criteria still fail. A
  // single-round caller reports the gaps; the loop above decides on its own.
  return { judgements, result: { kind: "gap-report", rounds: round, gaps: decision.gaps } };
}

