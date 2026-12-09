// Ctrl+O popup: lists what is waiting behind the running turn.
// Queued messages are selectable and removable; steering and subagent
// wakeups are read-only. Open/Esc are owned by useKeyboardHandler (so Esc does
// not also cancel the generation); this component only handles ↑↓ and `d`.
import { Box, Text, useInput } from "ink";
import React, { useCallback, useState, useSyncExternalStore } from "react";
import type { PromptQueue } from "../prompt-queue.ts";
import { panelBorderStyle } from "../pixel-glyphs.ts";
import { pickerRangeText, pickerVisibleWindow } from "../picker-window.ts";
import { TUI_COLORS as C } from "../theme.ts";

type QueuePopupProps = {
  queue: PromptQueue;
  steering: () => readonly string[];
  wakeups: () => readonly string[];
};

/**
 * Rows the queued section shows before it clips.
 *
 * The popup floats above the prompt, so an unbounded list would push the
 * input off screen exactly when the queue is longest. Steering and wakeups
 * are informational and stay capped by `MAX_SECONDARY_ROWS`.
 */
const MAX_QUEUED_ROWS = 8;
const MAX_SECONDARY_ROWS = 3;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

function Section({
  title,
  items,
  selected,
  total,
  start = 0,
}: {
  title: string;
  items: readonly string[];
  selected?: number;
  total?: number;
  start?: number;
}): React.ReactElement | null {
  if (items.length === 0) return null;
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>{title}</Text>
      {items.map((text, i) => {
        const index = start + i;
        const isSelected = index === selected;
        return (
          <Text key={index} color={isSelected ? C.user : C.muted} bold={isSelected} wrap="truncate-end">
            {isSelected ? "❯ " : "  "}{selected === undefined ? "↳" : index + 1} {oneLine(text)}
          </Text>
        );
      })}
      {total !== undefined && total > items.length ? (
        <Text color={C.muted}>{pickerRangeText(start, items.length, total)}</Text>
      ) : null}
    </Box>
  );
}

export function QueuePopup({ queue, steering, wakeups }: QueuePopupProps): React.ReactElement {
  const subscribe = useCallback((onChange: () => void) => queue.subscribe(onChange), [queue]);
  const queued = useSyncExternalStore(subscribe, () => queue.list());
  const [selected, setSelected] = useState(0);
  const last = Math.max(0, queued.length - 1);
  const at = Math.min(selected, last);

  useInput((ch, key) => {
    if (key.upArrow) setSelected(Math.max(0, at - 1));
    else if (key.downArrow) setSelected(Math.min(last, at + 1));
    else if (ch === "d" || ch === "D") queue.remove(at);
  });

  const steer = steering();
  const wake = wakeups();
  const queuedWindow = pickerVisibleWindow(queued, at, MAX_QUEUED_ROWS);
  const empty = queued.length + steer.length + wake.length === 0;
  return (
    <Box flexDirection="column" borderStyle={panelBorderStyle("single")} borderColor={C.border} paddingX={1}>
      <Text bold color={C.primary}>
        Queue <Text color={C.muted}>{queued.length} waiting · {steer.length} steering · {wake.length} wakeups</Text>
      </Text>
      {empty ? <Text color={C.muted}>Queue is empty</Text> : null}
      <Section
        title="Queued"
        items={queuedWindow.visible}
        selected={at}
        total={queued.length}
        start={queuedWindow.start}
      />
      <Section title="Steering" items={steer.slice(0, MAX_SECONDARY_ROWS)} total={steer.length} />
      <Section title="Subagent wakeups" items={wake.slice(0, MAX_SECONDARY_ROWS)} total={wake.length} />
      <Box marginTop={1}>
        <Text color={C.muted}>↑↓ select · d remove · esc close</Text>
      </Box>
    </Box>
  );
}
