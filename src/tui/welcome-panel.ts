import type { RenderLine } from "./render-lines.ts";
import { terminalStringWidth } from "./terminal-width.ts";
import { TUI_BRAND_HEADER_HEIGHT, TUI_BRAND_NAME, TUI_BRAND_VERSION, TUI_WELCOME_PANEL_HEIGHT } from "./brand.ts";
import { pixelGlyphs } from "./pixel-glyphs.ts";

export type WelcomePanelData = {
  title?: string;
  version?: string;
  model?: string;
  billing?: string;
  cwd?: string;
  tips?: string[];
  updates?: string[];
};

export type WelcomePanelRowKind = "border" | "heading" | "art" | "body";

export type WelcomePanelRow = {
  text: string;
  kind: WelcomePanelRowKind;
};

const DEFAULT_TIPS = [
  "Use /help to see available commands",
  "Use /model to choose a provider and model",
];

const DEFAULT_UPDATES = [
  "Sessions resume with /resume",
  "Plans and Todo stay visible across turns",
  "Tools and subagents stream live status",
];

const BRAND_ART = [
  " ▗█████▖ ",
  "▝▜█████▛▘",
  "  ▘▘ ▝▝  ",
] as const;

/**
 * Welcome art for the active theme. Pixel themes swap the brand mark for a
 * `?` block; both are three single-width rows so the panel height budget
 * (`TUI_WELCOME_PANEL_HEIGHT`) and the per-row width assertions stay valid.
 */
function brandArt(): readonly string[] {
  return pixelGlyphs()?.brandArt ?? BRAND_ART;
}

/** Blank columns kept between panel text and its `│` borders. */
const CELL_PADDING = 1;

/** The wide welcome panel is intentionally unavailable below this width. */
export const WELCOME_PANEL_MIN_WIDTH = 70;

/**
 * Rows the `<Header>` occupies for the given width.
 *
 * Must mirror the component's two branches exactly: the wide welcome panel
 * (`buildWelcomePanelRows`, `TUI_WELCOME_PANEL_HEIGHT`) or the compact
 * identity bar (1 row). Reserving anything else leaves a blank band, because
 * the chrome budget subtracts this number while Ink paints the component's
 * own rows. The narrow case used to reserve 3 rows for a 1-row bar.
 */
export function getWelcomeHeaderHeight(width: number | undefined, showWelcome: boolean | undefined): number {
  return showWelcome && (width ?? 0) >= WELCOME_PANEL_MIN_WIDTH
    ? TUI_WELCOME_PANEL_HEIGHT
    : TUI_BRAND_HEADER_HEIGHT;
}

/**
 * Build the fixed-width welcome frame used by the Ink UI.
 * Keeping the row geometry here handles narrow terminals and wide characters
 * in model references or paths.
 */
export function buildWelcomePanelRows(width: number, data: WelcomePanelData = {}): WelcomePanelRow[] {
  const safeWidth = Math.max(WELCOME_PANEL_MIN_WIDTH, Math.floor(width));
  const resolvedVersion = data.version ?? TUI_BRAND_VERSION;
  const title = `${data.title ?? TUI_BRAND_NAME}${resolvedVersion ? ` v${resolvedVersion}` : ""}`;
  const leftWidth = Math.min(40, Math.max(28, Math.floor((safeWidth - 3) * 0.32)));
  const rightWidth = Math.max(24, safeWidth - leftWidth - 3);
  const modelLine = [data.model, data.billing ?? "API Usage Billing"].filter(Boolean).join(" · ");
  const tips = [...(data.tips ?? DEFAULT_TIPS), ""].slice(0, 2);
  const updates = [...(data.updates ?? DEFAULT_UPDATES), "", ""].slice(0, 3);
  // Snapshot once so all three art rows come from the same theme even if the
  // user switches themes between renders.
  const art = brandArt();

  const rows: WelcomePanelRow[] = [
    { text: frameTop(safeWidth, title), kind: "border" },
    { text: frameBody(center("Welcome back!", leftWidth), right("Tips for getting started", rightWidth), leftWidth), kind: "heading" },
    { text: frameBody(center("", leftWidth), right(tips[0]!, rightWidth), leftWidth), kind: "body" },
    { text: frameBody(center(art[0] ?? "", leftWidth), right(tips[1]!, rightWidth), leftWidth), kind: "art" },
    { text: frameBody(center(art[1] ?? "", leftWidth), "─".repeat(rightWidth), leftWidth), kind: "art" },
    { text: frameBody(center(art[2] ?? "", leftWidth), right("What's new", rightWidth), leftWidth), kind: "art" },
    { text: frameBody(center("", leftWidth), right(updates[0]!, rightWidth), leftWidth), kind: "body" },
    { text: frameBody(center(modelLine, leftWidth), right(updates[1]!, rightWidth), leftWidth), kind: "body" },
    { text: frameBody(center(data.cwd ?? "", leftWidth), right(updates[2]!, rightWidth), leftWidth), kind: "body" },
    { text: frameBottom(safeWidth), kind: "border" },
  ];
  return rows;
}

export function welcomePanelRenderLines(width: number, data: WelcomePanelData = {}): RenderLine[] {
  return buildWelcomePanelRows(width, data).map((row, index) => ({
    key: `header-welcome-${index}`,
    text: row.text,
    style: row.kind === "border" ? "border" : row.kind === "heading" ? "assistant" : row.kind === "art" ? "assistant" : "muted",
    tone: row.kind === "border" || row.kind === "heading" || row.kind === "art" ? "running" : undefined,
    bold: row.kind === "heading" || row.kind === "art",
    dim: row.kind === "body",
  }));
}

function frameTop(width: number, title: string): string {
  const visibleTitle = fit(title, Math.max(4, width - 6));
  return `╭─ ${visibleTitle} ${"─".repeat(Math.max(0, width - terminalStringWidth(visibleTitle) - 5))}╮`;
}

function frameBottom(width: number): string {
  return `╰${"─".repeat(Math.max(0, width - 2))}╯`;
}

function frameBody(left: string, rightColumn: string, leftWidth: number): string {
  return `│${fit(left, leftWidth)}│${rightColumn}│`;
}

/**
 * Center a value inside a panel cell while always keeping one space of
 * padding on each side. The previous version let a long model name or path
 * fill the cell exactly, so the text touched both `│` borders.
 */
function center(value: string, width: number): string {
  const available = Math.max(1, width - CELL_PADDING * 2);
  const visible = fit(value, available);
  const padding = Math.max(0, width - terminalStringWidth(visible));
  const left = Math.floor(padding / 2);
  return `${" ".repeat(left)}${visible}${" ".repeat(padding - left)}`;
}

/** Left-align a value inside a panel cell with the same guaranteed padding. */
function right(value: string, width: number): string {
  const available = Math.max(1, width - CELL_PADDING * 2);
  const visible = fit(value, available);
  const trailing = Math.max(CELL_PADDING, width - CELL_PADDING - terminalStringWidth(visible));
  return `${" ".repeat(CELL_PADDING)}${visible}${" ".repeat(trailing)}`;
}

function fit(value: string, width: number): string {
  const safeWidth = Math.max(0, width);
  if (terminalStringWidth(value) <= safeWidth) return value;
  if (safeWidth <= 1) return safeWidth === 1 ? "…" : "";
  let result = "";
  let used = 0;
  for (const character of value) {
    const characterWidth = Math.max(1, terminalStringWidth(character));
    if (used + characterWidth > safeWidth - 1) break;
    result += character;
    used += characterWidth;
  }
  return `${result}…`;
}
