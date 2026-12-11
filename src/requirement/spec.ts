/**
 * `/spec` helpers: clarification prompt, acceptance-criteria extraction, and
 * the self-review prompt. Pure functions only; the TUI wiring lives elsewhere.
 */

import { parseJudgements, type CriterionJudgement } from "./loop.ts";

/** Appended to `/specdev <需求>` so the planning model clarifies first, then emits a spec. */
export const SPEC_CLARIFY_SUFFIX = [
  "",
  "",
  "⚠️ SPEC MODE: 你是需求确认者，只负责确立需求，不写代码、不修改文件。",
  "1. 如果需求有歧义或缺少关键信息，只用编号列出澄清问题，然后停止，不要输出方案。",
  "2. 需求清楚后，输出 Markdown，必须包含以下二级标题：",
  "   ## 需求 — 要做什么、范围边界、不做什么",
  "   ## 验收标准 — 每条一行，格式 `- [ ] 可逐条判定的条件`",
  "   可选：## 文件 — 预计涉及的文件路径",
  "3. 每条验收标准必须能被判定为通过或未通过，避免模糊描述（如“体验更好”）。",
].join("\n");

/**
 * Pull the `## 验收标准` bullets out of a saved spec. Accepts `- [ ] x`,
 * `- x`, and `1. x` forms. Returns an empty list when the section is missing.
 */
export function parseAcceptanceCriteria(markdown: string): string[] {
  const out: string[] = [];
  let inSection = false;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      inSection = heading[1]!.trim() === "验收标准";
      continue;
    }
    if (!inSection) continue;
    const item = line.match(/^\s*(?:[-*]|\d+[.)])\s+(?:\[[ xX]?\]\s+)?(.+?)\s*$/);
    if (item && item[1]) out.push(item[1]);
  }
  return out;
}

/**
 * Prompt for the executor (`coder`) turn: the requirement plus every
 * acceptance criterion, so the coder knows exactly what will be judged.
 */
export function buildSpecExecutionPrompt(requirement: string, criteria: string[]): string {
  return [
    "实现下面这条需求，使每一条验收标准都能被独立判定为通过。",
    "",
    "需求：",
    requirement.trim() || "(未提供)",
    "",
    "验收标准（逐条满足，不要跳过）：",
    ...criteria.map((c, i) => `${i + 1}. ${c}`),
    "",
    "完成后简要说明改了哪些文件，以及每条验收标准是如何满足的。",
  ].join("\n");
}

/**
 * Prompt for the self-review turn. The reviewer subagent (read-only tools)
 * judges each criterion against the real workspace — never on the coder's
 * report alone — and must answer with a JSON array that `parseJudgements` can
 * read.
 */
export function buildSpecVerifyPrompt(criteria: string[], coderReport: string): string {
  const list = criteria.map((c, i) => `${i + 1}. ${c}`).join("\n");
  return [
    "逐条判定下列验收标准是否已满足。你拥有只读工具（read/grep/find/ls），必须读取真实文件核实，不要只信执行方报告，也不要修改任何文件。",
    "",
    "验收标准：",
    list,
    "",
    "除逐条判定验收标准外，还需检查以下三个维度（发现问题写进对应条目的 evidence，或作为额外失败项）：",
    "A. 代码质量：实现是否清晰、符合项目既有风格，有无明显 bug、边界条件遗漏或安全隐患。",
    "B. 代码体量：改动是否最小聚焦；有无重复代码、无用文件、超长函数或明显的过度设计。",
    "C. 回归风险：检查改动是否破坏了其他模块——grep 被修改符号的所有引用点，确认调用方、导出、类型与测试均未被意外破坏。",
    "",
    "执行方（coder）报告（仅作线索，不可作为通过依据）：",
    coderReport.trim() || "(无报告)",
    "",
    "最后只输出一个 ```json 代码块，内容为数组，每项格式：",
    '{"criterion": "原文", "passed": true 或 false, "evidence": "依据，简短（引用文件:行号）"}',
    "数组必须覆盖每一条验收标准，顺序一致。质量/体量/回归问题严重时应将相关条目判为 false 并在 evidence 中说明。",
  ].join("\n");
}

/** True when a verdict covers every criterion; a missing criterion counts as a gap. */
export function verdictCoversAll(
  judgements: CriterionJudgement[] | undefined,
  criteria: string[],
): boolean {
  if (!judgements) return false;
  return criteria.every((c) => judgements.some((j) => j.criterion.trim() === c.trim() && j.passed));
}

export { parseJudgements };
