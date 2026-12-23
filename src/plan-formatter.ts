/**
 * Plan formatter — parses agent plan output into structured summary.
 * Extracts numbered/bulleted steps, file paths, and action types.
 */

export type PlanStep = {
  index: number;
  text: string;
  files?: string[];
  tool?: string; // "read" | "write" | "edit" | "bash" | "subagent"
};

export type PlanSummary = {
  /** Original prompt that generated this plan */
  prompt: string;
  /** Total number of steps extracted */
  stepCount: number;
  /** Structured steps with optional file/tool annotations */
  steps: PlanStep[];
  /** All file paths mentioned in the plan */
  files: string[];
  /** Unique action types referenced */
  actions: string[];
  /** Full original plan text (unmodified) */
  raw: string;
};

/**
 * Recognized keywords that indicate a specific tool/action type.
 */
const TOOL_KEYWORDS: Record<string, string[]> = {
  read: ["read", "查看", "检查", "了解", "分析", "grep", "find"],
  write: ["write", "创建", "新建", "新增", "生成", "新建文件"],
  edit: ["edit", "修改", "更新", "重构", "替换", "改动", "patch"],
  bash: ["bash", "shell", "run", "执行", "npm", "npx", "node", "yarn", "test", "build", "lint"],
  subagent: ["delegate", "subagent", "spawn", "并行"],
};

/**
 * Headings whose bullets describe plan-document *structure* rather than
 * executable work: the file inventory, the out-of-scope boundary, and the
 * acceptance criteria.
 *
 * Matched case-insensitively as a word-bounded prefix of the heading text
 * (after stripping leading `#`, whitespace, leading numbering such as `1.` /
 * `Step 2:` and any emoji/decoration), so `## 文件`, `### 2. Files touched`,
 * `## 验收标准（逐条）` and `## Out of scope` all open a non-step section.
 * This is a heuristic over plan-document structure, not a markdown section
 * model: every other heading (`## 需求`, `## Plan`, `## Steps`, …) and any
 * content before the first heading stays a step section.
 */
export const NON_STEP_SECTION_PATTERN = new RegExp(
  String.raw`^(?:${[
    // Files — the document's inventory of touched paths.
    String.raw`files?\s+(?:touched|changed)`,
    String.raw`changed\s+files`,
    String.raw`files?`,
    String.raw`涉及文件`,
    String.raw`改动文件`,
    String.raw`文件`,
    // Out of scope — the boundary the plan promises not to cross.
    String.raw`out\s+of\s+scope`,
    String.raw`not\s+(?:doing|in\s+scope)`,
    String.raw`non[\s-]?goals?`,
    String.raw`不做什么`,
    String.raw`不做`,
    String.raw`范围边界`,
    String.raw`不在范围`,
    // Acceptance criteria — conditions verified after execution.
    String.raw`acceptance\s+criteria`,
    String.raw`criteria`,
    String.raw`验收标准`,
    String.raw`验收`,
  ].join("|")})(?![A-Za-z0-9])`,
  "iu",
);

/**
 * Text of an ATX heading line (`## Files`, `### 2. 文件`), or `undefined`.
 */
function atxHeadingText(trimmed: string): string | undefined {
  const match = trimmed.match(/^#{1,6}(?:\s+(.*))?$/);
  return match ? (match[1] ?? "") : undefined;
}

/**
 * Text of a bare bold line that acts as a section title (`**不做什么**`), or
 * `undefined`.
 *
 * Plan documents produced by an agent often skip ATX headings for sub-sections
 * and bold the title instead. Accepting only `#` headings let those bullets
 * through as executable steps, which is what put the out-of-scope list into the
 * Todo panel. A line that is nothing but emphasis is a title, never a step.
 */
function boldHeadingText(trimmed: string): string | undefined {
  const match = trimmed.match(/^(?:\*\*|__)(.+?)(?:\*\*|__)$/);
  return match ? match[1]! : undefined;
}

/**
 * Reduce an ATX heading's text to the section label used for section matching:
 * `### 2. Files touched:`, `## 一、文件` and `## 📁 文件` compare like
 * `Files touched` / `文件`.
 */
function headingLabel(text: string): string {
  return text
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/^(?:step\s*)?\d+[.)、:：]?\s*/i, "")
    .replace(/^[一二三四五六七八九十]+[、.)．]\s*/u, "")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/[^\p{L}\p{N}]+$/u, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extract file paths from a plan line (matches .ts/.js/.py etc. paths).
 */
function extractFiles(text: string): string[] {
  const matches = text.match(/[\w./-]+\.(?:tsx?|jsx?|yaml|yml|json|py|go|rs|md|css|html)\b/g) || [];
  return Array.from(new Set(matches));
}

/**
 * Detect which tool/action type a plan step likely involves.
 */
