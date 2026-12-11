import type { ChatMessage, ThinkingDisplayMode } from "./state.ts";
import { toolArgumentSummary } from "./claude-style.ts";
import { CODE_GUTTER, markdownRowText, markdownRuleText, parseMarkdownLines, stripInlineMarkdown } from "./markdown-lines.ts";
import { highlightCodeLine, type CodeSpan } from "./code-highlight.ts";
import { isSubagentProtocolText, isSubagentToolName, subagentRenderLines } from "./subagent-lines.ts";
import { isAskUserToolName } from "../communication/ask-user.ts";
import { noticeRenderLines } from "./notice-lines.ts";
import { toolVisualName, toolVisualStatusIcon } from "./tool-lines.ts";
import { buildToolResultRows } from "./tool-result-lines.ts";
import { thinkingRenderLines, thinkingVisibleLines } from "./thinking-lines.ts";
import { RESULT_GUTTER, type RenderLine } from "./render-lines.ts";
import { terminalStringWidth, wrapTerminalLine } from "./terminal-width.ts";
import { compactStreamingText, stripLeadingBlankLines } from "./text-utils.ts";

/**
 * Physical transcript rows shared by the Ink feed and scroll accounting.
 *
 * The feed used to let Ink lay out whole markdown trees inside `overflow`
 * boxes with negative top margins. Ink's clipping applies only the innermost
 * clip, so a scrolled block escaped its slice and overwrote other frame rows
 * (most visibly while scrolling up). Projection here pre-wraps every block
 * into the exact physical rows a terminal shows, so the feed can slice plain
 * arrays — no nested clipping, no negative margins — and the viewport counts
 * the very same arrays, ending row-estimate drift for CJK/emoji/markdown.
 */

export type PhysicalRow = {
  key: string;
  text: string;
  style: RenderLine["style"];
  tone?: RenderLine["tone"];
  dim?: boolean;
  bold?: boolean;
  italic?: boolean;
  /** Token runs for syntax-highlighted rows (fenced code). */
  spans?: readonly CodeSpan[];
  /**
   * Marker painted BEFORE `text` in its own color (the user prompt's `❯`).
   * Kept out of `text` on purpose: `rowTexts()` feeds stream-commit dedup and
   * `/search`, and a marker there would shift every overlap comparison.
   */
  marker?: string;
  /**
   * Semantic background slot, resolved against the LIVE palette at paint time
   * (`backgroundSlotColor` for Ink, `backgroundCodes` for raw ANSI). Storing
   * the slot name instead of a hex value is what lets `/theme` recolor rows
   * without rebuilding the projection or invalidating the height cache.
   */
  background?: RenderLine["background"];
  /** Display width the background bar must cover (feed content width). */
  fillWidth?: number;
};

/** Marker + body column budget for assistant/user blocks inside the feed. */
function bodyWidth(width: number): number {
  // feed paddingX={1} (2 cols) + "⏺ " marker (2 cols)
  return Math.max(10, width - 4);
}

/**
 * Focus chrome for the selected reasoning message.
 *
 * The headless renderer (`terminal-render-model.ts`) draws a dedicated `◆ `
 * marker row plus a `│ ` gutter on the thinking block. The Ink projection
 * cannot add a marker row without changing the viewport height, so focus is
 * expressed as a two-column prefix that the projection reserves *before*
 * wrapping. Height is then whatever the projection reports — the cache and
 * `selectMessageViewport` are keyed by the focused index, so measured and
 * rendered rows always agree.
 */
const FOCUS_ASSISTANT_MARKER = "◆ ";
const FOCUS_CONTINUATION = "  ";
const FOCUS_THINKING_GUTTER = "│ ";

function blankRow(key: string): PhysicalRow {
  return { key, text: "", style: "assistant" };
}

function pushWrapped(rows: PhysicalRow[], line: RenderLine, keyPrefix: string, width: number, indentColumn = 0): void {
  const prefix = `${" ".repeat(Math.max(0, line.indent ?? 0))}${line.prefix ?? ""}`;
  const available = Math.max(1, width - terminalStringWidth(prefix) - indentColumn);
  wrapTerminalLine(line.text, available).forEach((text, rowIndex) => {
    rows.push({
      key: `${keyPrefix}-${line.key}-${rowIndex}`,
      text: rowIndex === 0 && prefix ? `${prefix}${text}` : (prefix ? prefix : "") + text,
      style: line.style,
      tone: line.tone,
      dim: line.dim,
      bold: line.bold,
      italic: line.italic,
    });
  });
}

