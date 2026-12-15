import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useInput, useStdin } from "ink";
import { isKittyProtocolKey, isMouseEvent, parseMouseWheel } from "../mouse-events.ts";
import { terminalStringWidth } from "../terminal-width.ts";
import {
  clampCursor,
  moveToLineEnd,
  moveToLineStart,
  moveVertical,
  moveWordLeft,
  moveWordRight,
  splitGraphemes,
} from "../input-editing.ts";
import type { TerminalInputHistory } from "../terminal-input-history.ts";

export function isPasteShortcut(input: string, key?: { ctrl?: boolean; meta?: boolean }): boolean {
  return Boolean((key?.ctrl || key?.meta) && (input === "v" || input === "V" || input === "\u0016"));
}

export const isImagePasteShortcut = isPasteShortcut;

function promptHistoryDirection(
  input: string,
  key: { ctrl?: boolean; meta?: boolean },
): -1 | 1 | undefined {
  if (!key.ctrl && !key.meta) return undefined;
  if (input === "p" || input === "P" || input === "\u0010") return -1;
  if (input === "n" || input === "N" || input === "\u000e") return 1;
  return undefined;
}

export type PromptInputProps = {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  onTab?: (value: string) => void;
  onPasteImage?: () => unknown | Promise<unknown>;
  pasteEnabled?: boolean;
  focus?: boolean;
  mask?: string;
  placeholder?: string;
  attachments?: string[];
  /** Optional history instance for Ctrl/Cmd+P (older) and Ctrl/Cmd+N (newer) recall */
  inputHistory?: TerminalInputHistory;
  /** Prevent prompt editing from consuming arrows owned by an overlay. */
  disableArrowNavigation?: boolean;
  /** Enable the migration's new word/Home/End editing behavior. */
  enhancedEditingEnabled?: boolean;
  /** When false, the prompt renders but never edits the draft (an overlay owns it). */
  editable?: boolean;
  /** Called when the prompt forwards a transcript scroll request to the app. */
  onScrollContext?: (direction: "up" | "down") => void;
  /** Let an owning overlay handle selected control chords before prompt editing. */
  onControlKey?: (input: string, key: { ctrl?: boolean; meta?: boolean; return?: boolean }) => boolean;
};

const MAX_VISIBLE_LINES = 10;

