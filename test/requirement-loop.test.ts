import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildGapRetryPrompt,
  decideNextRound,
  parseJudgements,
} from "../src/requirement/loop.ts";

describe("parseJudgements", () => {
  it("parses a fenced JSON verdict", () => {
    const text = '```json\n[{"criterion":"A","passed":true,"evidence":"ok"}]\n```';
    assert.deepEqual(parseJudgements(text), [{ criterion: "A", passed: true, evidence: "ok" }]);
  });

  it("parses a bare array embedded in prose", () => {
    const text = 'Verdict: [{"criterion":"B","passed":false}] end';
    assert.deepEqual(parseJudgements(text), [{ criterion: "B", passed: false, evidence: "" }]);
  });

  it("rejects malformed or empty verdicts", () => {
    assert.equal(parseJudgements("no json here"), undefined);
    assert.equal(parseJudgements('[{"criterion":"A"}]'), undefined);
    assert.equal(parseJudgements("[]"), undefined);
  });
});

describe("decideNextRound", () => {
  const pass = { criterion: "A", passed: true, evidence: "" };
  const fail = { criterion: "B", passed: false, evidence: "missing" };

  it("finishes when every criterion passes", () => {
    assert.deepEqual(decideNextRound([pass], 1), { kind: "done" });
  });

  it("retries with only the failing criteria in round 1", () => {
    assert.deepEqual(decideNextRound([pass, fail], 1), { kind: "retry", round: 2, gaps: [fail] });
  });

  it("returns a gap report after the last round", () => {
    assert.deepEqual(decideNextRound([pass, fail], 2), { kind: "gap-report", gaps: [fail] });
  });

  it("treats an unparseable verdict as all criteria failing", () => {
    const decision = decideNextRound(undefined, 1, 2, ["X"]);
    assert.equal(decision.kind, "retry");
    if (decision.kind === "retry") assert.equal(decision.gaps[0]!.passed, false);
  });
});

describe("buildGapRetryPrompt", () => {
  it("names only the unmet criteria", () => {
    const prompt = buildGapRetryPrompt("add feature", [
      { criterion: "B", passed: false, evidence: "missing" },
    ]);
    assert.match(prompt, /ONLY/);
    assert.match(prompt, /1\. B/);
    assert.doesNotMatch(prompt, /criterion A/);
  });
});
