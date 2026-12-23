/**
 * `/spec` helpers: clarification prompt, acceptance-criteria extraction, and
 * the self-review prompt. Pure functions only; the TUI wiring lives elsewhere.
 */

import type { CriterionJudgement } from "./loop.ts";

export const SPEC_CLARIFICATION_TITLE = "Requirement clarification";

/**
 * Appended to `/specdev <需求>` so the planning model clarifies first, then
 * emits a spec. Clarifying questions must use the `ask_user` card: a prose
 * numbered list would end the turn without a pending card and force the user
 * to retype the whole requirement on the next turn.
 */
export const SPEC_CLARIFY_SUFFIX = [
  "",
  "",
  "⚠️ SPEC MODE: 你是需求确认者，只负责确立需求，不写代码、不修改文件。",
  "1. 如果需求有歧义或缺少关键信息，必须调用 `ask_user` 工具把澄清问题做成交互卡片，而不是只在正文里列编号问题。",
  "   - 每次只问一个问题，等用户回答后，结合答案继续判断；仍有歧义就再次调用 `ask_user`，直到需求清楚。",
  `   - 设置 \`title: "${SPEC_CLARIFICATION_TITLE}"\`，让卡片标明这是需求澄清。`,
  "   - 每个问题给出 2-5 个互斥的候选答案，按推荐程度排序（最推荐的放第一项），并把推荐项下标放在 `recommended`（0-based）；用户仍可选其他项或选择 Other 自己填写。",
  "   - `reason` 用一句话说明为什么需要这个信息；不要在正文里重复问题清单。",
  "   - 不要在正文里提问或输出问题清单；调用 `ask_user` 时正文保持为空。",
  "   - 需求已经足够清楚时不要调用 `ask_user`，直接输出 spec。",
  "2. 需求清楚后，输出 Markdown，必须包含以下二级标题：",
  "   ## 需求 — 要做什么、范围边界、不做什么",
  "   ## 验收标准 — 每条一行，格式 `- [ ] 可逐条判定的条件`",
  "   可选：## 文件 — 预计涉及的文件路径",
  "3. 每条验收标准必须能被判定为通过或未通过，避免模糊描述（如“体验更好”）。",
].join("\n");

/**
 * Prompt used once when a planning turn ignored SPEC MODE and answered with
 * prose questions. Asking the model to convert its own questions into the
 * card protocol is the only way to preserve the model's recommended answers;
 * the UI itself has no workspace context to invent them.
 */
export const SPEC_CLARIFICATION_RETRY_PROMPT = [
  "<system-reminder>",
  "SPEC MODE requires clarification questions to be asked through the `ask_user` tool, not as prose.",
  "Call `ask_user` now for the first unanswered question.",
  `Set title to "${SPEC_CLARIFICATION_TITLE}", provide 2-5 options with the recommended option first, and put its 0-based index in recommended.`,
  "Keep the assistant text empty. The user can choose Other to type their own answer.",
  "</system-reminder>",
].join("\n");

export type SpecClarificationQuestion = {
  type: "user_question";
  question: string;
  title?: string;
  options?: string[];
  recommended?: number[];
  actions?: string[];
  multiSelect?: boolean;
  reason?: string;
};

/**
 * Make a model's `ask_user` payload deterministic for the `/specdev` flow.
 * Models often omit optional metadata; the card still needs a stable heading
 * and a recommendation so Enter accepts a sensible default.
 */
export function decorateSpecClarificationQuestion<T extends SpecClarificationQuestion>(
  event: T,
): T & { title: string; recommended?: number[]; workflow: "specdev-clarification" } {
  const options = event.options ?? [];
  const recommended = event.recommended?.length
    ? event.recommended
    : options.length > 0
      ? [0]
      : undefined;
  return {
    ...event,
    title: SPEC_CLARIFICATION_TITLE,
    workflow: "specdev-clarification",
    ...(recommended ? { recommended } : {}),
  };
}

/**
 * Whether a spec-mode turn should be re-prompted to use the card protocol.
 * A card call, a saved spec, or an empty answer must never trigger a retry.
 */
export function shouldRetrySpecClarification(
  markdown: string,
  askedWithCard: boolean,
  alreadyRetried: boolean,
): boolean {
  if (alreadyRetried || askedWithCard) return false;
  if (markdown.trim().length === 0) return false;
  return parseAcceptanceCriteria(markdown).length === 0;
}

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
 * Prompt for the executor (`coder`) turn. Carries the FULL clarified spec
 * (`specMarkdown` — the planning model's `## 需求` / scope / exclusions /
 * `## 验收标准`) plus the extracted criteria list, so the scope boundary and
 * exclusion items survive into the execution prompt instead of being dropped
 * along with the planning model's raw markdown.
 *
 * `originalPrompt` (the user's first-line request) is only used as a short
 * reference header; the spec markdown is the authoritative task description.
 */
export function buildSpecExecutionPrompt(
  specMarkdown: string,
  criteria: string[],
  originalPrompt?: string,
): string {
  const header = originalPrompt?.trim()
    ? `最初的需求描述（仅供参考，以下规格为准）：\n${originalPrompt.trim()}\n\n`
    : "";
  return [
    "实现下面这条需求，使每一条验收标准都能被独立判定为通过。",
    "",
    header,
    "需求规格（范围、边界、排除项与验收标准，以此为准）：",
    specMarkdown.trim() || "(未提供)",
    "",
    "验收标准（逐条满足，不要跳过）：",
    ...criteria.map((c, i) => `${i + 1}. ${c}`),
    "",
    "完成后简要说明改了哪些文件，以及每条验收标准是如何满足的。",
  ].filter((line) => line !== "").join("\n");
}

/**
 * Prompt for the self-review turn. The reviewer subagent (read-only tools)
 * judges each criterion against the real workspace — never on the coder's
 * report alone — and must answer with a JSON array that `parseJudgements` can
 * read.
 */
export function buildSpecVerifyPrompt(
  criteria: string[],
  coderReport: string,
  specMarkdown?: string,
  hostVerificationReport?: string,
): string {
  const list = criteria.map((c, i) => `${i + 1}. ${c}`).join("\n");
  const specBlock = specMarkdown?.trim()
    ? [
        "完整需求规格（范围/边界/排除项/验收标准，判断是否满足以此为准）：",
        specMarkdown.trim(),
        "",
      ]
    : [];
  const hostBlock = hostVerificationReport?.trim()
    ? [hostVerificationReport.trim(), "", "宿主验证命令未通过（失败或跳过）时，相关验收标准一律不得判定为通过。", ""]
    : [];
  return [
    "逐条判定下列验收标准是否已满足。你拥有只读工具（read/grep/find/ls），必须读取真实文件核实，不要只信执行方报告，也不要修改任何文件。",
    "",
    ...specBlock,
    "验收标准：",
    list,
    "",
    ...hostBlock,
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
