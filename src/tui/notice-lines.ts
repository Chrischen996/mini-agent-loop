import { noticeText, noticeTitle } from "./claude-style.ts";
import { pixelGlyphs } from "./pixel-glyphs.ts";
import { STATUS_DONE, STATUS_ERROR, type RenderLine } from "./render-lines.ts";

/**
 * Shared presentation for transcript notices, following Codex's compact
 * history-cell model: a one-line status summary, a `└` gutter for details,
 * no persistent row for quiet successes, and no bordered cards.
 */

export type NoticeTone = "success" | "error" | "info";

const LONG_FORM_LINE_LIMIT = 10;
const OUTPUT_MAX_LINES = 3;

const ERROR_TITLE = /\b(?:fail(?:ed|ure)?|error|denied|unavailable|cannot|can't|cancelled|canceled|interrupted|timed out)\b|失败|错误/i;
const SUCCESS_TITLE = /\b(?:completed|complete|done|success|succeeded|copied|saved|created|started|resumed|ready)\b|完成|成功|已复制/i;

/** Classify a notice title so its marker can carry the outcome at a glance. */
export function noticeTone(title?: string): NoticeTone {
  if (!title) return "info";
  if (ERROR_TITLE.test(title)) return "error";
  if (SUCCESS_TITLE.test(title)) return "success";
  return "info";
}

function noticeGlyph(tone: NoticeTone): string {
  const pixel = pixelGlyphs();
  if (tone === "success") return pixel?.done ?? STATUS_DONE;
  if (tone === "error") return pixel?.error ?? STATUS_ERROR;
  return "•";
}

type ParsedNotice =
  | { kind: "summary"; text: string }
  | { kind: "meta"; label: string; value: string }
  | { kind: "output"; label: string; lines: string[] }
  | { kind: "text"; text: string };

/**
 * Task IDs are 40+ character handles. The dashboard already identifies tasks
 * by their first 8 characters and every lookup accepts a unique prefix, so
 * the transcript keeps the same short form instead of a full-width hex blob.
 */
function compactMetaValue(label: string, value: string): string {
  if (!/task\s*id/i.test(label)) return value;
  return value.length <= 12 ? value : `${value.slice(0, 8)}…`;
}

/** `Task ID: bg_…`, `Duration: 1.2s`, `Branch: feat/x`. */
const META_RE = /^([A-Za-z][A-Za-z0-9 ()/._-]{0,23}):\s*(\S.*)$/;
/** A bare `Output:` header introduces the remaining body as captured text. */
const OUTPUT_RE = /^([A-Za-z][A-Za-z0-9 ()/._-]{0,23}):\s*$/;
/** `final-test-6: completed` is a summary, not a key/value metadata row. */
const SUMMARY_RE = /^([^:]{1,48}):\s+(\S.*)$/;
/** Only a leading status word makes `name: status` a summary row. */
const SUMMARY_STATUS_RE = /^(?:completed|complete|done|success|succeeded|failed|failure|error|running|starting|queued|cancelled|canceled|interrupted|timed out|partial|completed with partial results)\b/i;
/** The compact exec layout is reserved for completion notices with a task ID. */
const CARD_TITLE_RE = /^background (?:task|sub-agent) (?:completed|failed)$/i;

export function parseNoticeBody(body: string): ParsedNotice[] {
  const lines = body.replace(/\r/g, "").split("\n");
  const parsed: ParsedNotice[] = [];
  let summarySeen = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const trimmed = line.trim();
    if (!trimmed) continue;

    const output = OUTPUT_RE.exec(trimmed);
    if (output) {
      parsed.push({ kind: "output", label: output[1]!, lines: lines.slice(index + 1) });
      break;
    }

    if (!summarySeen) {
      const summary = SUMMARY_RE.exec(trimmed);
      if (summary && SUMMARY_STATUS_RE.test(summary[2]!.trim())) {
        parsed.push({ kind: "summary", text: `${summary[1]!.trim()} · ${summary[2]!.trim()}` });
        summarySeen = true;
        continue;
      }
    }

    const meta = META_RE.exec(trimmed);
    if (meta) {
      parsed.push({ kind: "meta", label: meta[1]!, value: meta[2]!.trim() });
      summarySeen = true;
      continue;
    }

    parsed.push({ kind: "text", text: line });
    summarySeen = true;
  }
  return parsed;
}

