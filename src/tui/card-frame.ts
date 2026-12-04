import type { RenderLine } from "./render-lines.ts";
import { panelBorderGlyphs } from "./pixel-glyphs.ts";
import { terminalStringWidth } from "./terminal-width.ts";

/**
 * Shared chrome for the confirmation cards that render between the feed and
 * the input row (permission, mode request, plan approval, ask_user question).
 *
 * Every card must satisfy one contract: the Ink component, the headless row
 * model, and the `useSessionLayout` height budget all agree on the same row
 * count. Historically each card re-implemented the border primitives and its
 * own budget constant, and a missed reservation overflowed the frame (Ink
 * clears the whole screen on overflow). This module centralizes:
 *
 *   - the row primitives (`panelTopLine` / `panelContentLine` / `panelBottomLine`)
 *   - `assertCardBudget`, the drift guard every row model must run its rows
 *     through before returning them
 *
 * A new card supplies its content rows and a budget function; it cannot forget
 * the guard because the rows only reach the screen through `assertCardBudget`.
 */

export type PanelTone = RenderLine["tone"];

function clipPanelText(value: string, width: number): string {
  if (terminalStringWidth(value) <= width) return value;
  let result = "";
  let used = 0;
  for (const grapheme of value) {
    const next = terminalStringWidth(grapheme);
    if (used + next > Math.max(0, width - 1)) break;
    result += grapheme;
    used += next;
  }
  return `${result}…`;
}

/**
 * Shared full-width card rows used by permission, plan, and tool panels.
 * The border glyphs come from the live theme registry: the default theme keeps
 * the `╭ ╮ ╰ ╯ │ ─` card, while a pixel theme swaps in the block set. All
 * glyphs are single-width, so the width-undefined prefixes (`╭─ `, `│  `,
 * `╰─ `) keep their display width of 3 and every row stays `safeWidth` wide.
 */
export function panelTopLine(key: string, title: string, width?: number, tone?: PanelTone): RenderLine {
  const b = panelBorderGlyphs();
  if (width === undefined) return { key, text: title, prefix: `${b.topCorner}${b.topMid} `, style: "border", tone, bold: true };
  const safeWidth = Math.max(12, width);
  const caption = `${b.topMid} ${clipPanelText(title, safeWidth - 6)} `;
  const fill = Math.max(1, safeWidth - 2 - terminalStringWidth(caption));
  return { key, text: `${b.topCorner}${caption}${b.topMid.repeat(fill)}${b.topRightCorner}`, style: "border", tone, bold: true };
}

export function panelContentLine(
  key: string,
  text: string,
  style: RenderLine["style"],
  options: { width?: number; tone?: PanelTone; dim?: boolean; bold?: boolean; strikethrough?: boolean; background?: RenderLine["background"] } = {},
): RenderLine {
  const b = panelBorderGlyphs();
  if (options.width === undefined) {
    return {
      key,
      text,
      prefix: `${b.side}  `,
      style,
      tone: options.tone,
      dim: options.dim,
      bold: options.bold,
      strikethrough: options.strikethrough,
      background: options.background,
    };
  }
  const safeWidth = Math.max(12, options.width);
  const payloadWidth = Math.max(1, safeWidth - 4);
  const clipped = clipPanelText(text, payloadWidth);
  const padding = " ".repeat(Math.max(0, payloadWidth - terminalStringWidth(clipped)));
  return {
    key,
    text: `${clipped}${padding} ${b.sideEnd}`,
    prefix: `${b.side} `,
    style,
    tone: options.tone,
    dim: options.dim,
    bold: options.bold,
    strikethrough: options.strikethrough,
    background: options.background,
  };
}

export function panelBottomLine(key: string, width?: number): RenderLine {
  const b = panelBorderGlyphs();
  if (width === undefined) return { key, text: "", prefix: `${b.bottomCorner}${b.bottomMid} `, style: "border", dim: true };
  const safeWidth = Math.max(12, width);
  return { key, text: `${b.bottomCorner}${b.bottomMid.repeat(safeWidth - 2)}${b.bottomRightCorner}`, style: "border", dim: true };
}

/**
 * Drift guard: a card's row model must render exactly the rows the layout
 * budget reserves. Returning the rows unchanged keeps call sites to one line.
 * The message names the card so a failure points straight at the renderer.
 */
export function assertCardBudget(name: string, rows: readonly RenderLine[], budget: number): RenderLine[] {
  if (rows.length !== budget) {
    throw new Error(`${name} card row budget drifted: rendered ${rows.length}, reserved ${budget}`);
  }
  return [...rows];
}
