import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runRequirementLoop } from "../src/requirement/session.ts";

const PASS = (criteria: string[]) =>
  "```json\n" +
  JSON.stringify(criteria.map((c) => ({ criterion: c, passed: true, evidence: "ok" }))) +
  "\n```";

describe("runRequirementLoop", () => {
  it("finishes on round 1 when every criterion passes", async () => {
    const criteria = ["A", "B"];
    const result = await runRequirementLoop({
      task: "do it",
      criteria,
      runCoder: async () => "done",
      runReview: async () => PASS(criteria),
    });
    assert.equal(result.kind, "done");
    assert.equal(result.rounds, 1);
  });

  it("retries with only the failing criterion, then passes on round 2", async () => {
    const criteria = ["A", "B"];
    const prompts: string[] = [];
    let review = 0;
    const result = await runRequirementLoop({
      task: "do it",
      criteria,
      runCoder: async (p) => {
        prompts.push(p);
        return "report";
      },
      runReview: async () => {
        review++;
        if (review === 1) {
          return JSON.stringify([
            { criterion: "A", passed: true, evidence: "ok" },
            { criterion: "B", passed: false, evidence: "missing" },
          ]);
        }
        return PASS(criteria);
      },
    });
    assert.equal(result.kind, "done");
    assert.equal(result.rounds, 2);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1]!, /ONLY/);
    assert.match(prompts[1]!, /1\. B/);
    assert.doesNotMatch(prompts[1]!, /criterion A/);
  });

  it("returns a gap report when the round budget is spent", async () => {
    const criteria = ["A"];
    const result = await runRequirementLoop({
      task: "do it",
      criteria,
      runCoder: async () => "report",
      runReview: async () => JSON.stringify([{ criterion: "A", passed: false, evidence: "no" }]),
      maxRounds: 2,
    });
    assert.equal(result.kind, "gap-report");
    assert.equal(result.rounds, 2);
    if (result.kind === "gap-report") assert.equal(result.gaps[0]!.criterion, "A");
  });

  it("treats an unparseable verdict as failing, never as success", async () => {
    const result = await runRequirementLoop({
      task: "do it",
      criteria: ["A"],
      runCoder: async () => "report",
      runReview: async () => "no json here",
      maxRounds: 1,
    });
    assert.equal(result.kind, "gap-report");
  });

  it("treats a criterion missing from the verdict as failing", async () => {
    const result = await runRequirementLoop({
      task: "do it",
      criteria: ["A", "B"],
      runCoder: async () => "report",
      runReview: async () => JSON.stringify([{ criterion: "A", passed: true, evidence: "ok" }]),
      maxRounds: 1,
    });
    assert.equal(result.kind, "gap-report");
    if (result.kind === "gap-report") {
      assert.equal(result.gaps.length, 1);
      assert.equal(result.gaps[0]!.criterion, "B");
    }
  });

  it("stops when cancelled before the coder runs", async () => {
    const controller = new AbortController();
    controller.abort();
    let coderCalls = 0;
    const result = await runRequirementLoop({
      task: "do it",
      criteria: ["A"],
      runCoder: async () => {
        coderCalls++;
        return "";
      },
      runReview: async () => "",
      signal: controller.signal,
    });
    assert.equal(result.kind, "cancelled");
    assert.equal(coderCalls, 0);
  });
});