function detectTool(text: string): string | undefined {
  const lower = text.toLowerCase();
  for (const [tool, keywords] of Object.entries(TOOL_KEYWORDS)) {
    if (keywords.some((k) => lower.includes(k))) return tool;
  }
  return undefined;
}

/**
 * Parse a plan text block into a structured PlanSummary.
 * Handles both numbered lists (1., 2., ...) and bullet lists (-, *, •).
 * Acceptance-criteria checkbox lines (`- [ ] …` / `- [x] …`) are criteria,
 * not executable steps, and are excluded from `steps`.
 *
 * Sections are tracked by ATX heading: bullets under a file inventory,
 * out-of-scope, or acceptance-criteria heading (`NON_STEP_SECTION_PATTERN`)
 * are document structure, not work, so they never become steps. Their paths
 * still reach `files` through the whole-document file scan below.
 */
export function parsePlan(prompt: string, rawPlan: string): PlanSummary {
  const lines = rawPlan.split("\n");
  const steps: PlanStep[] = [];
  const allFiles: string[] = [];
  const allActions: string[] = [];
  let stepIndex = 0;
  // Content before any heading belongs to the step section: a bare
  // `1. …` plan carries no markdown structure at all.
  let inNonStepSection = false;

  for (const line of lines) {
    const trimmed = line.trim();

    // Section markers, never steps. Agents write plan sections either as ATX
    // headings (`## 文件`) or as a bare bold line (`**不做什么**`), so both
    // open a section here — the second form was the reason an out-of-scope
    // bullet list still leaked into the Todo panel.
    const headingText = atxHeadingText(trimmed) ?? boldHeadingText(trimmed);
    if (headingText !== undefined) {
      inNonStepSection = NON_STEP_SECTION_PATTERN.test(headingLabel(headingText));
      continue;
    }
    if (inNonStepSection) continue;

    // Match numbered steps: "1.", "1)", "(1)", "Step 1:"
    const numMatch = trimmed.match(/^(?:\d+\.|\(\d+\)|Step\s+\d+:)\s*(.*)/i);
    // Match bullet steps: "- ", "* ", "• "
    const bulletMatch = trimmed.match(/^[-*•]\s+(.*)/);

    const match = numMatch || bulletMatch;
    if (!match) continue;

    const text = match[1]!;
    // Skip checkbox criteria (`- [ ] x`, `1. [x] x`): they are verifiable
    // conditions judged after execution, not plan steps the Todo panel runs.
    if (/^\[[ xX]\]\s*/.test(text)) continue;

    const files = extractFiles(text);
    const tool = detectTool(text);

    if (files.length > 0) allFiles.push(...files);
    if (tool) allActions.push(tool);

    steps.push({ index: ++stepIndex, text, files, tool });
  }

  // Also collect files from the full raw text that weren't captured in steps
  const allFileMatches = rawPlan.match(/[\w./-]+\.(?:tsx?|jsx?|yaml|yml|json|py|go|rs|md|css|html)\b/g) || [];
  for (const f of allFileMatches) {
    if (!allFiles.includes(f)) allFiles.push(f);
  }

  return {
    prompt,
    stepCount: steps.length,
    steps,
    files: Array.from(new Set(allFiles)),
    actions: Array.from(new Set(allActions)),
    raw: rawPlan,
  };
}

/**
 * Render a PlanSummary as a human-readable console preview.
 */
export function formatPlanPreview(summary: PlanSummary): string {
  const lines: string[] = [];
  lines.push("═".repeat(60));
  lines.push(`  📋 PLAN: ${summary.prompt.slice(0, 60)}${summary.prompt.length > 60 ? "…" : ""}`);
  lines.push("═".repeat(60));
  lines.push("");

  // Actions summary
  if (summary.actions.length > 0) {
    const actionLabels: Record<string, string> = {
      read: "📖 Read",
      write: "✏️ Write",
      edit: "🔧 Edit",
      bash: "⚡ Bash",
      subagent: "🤖 Delegate",
    };
    lines.push(`  Actions: ${summary.actions.map((a) => actionLabels[a] ?? a).join(" · ")}`);
  }

  // Files summary
  if (summary.files.length > 0) {
    lines.push(`  Files (${summary.files.length}): ${summary.files.join(", ")}`);
  }

  lines.push("");
  lines.push("── Steps ──");

  for (const step of summary.steps) {
    const icon = step.tool ? { read: "📖", write: "✏️", edit: "🔧", bash: "⚡", subagent: "🤖" }[step.tool] ?? "·" : "·";
    lines.push(`  ${icon} ${step.index}. ${step.text}`);
    if (step.files?.length) {
      lines.push(`      → ${step.files.join(", ")}`);
    }
  }

  lines.push("");
  lines.push("─".repeat(60));
  return lines.join("\n");
}
