import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildSpecVerifyPrompt,
  parseAcceptanceCriteria,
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