/** Physical rows for one assistant block: thinking + markdown body. */
function assistantBodyRows(
  message: Extract<ChatMessage, { kind: "assistant" }>,
  index: number,
  options: { width: number; thinkingMode: ThinkingDisplayMode; expanded: boolean; focused: boolean },
): PhysicalRow[] {
  const rows: PhysicalRow[] = [];
  const budget = bodyWidth(options.width);
  const focused = options.focused;
  // Thinking rows always get a gutter when focused; unfocused keeps the
  // historical first-row/no-prefix + continuation-indent shape byte-for-byte.
  const thinkingPrefix = focused ? FOCUS_THINKING_GUTTER : "";
  const thinkingContinuation = focused ? FOCUS_THINKING_GUTTER : "  ";
  const focusTone = focused ? { tone: "running" as const } : {};
  if (message.reasoning) {
    const visible = thinkingVisibleLines(message.reasoning, { mode: options.thinkingMode, forceExpanded: options.expanded });
    if (visible.expanded) {
      rows.push({
        key: `message-${index}-thinking-header`,
        text: `${thinkingPrefix}∴ Thinking…`,
        style: "thinking",
        italic: true,
        dim: true,
        ...focusTone,
      });
      for (const line of thinkingRenderLines(message.reasoning, { mode: options.thinkingMode, forceExpanded: options.expanded })) {
        // ThinkingBlock wraps each line inside paddingLeft={2}; the shared
        // budget already subtracts the feed padding + marker, so wrap at the
        // remaining width with the two-column gutter as continuation column.
        const physical = wrapTerminalLine(line.text, budget);
        physical.forEach((text, rowIndex) => {
          rows.push({
            key: `message-${index}-think-${line.key}-${rowIndex}`,
            text: rowIndex === 0 ? `${thinkingPrefix}${text}` : `${thinkingContinuation}${text}`,
            style: line.style,
            dim: true,
            ...focusTone,
          });
        });
      }
    } else if (options.thinkingMode !== "hidden") {
      rows.push({
        key: `message-${index}-thinking-hint`,
        text: `${thinkingPrefix}∴ Thinking ▸`,
        style: "thinking",
        italic: true,
        dim: true,
        ...focusTone,
      });
    }
  }
  if (message.text) {
    // Focus reserves its two columns *inside* the projection instead of
    // prefixing afterwards: headings, rules and tables already fill the body
    // budget, so a post-hoc prefix would overflow them to `width` columns and
    // let Ink re-wrap a row the viewport counted as one.
    const { rows: bodyRows } = projectAssistantBodyRows(message.text, {
      keyPrefix: `message-${index}`,
      width: options.width,
      ...(focused ? { rowPrefix: FOCUS_ASSISTANT_MARKER, continuationPrefix: FOCUS_CONTINUATION } : {}),
    });
    if (!focused) {
      rows.push(...bodyRows);
    } else {
      bodyRows.forEach((row, rowIndex) => {
        rows.push({
          ...row,
          tone: "running",
          ...(rowIndex === 0 ? { bold: true } : {}),
        });
      });
    }
  }
  return rows;
}

/**
 * Project one assistant markdown body fragment into physical rows.
 *
 * `initialFence` carries open-fence state across a projection cut, and
 * `lineIndexOffset` keeps row keys unique when the fragment is only the
 * tail of a longer document. The returned `fence` is the state at the
 * fragment's end so callers can carry it into the next fragment (streaming
 * projection cache).
 *
 * `rowPrefix` / `continuationPrefix` reserve focus chrome: every line kind
 * wraps against `bodyWidth - prefix` and the prefix is applied by this
 * function, so no caller has to re-measure or re-wrap a finished row.
 */
