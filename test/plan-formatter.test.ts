import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parsePlan, formatPlanPreview } from "../src/plan-formatter.ts";
import type { PlanSummary } from "../src/plan-formatter.ts";

describe("parsePlan", () => {
  it("extracts numbered steps", () => {
    const summary = parsePlan("add auth", `
## Plan
1. Read the auth module
2. Edit src/auth.ts to add JWT
3. Run tests with npm test
    `);
    assert.equal(summary.stepCount, 3);
    assert.equal(summary.steps[0]!.text, "Read the auth module");
    assert.equal(summary.steps[1]!.text, "Edit src/auth.ts to add JWT");
    assert.equal(summary.steps[2]!.text, "Run tests with npm test");
  });

  it("extracts bullet steps", () => {
    const summary = parsePlan("task", "- Step one\n- Step two");
    assert.equal(summary.stepCount, 2);
    assert.equal(summary.steps[0]!.text, "Step one");
    assert.equal(summary.steps[1]!.text, "Step two");
  });

  it("excludes acceptance-criteria checkbox bullets from steps", () => {
    // Spec-style plans mix executable steps with `- [ ]` acceptance criteria;
    // the criteria must not become Todo items.
    const summary = parsePlan("spec task", [
      "需求如下：",
      "1. Edit src/auth.ts",
      "2. Update the README",
      "## 验收标准",
      "- [ ] tests pass with npm test",
      "- [x] no writes outside src/",
      "- [ ] report lists every changed file",
    ].join("\n"));
    assert.equal(summary.stepCount, 2);
    assert.equal(summary.steps.length, 2);
    assert.deepEqual(summary.steps.map((step) => step.text), [
      "Edit src/auth.ts",
      "Update the README",
    ]);
    // Criteria text still participates in file extraction for the plan summary.
    assert.ok(summary.raw.includes("- [ ] tests pass with npm test"));
  });

  it("excludes checkbox bullets numbered as steps", () => {
    const summary = parsePlan("t", "1. [ ] a criterion\n2. real step");
    assert.equal(summary.stepCount, 1);
    assert.equal(summary.steps[0]!.text, "real step");
  });

  it("detects file paths", () => {
    const summary = parsePlan("t", "1. Edit src/auth.ts\n2. Read config.json");
    assert.deepStrictEqual(summary.files, ["src/auth.ts", "config.json"]);
  });

  it("skips file-list and out-of-scope sections when collecting steps", () => {
    // Spec-style documents are structured, not a flat step list: the file
    // inventory, the out-of-scope boundary and the acceptance criteria are
    // document sections, and only `## 需求` holds real work.
    const summary = parsePlan("wizard save", [
      "## 需求",
      "1. 保留现有行为：手动选择的模型在保存后仍然生效",
      "2. 修复缺陷：保存后不再自动切换模型",
      "",
      "## 不做什么",
      "- 不改变保存后自动切换模型的行为。",
      "- 不改动删除流程。",
      "",
      "## 验收标准",
      "- [ ] 向导保存成功后，状态栏显示的模型与选择一致",
      "",
      "## 文件",
      "- `src/tui/AgentSessionApp.tsx` — onSaved 回调",
      "- `src/tui/hooks/useAutocomplete.ts` — 暴露 refreshConfiguredModels",
    ].join("\n"));

    assert.equal(summary.stepCount, 2);
    assert.deepEqual(summary.steps.map((step) => step.text), [
      "保留现有行为：手动选择的模型在保存后仍然生效",
      "修复缺陷：保存后不再自动切换模型",
    ]);
    const stepTexts = summary.steps.map((step) => step.text).join("\n");
    assert.ok(!stepTexts.includes("不改动删除流程"), "out-of-scope bullets are not steps");
    assert.ok(!stepTexts.includes("不改变保存后自动切换模型"), "out-of-scope bullets are not steps");
    assert.ok(!stepTexts.includes("onSaved 回调"), "file-list bullets are not steps");
    // The plan summary's file list stays the union over the whole document.
    assert.ok(summary.files.includes("src/tui/AgentSessionApp.tsx"));
    assert.ok(summary.files.includes("src/tui/hooks/useAutocomplete.ts"));
  });

  it("skips English file and out-of-scope headings", () => {
    const summary = parsePlan("t", [
      "## Steps",
      "1. Edit src/auth.ts",
      "2. Run npm test",
      "",
      "## Files",
      "- `src/auth.ts` — token validation",
      "",
      "## Out of scope",
      "- Do not touch the legacy login flow",
      "",
      "## Acceptance criteria",
      "- [ ] tests pass",
    ].join("\n"));
    assert.deepEqual(summary.steps.map((step) => step.text), [
      "Edit src/auth.ts",
      "Run npm test",
    ]);
    assert.ok(summary.files.includes("src/auth.ts"));
  });

  it("treats every bullet as a step when the plan has no headings", () => {
    const summary = parsePlan("t", "- Step one\n- Step two\n1. Step three");
    assert.deepEqual(summary.steps.map((step) => step.text), [
      "Step one",
      "Step two",
      "Step three",
    ]);
  });

  it("treats a bare bold line as a section title, not a step", () => {
    // Agents commonly bold sub-section titles instead of using ATX headings.
    // Accepting only `#` headings let an out-of-scope bullet list through as
    // executable steps, which is exactly what polluted the Todo panel.
    const summary = parsePlan("t", [
      "## 需求",
      "1. 保留现有行为",
      "**范围边界**",
      "- 涉及：`useAutocomplete` hook 的返回值",
      "**不做什么**",
      "- 不改动删除流程。",
      "- 不引入跨组件的全局缓存。",
    ].join("\n"));

    assert.deepEqual(summary.steps.map((step) => step.text), ["保留现有行为"]);
    const texts = summary.steps.map((step) => step.text).join("\n");
    assert.ok(!texts.includes("不改动删除流程"), "bold out-of-scope section is not a step list");
    assert.ok(!texts.includes("useAutocomplete"), "bold scope-boundary section is not a step list");
  });

  it("keeps a bold line inside a step section as a step", () => {
    // Only a section title resets the section; a bold *step* (`**Fix it**`)
    // under a step heading must still be collected.
    const summary = parsePlan("t", "## Steps\n- **Fix the parser** first\n- Then run tests");
    assert.deepEqual(summary.steps.map((step) => step.text), [
      "**Fix the parser** first",
      "Then run tests",
    ]);
  });

  it("detects action types from keywords", () => {
    const summary = parsePlan("t", "1. grep for patterns in src/\n2. write new file\n3. run npm test");
    assert.ok(summary.actions.includes("read"), "should detect read action");
    assert.ok(summary.actions.includes("write"), "should detect write action");
    assert.ok(summary.actions.includes("bash"), "should detect bash action");
  });

  it("stores raw plan text", () => {
    const raw = "1. Do A\n2. Do B";
    const summary = parsePlan("prompt", raw);
    assert.equal(summary.raw, raw);
  });

  it("handles empty plan", () => {
    const summary = parsePlan("t", "");
    assert.equal(summary.stepCount, 0);
    assert.equal(summary.steps.length, 0);
  });
});

describe("formatPlanPreview", () => {
  it("produces readable output with steps", () => {
    const summary: PlanSummary = {
      prompt: "add login",
      stepCount: 2,
      steps: [
        { index: 1, text: "Read src/auth.ts", files: ["src/auth.ts"], tool: "read" },
        { index: 2, text: "Edit auth module", files: ["src/auth.ts"], tool: "edit" },
      ],
      files: ["src/auth.ts"],
      actions: ["read", "edit"],
      raw: "1. Read src/auth.ts\n2. Edit auth module",
    };
    const output = formatPlanPreview(summary);
    assert.ok(output.includes("add login"));
    assert.ok(output.includes("Steps"));
    assert.ok(output.includes("1."));
    assert.ok(output.includes("2."));
    assert.ok(output.includes("src/auth.ts"));
  });

  it("includes action labels", () => {
    const summary: PlanSummary = {
      prompt: "task",
      stepCount: 1,
      steps: [{ index: 1, text: "run tests", files: [], tool: "bash" }],
      files: [],
      actions: ["bash"],
      raw: "run tests",
    };
    const output = formatPlanPreview(summary);
    assert.ok(output.includes("⚡"));
  });
});