/**
 * Word-boundary wrap for prose rows. Hard grapheme wrapping splits tokens
 * like `MINI_AGENT_TUI_LAYOUT=document` in half, so plain notices keep whole
 * words; an over-long token still falls back to grapheme wrapping.
 */
function wrapWords(text: string, columns: number): string[] {
  const budget = Math.max(1, columns);
  if (!text) return [""];
  // Short rows pass through untouched: notices like `/help` and MCP status
  // rely on their deliberate column spacing (`docs  ready`), and re-joining
  // words would silently collapse it.
  if (text.length <= budget) return [text];
  // Preserve a leading indent (nested metadata) on every wrapped row.
  const leading = /^\s*/.exec(text)?.[0] ?? "";
  const indent = leading.length < budget ? leading : "";
  const body = indent ? text.slice(indent.length) : text;
  const bodyBudget = Math.max(1, budget - indent.length);
  const rows: string[] = [];
  let current = "";
  for (const word of body.split(/\s+/).filter(Boolean)) {
    if (!current && word.length > bodyBudget) {
      // Long unbroken token: grapheme-safe hard split, keeping the last chunk
      // as the current row so following words can still share it.
      const chunks = chunkToken(word, bodyBudget);
      rows.push(...chunks.slice(0, -1).map((chunk) => `${indent}${chunk}`));
      current = chunks.at(-1) ?? "";
      continue;
    }
    if (current && current.length + 1 + word.length > bodyBudget) {
      rows.push(`${indent}${current}`);
      current = "";
    }
    current = current ? `${current} ${word}` : word;
  }
  if (current || rows.length === 0) rows.push(`${indent}${current}`);
  return rows;
}

function chunkToken(token: string, budget: number): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const grapheme of token) {
    if (current.length + grapheme.length > budget && current) {
      chunks.push(current);
      current = "";
    }
    current += grapheme;
  }
  if (current) chunks.push(current);
  return chunks;
}

function trimTrailingBlank(lines: readonly string[]): string[] {
  const copy = [...lines];
  while (copy.length > 0 && copy[copy.length - 1]!.trim() === "") copy.pop();
  return copy;
}

/**
 * A "quiet" completion is a summary plus metadata whose only output is the
 * `(no output)` placeholder. Those are the majority of background finishes,
 * and a four-row card for each one buries the conversation.
 */
function isQuietCompletion(parts: readonly ParsedNotice[]): boolean {
  const summary = parts.find((part) => part.kind === "summary");
  if (!summary) return false;
  return parts.every((part) => {
    if (part.kind === "summary" || part.kind === "meta") return true;
    if (part.kind !== "output") return false;
    const visible = trimTrailingBlank(part.lines.map((line) => line.trim()));
    return visible.length === 0 || (visible.length === 1 && /^\(no output\)$/i.test(visible[0]!));
  });
}

/**
 * Project one notice into shared render rows.
 *
 * `keyPrefix` keeps row identities stable per transcript index. The returned
 * lines are logical (unwrapped); each renderer applies its own width budget,
 * so the Ink feed, the headless frame, and scrollback stay in sync.
 */
