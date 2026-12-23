import { wrapTerminalLine } from "./terminal-width.ts";

export const PERMISSION_DETAIL_VIEWPORT_ROWS = 2;

/** Full JSON argument rendering, wrapped to the available card width for scrolling. */
export function permissionArgumentLines(args: Record<string, unknown>, width = 80): string[] {
  let serialized: string;
  try {
    serialized = JSON.stringify(args, null, 2) ?? "{}";
  } catch {
    return ["[Arguments could not be rendered]"];
  }
  serialized = serialized.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (character) =>
    `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}`,
  );
  const contentWidth = Math.max(1, width - 8);
  return serialized.split("\n").flatMap((line) => wrapTerminalLine(line, contentWidth));
}

export function permissionDetailWindow(
  lines: readonly string[],
  offset: number,
  rowCount = PERMISSION_DETAIL_VIEWPORT_ROWS,
): { start: number; end: number; lines: string[] } {
  const count = Math.max(1, Math.floor(rowCount));
  const lastStart = Math.max(0, lines.length - count);
  const start = Math.max(0, Math.min(lastStart, Math.floor(offset)));
  const visible = lines.slice(start, start + count);
  while (visible.length < count) visible.push("");
  return { start, end: Math.min(lines.length, start + count), lines: visible };
}