export function projectAssistantBodyRows(
  text: string,
  options: {
    keyPrefix: string;
    width: number;
    initialFence?: { open: boolean; lang: string };
    lineIndexOffset?: number;
    /** Prefix for the first row of each wrapped line (focus marker). */
    rowPrefix?: string;
    /** Prefix for the remaining rows of a wrapped line (focus gutter). */
    continuationPrefix?: string;
  },
): { rows: PhysicalRow[]; fence: { open: boolean; lang: string } } {
  const rows: PhysicalRow[] = [];
  const rowPrefix = options.rowPrefix ?? "";
  const continuationPrefix = options.continuationPrefix ?? rowPrefix;
  // Widest prefix a row can carry; every wrap budget below subtracts it so a
  // prefixed row never exceeds the body column budget.
  const prefixWidth = Math.max(
    terminalStringWidth(rowPrefix),
    terminalStringWidth(continuationPrefix),
  );
  const budget = Math.max(1, bodyWidth(options.width) - prefixWidth);
  /** Apply focus chrome, turning it into a gutter span on highlighted rows. */
  const emit = (row: PhysicalRow, first: boolean): PhysicalRow => {
    if (!prefixWidth) return row;
    const prefix = first ? rowPrefix : continuationPrefix;
    if (row.spans?.length) {
      return {
        ...row,
        text: `${prefix}${row.text}`,
        spans: [{ text: prefix, kind: "gutter" }, ...row.spans],
      };
    }
    return { ...row, text: `${prefix}${row.text}` };
  };
  const lineIndexOffset = options.lineIndexOffset ?? 0;
  const fence = { open: options.initialFence?.open ?? false, lang: options.initialFence?.lang ?? "" };
  parseMarkdownLines(text, fence.open ? { fenceOpen: true } : undefined).forEach((line, lineIndex) => {
    const key = `${options.keyPrefix}-md-${lineIndex + lineIndexOffset}`;
    switch (line.kind) {
      case "code-fence": {
        // Fence marker rows: keep the gutter + optional language label,
        // and remember the language for the body rows that follow.
        const fenceText = markdownRowText(line);
        fence.open = line.opening;
        fence.lang = line.opening ? line.lang : "";
        rows.push(emit({
          key: `${key}-0`,
          text: fenceText,
          style: "thinking",
          dim: true,
          spans: [{ text: fenceText, kind: "gutter" }],
        }, true));
        break;
      }
      case "code": {
        const body = line.text;
        const spans: CodeSpan[] = [{ text: `${CODE_GUTTER} `, kind: "gutter" }, ...highlightCodeLine(body, fence.lang)];
        rows.push(emit({ key: `${key}-0`, text: `${CODE_GUTTER} ${body}`, style: "thinking", spans }, true));
        break;
      }
      case "heading":
        wrapTerminalLine(stripInlineMarkdown(line.text), budget).forEach((text, rowIndex) => {
          rows.push(emit({
            key: `${key}-${rowIndex}`,
            text: `${line.level <= 2 ? "▸" : "·"} ${text}`,
            style: "assistant",
            bold: true,
          }, rowIndex === 0));
        });
        break;
      case "rule":
        // `markdownRuleText` already returns `width - 2` glyphs, so hand it the
        // budget with the focus prefix removed to keep the final row at
        // `bodyWidth + 2` columns.
        rows.push(emit({
          key: `${key}-0`,
          text: markdownRuleText(Math.max(3, options.width - prefixWidth)),
          style: "border",
          dim: true,
        }, true));
        break;
      case "quote":
        wrapTerminalLine(stripInlineMarkdown(line.text), Math.max(1, budget - 2)).forEach((text, rowIndex) => {
          rows.push(emit({ key: `${key}-${rowIndex}`, text: `│ ${text}`, style: "assistant", dim: true }, rowIndex === 0));
        });
        break;
      case "table":
        rows.push(emit({ key: `${key}-0`, text: line.text, style: "assistant", dim: line.role === "rule" }, true));
        break;
      case "list": {
        const marker = line.ordered ? line.marker : "•";
        const gutter = `${" ".repeat(line.indent * 2)}${marker} `;
        const available = Math.max(1, budget - terminalStringWidth(gutter));
        wrapTerminalLine(stripInlineMarkdown(line.text), available).forEach((text, rowIndex) => {
          rows.push(emit({
            key: `${key}-${rowIndex}`,
            text: rowIndex === 0 ? `${gutter}${text}` : `${" ".repeat(terminalStringWidth(gutter))}${text}`,
            style: "assistant",
          }, rowIndex === 0));
        });
        break;
      }
      default: {
        const plain = stripInlineMarkdown(line.text);
        // Ink renders an empty <Text> as zero rows; keep the projection
        // consistent so blank markdown lines cost nothing.
        if (!plain) return;
        wrapTerminalLine(plain, budget).forEach((text, rowIndex) => {
          rows.push(emit({ key: `${key}-${rowIndex}`, text, style: "assistant" }, rowIndex === 0));
        });
      }
    }
  });
  return { rows, fence };
}

/** Leading gap row that `messagePhysicalRows` prepends for index -1 (streaming). */
export function streamingGapRow(): PhysicalRow {
  return { key: "message--1-gap", text: "", style: "assistant" };
}

/**
 * Physical rows for one completed history block, including its 1-row gap.
 * Tool-only assistant turns and subagent protocol rows render zero rows.
 */
