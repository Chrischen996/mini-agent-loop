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
import {
  buildVerificationRetryInstruction,
  formatVerificationReport,
  type VerificationReport,
  verificationGap,
  verificationGateBlocked,
} from "./verification.ts";

export type RunCoder = (prompt: string) => Promise<string>;
export type RunReview = (prompt: string) => Promise<string>;
/** The host's verification step: runs the whitelisted commands for this round. */
export type RunHostVerification = () => Promise<VerificationReport>;

export type LoopResult =
  | { kind: "done"; rounds: number; judgements: CriterionJudgement[] }
  | { kind: "gap-report"; rounds: number; gaps: CriterionJudgement[] }
  | { kind: "cancelled"; rounds: number };

export type LoopOptions = {
  task: string;
  criteria: string[];
  /** The full clarified spec markdown (scope / boundary / exclusions / criteria).
   *  When provided, the coder's retry prompt and the reviewer's verify prompt
   *  both carry it, so no scope information is lost between rounds. */
  specMarkdown?: string;
  runCoder: RunCoder;
  runReview: RunReview;
  /**
   * P1-4 host verification. When provided, the host runs its whitelisted
   * commands between the coder and the reviewer each round. A round may only
   * end `done` when every required command actually passed; the reviewer's
   * verdict alone is not enough. Omit to run without host verification.
   */
  verify?: RunHostVerification;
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

    // P1-4: the host runs the whitelisted commands BEFORE the reviewer, so the
    // reviewer judges against real test output, and a failing/skipped command
    // can force the round to a gap report regardless of the reviewer's answer.
    let verification: VerificationReport | undefined;
    if (opts.verify) {
      verification = await opts.verify();
      if (opts.signal?.aborted) return { kind: "cancelled", rounds: round };
    }
    const hostReport = verification
      ? formatVerificationReport(verification.results)
      : undefined;

    const verdictText = await opts.runReview(buildSpecVerifyPrompt(opts.criteria, coderReport, opts.specMarkdown, hostReport));
    if (opts.signal?.aborted) return { kind: "cancelled", rounds: round };

    const parsed = parseJudgements(verdictText);
    const judgements = verdictCoversAll(parsed, opts.criteria)
      ? parsed!
      : normalizeJudgements(parsed, opts.criteria);

    const decision = decideNextRound(judgements, round, maxRounds, opts.criteria);
    if (decision.kind === "done") {
      // Deterministic gate: a reviewer "all passed" is only honoured when the
      // host actually ran its required commands and every one passed. A
      // read-only (plan) run executed nothing, so it neither passes nor blocks
      // on test evidence — only a real failed/skipped run forces a gap report.
      if (verification && verificationGateBlocked(verification)) {
        const gaps = [
          ...judgements.filter((judgement) => !judgement.passed),
          verificationGap(verification.results),
        ];
        return { kind: "gap-report", rounds: round, gaps };
      }
      return { kind: "done", rounds: round, judgements };
    }
    if (decision.kind === "gap-report") {
      return { kind: "gap-report", rounds: round, gaps: decision.gaps };
    }
    const baseRetry = buildGapRetryPrompt(opts.task, decision.gaps, opts.specMarkdown);
    const verificationInstruction = verification
      ? buildVerificationRetryInstruction(verification.results)
      : "";
    prompt = verificationInstruction
      ? `${baseRetry}\n\n${verificationInstruction}`
      : baseRetry;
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
  /** P1-4 host verification report for this round. When present and it executed
   *  commands, a reviewer "all passed" verdict is only accepted if every
   *  required command passed; a real failed/skipped run forces a gap report. */
  verification?: VerificationReport;
}): { judgements: CriterionJudgement[]; result: LoopResult } {
  const { verdictText, criteria, round } = input;
  const maxRounds = input.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const parsed = parseJudgements(verdictText);
  const judgements = verdictCoversAll(parsed, criteria)
    ? parsed!
    : normalizeJudgements(parsed, criteria);
  const decision = decideNextRound(judgements, round, maxRounds, criteria);
  if (decision.kind === "done") {
    // Deterministic gate: a reviewer "all passed" is only honoured when the host
    // actually ran its required commands and every one of them passed.
    if (input.verification && verificationGateBlocked(input.verification)) {
      const gaps = [
        ...judgements.filter((judgement) => !judgement.passed),
        verificationGap(input.verification.results),
      ];
      return { judgements, result: { kind: "gap-report", rounds: round, gaps } };
    }
    return { judgements, result: { kind: "done", rounds: round, judgements } };
  }
  // Both a retry and an exhausted budget mean the criteria still fail. A
  // single-round caller reports the gaps; the loop above decides on its own.
  return { judgements, result: { kind: "gap-report", rounds: round, gaps: decision.gaps } };
}

