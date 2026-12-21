/**
 * Requirement → execution → self-review loop (pure logic, no I/O).
 *
 * The planning model (current model) owns the requirement and the verdict.
 * The execution model (subagent `coder`) only performs code changes. This
 * module decides what happens after a review round:
 *   - all criteria passed        → done
 *   - gaps and rounds remaining  → retry with ONLY the failing criteria
 *   - gaps and no rounds left    → hand the gap report to the user
 */

export type CriterionJudgement = {
  criterion: string;
  passed: boolean;
  evidence: string;
};

export type ReviewDecision =
  | { kind: "done" }
  | { kind: "retry"; round: number; gaps: CriterionJudgement[] }
  | { kind: "gap-report"; gaps: CriterionJudgement[] };

export const DEFAULT_MAX_ROUNDS = 2;

/**
 * Parse the reviewer's JSON verdict. Accepts a bare JSON array or a fenced
 * ```json block. Returns undefined when the shape is invalid, so the caller
 * can treat an unparseable review as a failed review rather than a pass.
 */
export function parseJudgements(text: string): CriterionJudgement[] | undefined {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1]! : text).trim();
  const start = candidate.indexOf("[");
  const end = candidate.lastIndexOf("]");
  if (start < 0 || end <= start) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const out: CriterionJudgement[] = [];
  for (const item of parsed) {
    if (
      typeof item !== "object" || item === null ||
      typeof (item as CriterionJudgement).criterion !== "string" ||
      typeof (item as CriterionJudgement).passed !== "boolean"
    ) {
      return undefined;
    }
    const j = item as CriterionJudgement;
    out.push({
      criterion: j.criterion,
      passed: j.passed,
      evidence: typeof j.evidence === "string" ? j.evidence : "",
    });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Decide the next step after review round `round` (1-based).
 * An empty or unparseable verdict is treated as all criteria failing, so the
 * loop never reports success without evidence.
 */
export function decideNextRound(
  judgements: CriterionJudgement[] | undefined,
  round: number,
  maxRounds: number = DEFAULT_MAX_ROUNDS,
  criteria: string[] = [],
): ReviewDecision {
  if (!judgements) {
    const gaps = criteria.map((criterion) => ({
      criterion,
      passed: false,
      evidence: "review verdict could not be parsed",
    }));
    return round < maxRounds
      ? { kind: "retry", round: round + 1, gaps }
      : { kind: "gap-report", gaps };
  }
  const gaps = judgements.filter((j) => !j.passed);
  if (gaps.length === 0) return { kind: "done" };
  return round < maxRounds
    ? { kind: "retry", round: round + 1, gaps }
    : { kind: "gap-report", gaps };
}

/**
 * Fill in any criterion the verdict left out as failing, keeping the parsed
 * evidence. A missing or unparseable verdict must never read as a pass, so
 * this is the single normalization used by every caller.
 */
export function normalizeJudgements(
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

 /** Prompt for a retry round: the coder sees only the failing criteria. */
export function buildGapRetryPrompt(
  task: string,
  gaps: CriterionJudgement[],
  specMarkdown?: string,
): string {
  const specBlock = specMarkdown?.trim()
    ? ["完整规格（范围/边界/排除项/验收标准，以此为修复依据）：", specMarkdown.trim(), ""]
    : [];
  const lines = gaps.map((g, i) => `${i + 1}. ${g.criterion}\n   Reviewer evidence: ${g.evidence || "(none)"}`);
  return [
    "Fix ONLY the following unmet acceptance criteria. Do not redo or change passing work.",
    "",
    `Original task: ${task}`,
    "",
    ...specBlock,
    "Unmet criteria:",
    ...lines,
    "",
    "When done, list the files you changed.",
  ].join("\n");
}