export function messagePhysicalRows(
  message: ChatMessage,
  index: number,
  options: {
    width: number;
    thinkingMode: ThinkingDisplayMode;
    expanded: boolean;
    focused: boolean;
  },
): PhysicalRow[] {
  const { width } = options;
  if (message.kind === "assistant" && isSubagentProtocolText(message.text)) return [];
  if (message.kind === "tool_call" && isSubagentToolName(message.name)) return [];
  // The pending-question card owns the `ask_user` content; drop the protocol row.
  if (message.kind === "tool_call" && isAskUserToolName(message.name)) return [];
  const rows: PhysicalRow[] = [blankRow(`message-${index}-gap`)];
  switch (message.kind) {
    case "user": {
      // The prompt block mirrors Claude Code: an accent-colored `❯` marker, the
      // body in the theme's foreground color, and a background bar tinted by
      // the theme's `userBg` slot spanning the feed content width. `bodyWidth`
      // already reserves these two columns (feed paddingX + marker), so the
      // wrap budget and therefore the row count are unchanged by this styling.
      const text = message.displayText ?? message.text;
      // Feed paddingX={1} (2 cols) is the widest a row may be; the projection
      // paints the bar to exactly that column budget.
      const barWidth = Math.max(1, width - 2);
      wrapTerminalLine(text, bodyWidth(width)).forEach((line, rowIndex) => {
        rows.push({
          key: `message-${index}-user-${rowIndex}`,
          text: line,
          style: "user",
          marker: rowIndex === 0 ? "❯ " : "  ",
          background: "user",
          fillWidth: barWidth,
        });
      });
      message.images?.forEach((image, imageIndex) => {
        rows.push({
          key: `message-${index}-image-${imageIndex}`,
          text: `[image: ${image.path.split("/").pop() ?? image.path}]`,
          style: "muted",
          dim: true,
          // Keep attachment rows in the prompt's hanging-indent column.
          marker: "  ",
        });
      });
      return rows;
    }
    case "assistant": {
      if (!message.reasoning && !message.text) return [];
      rows.push(...assistantBodyRows(message, index, options));
      return rows;
    }
    case "tool_call": {
      const argument = toolArgumentSummary(message.name, message.rawArgs, message.args).replace(/^\$\s*/, "");
      const label = `${toolVisualStatusIcon(message.status)} ${toolVisualName(message.name)}${argument ? `(${argument})` : ""}`;
      wrapTerminalLine(label, Math.max(1, width - 2)).forEach((text, rowIndex) => {
        rows.push({ key: `message-${index}-tool-${rowIndex}`, text, style: "tool", bold: true });
      });
      const resultRows = message.result ? buildToolResultRows(message.result) : [];
      resultRows.forEach((row, rowIndex) => {
        rows.push({
          key: `message-${index}-result-${rowIndex}`,
          text: `${RESULT_GUTTER}${row.text}`,
          style: "muted",
          tone: row.tone,
          dim: row.dim,
        });
      });
      if (!message.result && message.status === "running") {
        rows.push({ key: `message-${index}-running`, text: `${RESULT_GUTTER}Working…`, style: "muted", tone: "running", dim: true });
      }
      return rows;
    }
    case "notice": {
      // The feed already spends two columns on its horizontal padding and the
      // notice card has no `⏺ ` marker, so its own wrap budget is width - 2.
      // The projection wraps at word boundaries, so its rows are pushed
      // verbatim instead of being re-wrapped mid-token by `pushWrapped`.
      const budget = Math.max(1, width - 2);
      for (const line of noticeRenderLines(message.title, message.text, {
        keyPrefix: `message-${index}-notice`,
        width: budget,
      })) {
        rows.push({
          key: line.key,
          text: `${" ".repeat(line.indent ?? 0)}${line.prefix ?? ""}${line.text}`,
          style: line.style,
          tone: line.tone,
          dim: line.dim,
          bold: line.bold,
          italic: line.italic,
        });
      }
      return rows;
    }
    case "subagent_call": {
      for (const line of subagentRenderLines(message, index, { width })) {
        pushWrapped(rows, line, `message-${index}`, width);
      }
      return rows;
    }
    case "error": {
      wrapTerminalLine(message.text, bodyWidth(width)).forEach((text, rowIndex) => {
        rows.push({ key: `message-${index}-error-${rowIndex}`, text: `✗ ${text}`, style: "error" });
      });
      return rows;
    }
  }
}

/** Live-stack preview rows while a turn is streaming (no leading gap). */
export function streamingPhysicalRows(options: {
  streamingText: string;
  streamingReasoning: string;
  busy: boolean;
  width: number;
  reasoningMode: ThinkingDisplayMode;
}): PhysicalRow[] {
  const rows: PhysicalRow[] = [];
  const budget = bodyWidth(options.width);
  if (options.streamingReasoning) {
    rows.push({ key: "streaming-thinking-header", text: "∴ Thinking ▸", style: "thinking", italic: true, dim: true });
  }
  if (options.streamingText) {
    const display = stripLeadingBlankLines(
      options.busy
        ? compactStreamingText(stripInlineMarkdown(options.streamingText))
        : stripInlineMarkdown(options.streamingText),
    );
    const physical = wrapTerminalLine(display, budget);
    if (physical.length === 1 && physical[0] === "") physical[0] = " ";
    physical.forEach((text, rowIndex) => {
      rows.push({ key: `streaming-text-${rowIndex}`, text, style: "assistant" });
    });
  }
  return rows;
}