export function noticeRenderLines(
  title: string | undefined,
  body: string,
  options: { keyPrefix: string; indent?: number; width?: number },
): RenderLine[] {
  const resolvedTitle = noticeTitle(title);
  const tone = noticeTone(resolvedTitle);
  const source = noticeText(body);
  const sourceLines = trimTrailingBlank(source.split("\n"));
  const nonEmpty = sourceLines.filter((line) => line.trim() !== "");
  const parsed = parseNoticeBody(source);
  const hasTaskId = parsed.some((part) => part.kind === "meta" && /task\s*id/i.test(part.label));
  // Structured bodies (summary/meta/output) stay cards however long the
  // captured output is; plain prose keeps the old layout once it stops
  // fitting on one screen.
  const compactExec = resolvedTitle !== undefined
    && CARD_TITLE_RE.test(resolvedTitle)
    && hasTaskId;
  const indent = Math.max(0, options.indent ?? 0);
  const lines: RenderLine[] = [];

  if (!compactExec) {
    if (resolvedTitle) {
      lines.push({
        key: `${options.keyPrefix}-title`,
        text: resolvedTitle,
        prefix: `${noticeGlyph(tone)} `,
        prefixTone: tone === "info" ? "default" : tone,
        style: "assistant",
        tone: tone === "info" ? undefined : tone,
        bold: true,
        indent,
      });
    }
    sourceLines.forEach((line, index) => {
      const prefix = resolvedTitle ? "  " : "";
      const budget = options.width === undefined ? undefined : Math.max(1, options.width - indent - prefix.length);
      const wrapped = budget === undefined ? [line] : wrapWords(line, budget);
      wrapped.forEach((text, wrappedIndex) => {
        lines.push({
          key: `${options.keyPrefix}-body-${index}-${wrappedIndex}`,
          text,
          prefix,
          style: "muted",
          dim: true,
          indent,
        });
      });
    });
    return lines;
  }

  const summary = parsed.find((part): part is Extract<ParsedNotice, { kind: "summary" }> => part.kind === "summary");
  const output = parsed.find((part): part is Extract<ParsedNotice, { kind: "output" }> => part.kind === "output");
  const outputLines = output
    ? trimTrailingBlank(output.lines.map((line) => line.trimEnd()))
    : [];
  const hasRealOutput = outputLines.length > 0 && !(outputLines.length === 1 && /^\(no output\)$/i.test(outputLines[0]!.trim()));
  if (tone === "success" && !hasRealOutput) return [];

  let row = 0;
  const push = (line: Omit<RenderLine, "key">): void => {
    const prefix = line.prefix ?? "";
    const budget = options.width === undefined
      ? undefined
      : Math.max(1, options.width - indent - prefix.length);
    const wrapped = budget === undefined ? [line.text] : wrapWords(line.text, budget);
    wrapped.forEach((text) => {
      lines.push({ ...line, text, key: `${options.keyPrefix}-row-${row}`, indent });
      row += 1;
    });
  };

  const summaryText = summary?.text.replace(/ · (?:completed|completed with partial results|failed(?: \(exit \d+\))?)$/i, "")
    ?? resolvedTitle
    ?? "Background task";
  const exitCode = /(?:^|\()exit (\d+)\)/i.exec(summary?.text ?? "")?.[1];
  const actionLabel = tone === "error"
    ? `Exited${exitCode ? ` (status ${exitCode})` : ""}`
    : "Ran";
  push({
    text: `${actionLabel} ${summaryText}`,
    prefix: `${noticeGlyph(tone)} `,
    prefixTone: tone === "info" ? "default" : tone,
    style: "assistant",
    tone: tone === "info" ? undefined : tone,
    bold: false,
  });

  const preview = hasRealOutput ? outputLines.slice(-OUTPUT_MAX_LINES) : [];
  if (preview.length === 0) {
    push({ text: "(no output)", prefix: "  └ ", style: "muted", dim: true });
  } else {
    preview.forEach((line, index) => {
      push({ text: line, prefix: index === 0 ? "  └ " : "    ", style: "muted", dim: true });
    });
    const hidden = outputLines.length - preview.length;
    if (hidden > 0) {
      push({
        text: `… ${hidden} more ${hidden === 1 ? "line" : "lines"}`,
        prefix: "    ",
        style: "muted",
        dim: true,
      });
    }
  }
  return lines;
}