function isKittyCtrlEnter(data: string): boolean {
  return /^\x1b?\[13;5u$/.test(data);
}

export function estimatePromptInputRows(value: string, width: number, placeholder = ""): number {
  const columns = Math.max(1, Math.floor(width));
  if (!value) return wrappedRows(placeholder, columns);

  const lines = value.split("\n");
  const visibleLineCount = Math.min(MAX_VISIBLE_LINES, lines.length);
  let maxRows = 1;
  for (let start = 0; start <= lines.length - visibleLineCount; start++) {
    const visible = lines.slice(start, start + visibleLineCount);
    const lineRows = visible.map((line) => wrappedRows(line, columns));
    const cursorExtraRow = Math.max(
      ...visible.map((line, index) => wrappedRows(`${line} `, columns) - lineRows[index]!),
    );
    maxRows = Math.max(maxRows, lineRows.reduce((total, rows) => total + rows, 0) + cursorExtraRow);
  }
  return maxRows;
}

function wrappedRows(line: string, columns: number): number {
  return Math.max(1, Math.ceil(terminalStringWidth(line) / columns));
}

function joinGraphemes(parts: string[]): string {
  return parts.join("");
}

function insertAt(parts: string[], cursor: number, text: string): { next: string; cursor: number } {
  const inserted = splitGraphemes(text);
  const nextParts = [...parts.slice(0, cursor), ...inserted, ...parts.slice(cursor)];
  return { next: joinGraphemes(nextParts), cursor: cursor + inserted.length };
}

function deleteBefore(parts: string[], cursor: number): { next: string; cursor: number } {
  if (cursor <= 0) return { next: joinGraphemes(parts), cursor };
  const nextParts = [...parts.slice(0, cursor - 1), ...parts.slice(cursor)];
  return { next: joinGraphemes(nextParts), cursor: cursor - 1 };
}

function renderInverse(text: string): React.ReactElement {
  return <Text inverse>{text || " "}</Text>;
}

export function PromptInput({
  value,
  onChange,
  onSubmit,
  onTab,
  onPasteImage,
  pasteEnabled = true,
  focus = true,
  mask,
  placeholder = "",
  attachments,
  inputHistory,
  disableArrowNavigation = false,
  enhancedEditingEnabled = false,
  editable = true,
  onScrollContext,
  onControlKey,
}: PromptInputProps): React.ReactElement {
  const { internal_eventEmitter } = useStdin();
  const parts = useMemo(() => splitGraphemes(value), [value]);
  const [cursor, setCursor] = useState(() => parts.length);
  const cursorRef = useRef(cursor);
  const valueRef = useRef(value);
  const previousValueRef = useRef(value);
  const partsRef = useRef(parts);
  cursorRef.current = cursor;
  valueRef.current = value;
  partsRef.current = parts;

  useEffect(() => {
    const previousParts = splitGraphemes(previousValueRef.current);
    const nextCount = parts.length;
    setCursor((current) => {
      if (current >= previousParts.length) return nextCount;
      return clampCursor(current, nextCount);
    });
    previousValueRef.current = value;
  }, [value, parts.length]);

  const apply = (next: string, nextCursor: number) => {
    valueRef.current = next;
    cursorRef.current = nextCursor;
    partsRef.current = splitGraphemes(next);
    setCursor(nextCursor);
    if (next !== value) onChange(next);
  };

  useEffect(() => {
    const handleRawInput = (data: string) => {
      const direction = parseMouseWheel(data);
      if (direction && onScrollContext) onScrollContext(direction);
    };
    internal_eventEmitter.on("input", handleRawInput);
    return () => {
      internal_eventEmitter.removeListener("input", handleRawInput);
    };
  }, [internal_eventEmitter, onScrollContext]);

  useInput(
    (input, key) => {
      // Ink 5 does not expose wheel fields on Key. The raw listener above
      // handles SGR and X10 mouse reports; keep complete mouse or kitty
      // keyboard-protocol sequences out of the prompt value if Ink forwards
      // them here as text.
      if (isMouseEvent(input)) return;
      if ((key.ctrl || key.meta) && onControlKey?.(input, key)) return;
      const currentParts = partsRef.current;
      const currentCursor = clampCursor(cursorRef.current, currentParts.length);

      if (isKittyCtrlEnter(input)) {
        if (!onControlKey?.(input, { ctrl: true, return: true })) {
          const inserted = insertAt(currentParts, currentCursor, "\n");
          apply(inserted.next, inserted.cursor);
        }
        return;
      }
      if (isKittyProtocolKey(input)) return;

      // An option-list question owns the keyboard, so the prompt must not edit
      // the draft from a stray key. Shift+Tab and other chords handled above
      // still reach the global handler; plain typing/Enter is swallowed here.
      if (!editable) return;

      if (key.tab && key.shift) {
        // Shift+Tab is handled by the global keyboard handler for permission mode cycling.
        // Return without consuming so the event propagates to the parent handler.
        return;
      }

      if (isPasteShortcut(input, key)) {
        if (pasteEnabled && onPasteImage) void onPasteImage();
        return;
      }

      if (key.tab) {
        onTab?.(valueRef.current);
        return;
      }

      if (key.return) {
        if (key.meta || key.ctrl) {
          const inserted = insertAt(currentParts, currentCursor, "\n");
          apply(inserted.next, inserted.cursor);
          return;
        }
        inputHistory?.resetNavigation();
        onSubmit(valueRef.current);
        return;
      }

      if (key.ctrl && (input === "j" || input === "J")) {
        const inserted = insertAt(currentParts, currentCursor, "\n");
        apply(inserted.next, inserted.cursor);
        return;
      }

      if (enhancedEditingEnabled && !disableArrowNavigation && key.ctrl && key.leftArrow) {
        setCursor(moveWordLeft(currentParts, currentCursor));
        return;
      }
      if (enhancedEditingEnabled && !disableArrowNavigation && key.ctrl && key.rightArrow) {
        setCursor(moveWordRight(currentParts, currentCursor));
        return;
      }

      const historyDirection = promptHistoryDirection(input, key);
      if (historyDirection !== undefined) {
        // Antigravity-style input-history navigation on Ctrl/Cmd+P (older) and
        // Ctrl/Cmd+N (newer), decoupled from transcript scrolling so the arrow
        // keys never fight over vertical navigation. Ink may deliver these
        // chords as "p"/"n" or as their C0 control characters.
        if (inputHistory) {
          const next = inputHistory.navigate(historyDirection, valueRef.current);
          if (next !== undefined) {
            onChange(next);
            setCursor(splitGraphemes(next).length);
            return;
          }
        }
        return;
      }

      // Leave other Ctrl/Meta chords to the app (thinking, scroll, exit).
      if (key.ctrl || key.meta) return;

      const navigationKey = key as typeof key & { home?: boolean; end?: boolean };
      if (enhancedEditingEnabled && navigationKey.home) {
        setCursor(moveToLineStart(currentParts, currentCursor));
        return;
      }
      if (enhancedEditingEnabled && navigationKey.end) {
        setCursor(moveToLineEnd(currentParts, currentCursor));
        return;
      }
      if (key.leftArrow) {
        setCursor(clampCursor(currentCursor - 1, currentParts.length));
        return;
      }
      if (key.rightArrow) {
        setCursor(clampCursor(currentCursor + 1, currentParts.length));
        return;
      }

      if (key.upArrow || key.downArrow) {
        // Antigravity-style: arrow keys always scroll the transcript. Input
        // history now lives on Ctrl/Cmd+P / Ctrl/Cmd+N, so arrows are dedicated
        // to conversation navigation and never gated on an empty prompt.
        if (disableArrowNavigation || key.shift) return;
        const isMultiLine = valueRef.current.includes("\n");
        if (isMultiLine) {
          // Multi-line: move between text rows first; spill to transcript
          // scrolling at the first/last row so the conversation stays reachable.
          const moved = moveVertical(currentParts, currentCursor, key.upArrow ? -1 : 1);
          if (moved.cursor !== currentCursor) {
            setCursor(moved.cursor);
            return;
          }
        }
        onScrollContext?.(key.upArrow ? "up" : "down");
        return;
      }

      // Ink reports terminal Backspace (\x7f) as `delete`. Treat both as
      // delete-before so CJK/emoji graphemes are removed in one stroke.
      if (key.backspace || key.delete || input === "\x7f") {
        const next = deleteBefore(currentParts, currentCursor);
        apply(next.next, next.cursor);
        return;
      }

      if (!input) return;
      if (input.length === 1 && input < " " && input !== "\t" && input !== "\n") return;

      const inserted = insertAt(currentParts, currentCursor, input);
      apply(inserted.next, inserted.cursor);
    },
    { isActive: focus },
  );

  const displayParts = mask
    ? currentMaskedParts(parts.length, mask)
    : parts;
  const safeCursor = clampCursor(cursor, displayParts.length);

  return (
    <Box flexDirection="column" flexGrow={1} minWidth={0}>
      {attachments && attachments.length > 0 && (
        <Box flexDirection="row" flexWrap="wrap">
          {attachments.map((_, i) => (
            <Text key={`img-${i}`} color="cyan">[Image #{i + 1}] </Text>
          ))}
        </Box>
      )}
      <PromptLines
        parts={displayParts}
        cursor={safeCursor}
        focus={focus}
        placeholder={placeholder}
      />
    </Box>
  );
}

function currentMaskedParts(count: number, mask: string): string[] {
  const unit = mask || "*";
  return Array.from({ length: count }, () => unit);
}

function PromptLines({
  parts,
  cursor,
  focus,
  placeholder,
}: {
  parts: string[];
  cursor: number;
  focus: boolean;
  placeholder: string;
}): React.ReactElement {
  if (parts.length === 0) {
    if (!focus) return <Text dimColor>{placeholder}</Text>;
    if (!placeholder) return <Text>{renderInverse(" ")}</Text>;
    const placeholderParts = splitGraphemes(placeholder);
    return (
      <Text>
        <Text inverse>{placeholderParts[0] ?? " "}</Text>
        <Text dimColor>{placeholderParts.slice(1).join("")}</Text>
      </Text>
    );
  }

  const lines = splitDisplayLines(parts, cursor);
  // Keep the cursor in view when a multiline prompt grows beyond the fixed
  // input viewport. The old head-only slice made editing the later lines feel
  // broken because the active cell disappeared from the screen.
  const cursorLine = Math.max(0, lines.findIndex((line) =>
    line.cursorAtEnd || line.cells.some((cell) => cell.cursor),
  ));
  const start = Math.max(0, Math.min(cursorLine - MAX_VISIBLE_LINES + 1, lines.length - MAX_VISIBLE_LINES));
  const visible = lines.slice(start, start + MAX_VISIBLE_LINES);

  return (
    <Box flexDirection="column">
      {visible.map((line, index) => (
        <Text key={`${index}:${line.text}`}>
          {line.cells.map((cell, cellIndex) => (
            cell.cursor && focus
              ? <Text key={cellIndex} inverse>{cell.text || " "}</Text>
              : <Text key={cellIndex}>{cell.text}</Text>
          ))}
          {line.cursorAtEnd && focus ? renderInverse(" ") : null}
        </Text>
      ))}
    </Box>
  );
}

type DisplayCell = { text: string; cursor: boolean };
type DisplayLine = { text: string; cells: DisplayCell[]; cursorAtEnd: boolean };

function splitDisplayLines(parts: string[], cursor: number): DisplayLine[] {
  const lines: DisplayLine[] = [];
  let cells: DisplayCell[] = [];
  let text = "";
  let cursorAtEnd = cursor === 0 && parts.length === 0;

  const flush = () => {
    lines.push({ text, cells, cursorAtEnd });
    cells = [];
    text = "";
    cursorAtEnd = false;
  };

  parts.forEach((part, index) => {
    if (part === "\n") {
      cursorAtEnd = cursor === index;
      flush();
      if (cursor === index + 1 && index === parts.length - 1) cursorAtEnd = true;
      return;
    }
    cells.push({ text: part, cursor: cursor === index });
    text += part;
    if (cursor === index + 1 && index === parts.length - 1) cursorAtEnd = true;
  });
  flush();
  if (lines.length === 0) lines.push({ text: "", cells: [], cursorAtEnd: cursor === 0 });
  return lines;
}
