import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildSpecVerifyPrompt,
  decorateSpecClarificationQuestion,
  parseAcceptanceCriteria,
  shouldRetrySpecClarification,
  SPEC_CLARIFICATION_TITLE,
  SPEC_CLARIFY_SUFFIX,
  verdictCoversAll,
} from "../src/requirement/spec.ts";

describe("parseAcceptanceCriteria", () => {
  it("reads checkbox, bullet and numbered items under 验收标准 only", () => {
    const md = [
      "## 需求",
      "- 这一行不是验收标准",
      "## 验收标准",
      "- [ ] 命令 /spec 可用",
      "- 第二条",
      "3. 第三条",
      "## 文件",
      "- src/x.ts",
    ].join("\n");
    assert.deepEqual(parseAcceptanceCriteria(md), ["命令 /spec 可用", "第二条", "第三条"]);
  });

  it("returns an empty list when the section is missing", () => {
    assert.deepEqual(parseAcceptanceCriteria("## 需求\n- 做点什么"), []);
  });
});

describe("verdictCoversAll", () => {
  const criteria = ["A", "B"];

  it("passes only when every criterion is present and passed", () => {
    assert.equal(
      verdictCoversAll(
        [
          { criterion: "A", passed: true, evidence: "" },
          { criterion: "B", passed: true, evidence: "" },
        ],
        criteria,
      ),
      true,
    );
  });

  it("treats a missing criterion as a gap", () => {
    assert.equal(verdictCoversAll([{ criterion: "A", passed: true, evidence: "" }], criteria), false);
  });

  it("treats an absent verdict as a gap", () => {
    assert.equal(verdictCoversAll(undefined, criteria), false);
  });
});

describe("buildSpecVerifyPrompt", () => {
  it("lists every criterion and asks for a JSON verdict", () => {
    const prompt = buildSpecVerifyPrompt(["A", "B"], "done");
    assert.match(prompt, /1\. A/);
    assert.match(prompt, /2\. B/);
    assert.match(prompt, /```json/);
  });
});

describe("spec clarification cards", () => {
  it("sets a deterministic title and recommends the first option when metadata is missing", () => {
    const event = decorateSpecClarificationQuestion({
      type: "user_question",
      question: "Which cache should this use?",
      options: ["Redis", "in-memory"],
    });
    assert.equal(event.title, SPEC_CLARIFICATION_TITLE);
    assert.deepEqual(event.recommended, [0]);
    assert.equal(event.workflow, "specdev-clarification");
  });

  it("preserves the model's recommendation and skips recommendations for free-form questions", () => {
    const recommended = decorateSpecClarificationQuestion({
      type: "user_question",
      question: "Which cache?",
      options: ["Redis", "SQLite"],
      recommended: [1],
    });
    assert.deepEqual(recommended.recommended, [1]);

    const freeForm = decorateSpecClarificationQuestion({
      type: "user_question",
      question: "What should the cache key be?",
    });
    assert.equal(freeForm.title, SPEC_CLARIFICATION_TITLE);
    assert.equal(freeForm.recommended, undefined);
  });

  it("retries only a prose clarification response that has no criteria or card", () => {
    assert.equal(shouldRetrySpecClarification("## 澄清问题\n1. 用哪个缓存？", false, false), true);
    assert.equal(shouldRetrySpecClarification("## 澄清问题\n1. 用哪个缓存？", true, false), false);
    assert.equal(
      shouldRetrySpecClarification("## 需求\n- x\n## 验收标准\n- [ ] works", false, false),
      false,
    );
    assert.equal(shouldRetrySpecClarification("", false, false), false);
    assert.equal(shouldRetrySpecClarification("1. Which?", false, true), false);
  });

  it("prompts the model to use the card with recommendations and an empty body", () => {
    assert.match(SPEC_CLARIFY_SUFFIX, /ask_user/);
    assert.match(SPEC_CLARIFY_SUFFIX, new RegExp(SPEC_CLARIFICATION_TITLE));
    assert.match(SPEC_CLARIFY_SUFFIX, /recommended/);
    assert.match(SPEC_CLARIFY_SUFFIX, /正文保持为空/);
  });
});
