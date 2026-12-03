import React from "react";
import { Box, Text } from "ink";
import { TUI_COLORS as C } from "../theme.ts";
import { panelBorderStyle } from "../pixel-glyphs.ts";
import type { PendingQuestionState } from "../state.ts";

type AskUserPanelProps = {
  question: PendingQuestionState;
  width?: number;
};

/**
 * Question card for the `ask_user` tool.
 *
 * Parallel to `ModeRequestPanel` on purpose: same border, same tone, same
 * row budget. The difference is that answering here starts the next turn
 * rather than switching a permission mode, so the hint line says "Enter".
 */
export const AskUserPanel = React.memo(function AskUserPanel({ question, width }: AskUserPanelProps): React.ReactElement {
  const options = question.options ?? [];
  return (
    <Box flexDirection="column" borderStyle={panelBorderStyle()} borderColor={C.assistant} paddingX={1} width={width} minWidth={0} overflow="hidden">
      <Box gap={1} minWidth={0}>
        <Text color={C.assistant} bold wrap="truncate-end">? Question</Text>
      </Box>
      <Text color={C.assistant} wrap="truncate-end">{question.question}</Text>
      {question.reason ? (
        <Text color={C.muted} dimColor wrap="truncate-end">{question.reason}</Text>
      ) : null}
      {options.length > 0 ? (
        <Box flexDirection="column">
          {options.slice(0, 6).map((option, index) => {
            const active = index === question.cursor;
            const checked = question.multiSelect && question.selected.includes(index);
            return (
              <Text
                key={`${index}-${option}`}
                color={active ? C.running : C.assistant}
                bold={active}
                wrap="truncate-end"
              >
                {active ? "❯ " : "  "}{question.multiSelect ? (checked ? "[x] " : "[ ] ") : ""}{index + 1}. {option}
              </Text>
            );
          })}
        </Box>
      ) : null}
      <Box gap={1}>
        {options.length > 0 ? (
          <>
            <Text color={C.running} bold>↑/↓ Move</Text>
            <Text color={C.muted}>·</Text>
            <Text color={C.assistant}>Enter Answer</Text>
            <Text color={C.muted}>·</Text>
          </>
        ) : null}
        <Text color={C.muted}>Esc Skip</Text>
      </Box>
    </Box>
  );
});
