import React from "react";
import { Box, Text } from "ink";
import { TUI_COLORS as C } from "../theme.ts";
import { CardFrame } from "./CardFrame.tsx";
import type { PendingQuestionState } from "../state.ts";
import {
  askUserOptionRows,
  formatAskUserOptionRow,
  formatAskUserOtherRow,
} from "../ask-user-card-metrics.ts";

type AskUserPanelProps = {
  question: PendingQuestionState;
  width?: number;
};

/**
 * Question card for the `ask_user` tool.
 *
 * Row count is governed by the shared `askUserCardRows` (via the layout
 * budget), so this panel and the headless row model in
 * `terminal-overlay-lines.ts` must render the same number of lines. Both use
 * `askUserOptionRows` for the windowed option list and `formatAskUserOptionRow`
 * for each row's text, so only styling differs between the two paths — never
 * the height or the option text.
 *
 * Order matches the row model: title, question, options, hint, reason.
 */
export const AskUserPanel = React.memo(function AskUserPanel({ question, width }: AskUserPanelProps): React.ReactElement {
  const options = question.options ?? [];
  const { start, end } = askUserOptionRows(options, question.cursor);
  return (
    <CardFrame borderColor={C.running} width={width}>
      <Box gap={1} minWidth={0}>
        <Text color={C.running} bold wrap="truncate-end">? {question.title ?? "Question"}</Text>
      </Box>
      <Text color={C.assistant} bold wrap="truncate-end">{question.question}</Text>
      {options.length > 0 ? (
        <Box flexDirection="column">
          {options.slice(start, end).map((option, offset) => {
            const index = start + offset;
            const active = index === question.cursor;
            return (
              <Text
                key={`${index}-${option}`}
                color={C.assistant}
                backgroundColor={active ? C.selection : undefined}
                bold={active}
                wrap="truncate-end"
              >
                {formatAskUserOptionRow(
                  option,
                  index,
                  active,
                  question.multiSelect,
                  question.selected.includes(index),
                  question.recommended?.includes(index) ?? false,
                )}
              </Text>
            );
          })}
          <Text
            color={C.assistant}
            backgroundColor={question.cursor === options.length ? C.selection : undefined}
            bold={question.cursor === options.length}
            wrap="truncate-end"
          >
            {formatAskUserOtherRow(question.cursor === options.length, options.length)}
          </Text>
        </Box>
      ) : null}
      <Box gap={1}>
        {options.length > 0 ? (
          <>
            <Text color={C.running} bold>↑/↓ Move</Text>
            <Text color={C.muted}>·</Text>
            <Text color={C.assistant}>Enter Answer</Text>
            <Text color={C.muted}>·</Text>
            <Text color={C.assistant}>O Other</Text>
            <Text color={C.muted}>·</Text>
            {question.workflow === "specdev-clarification" ? (
              <>
                <Text color={C.assistant}>M Change coder model</Text>
                <Text color={C.muted}>·</Text>
              </>
            ) : null}
            {question.recommended?.length ? (
              <>
                <Text color={C.running}>★ Recommended</Text>
                <Text color={C.muted}>·</Text>
              </>
            ) : null}
          </>
        ) : null}
        {options.length === 0 && question.workflow === "specdev-clarification" ? (
          <Text color={C.muted} dimColor wrap="truncate-end">
            Type /specdev-model &lt;model&gt; to switch coder
          </Text>
        ) : null}
        <Text color={C.muted}>Esc Skip</Text>
      </Box>
      {question.reason ? (
        <Text color={C.muted} dimColor wrap="truncate-end">{question.reason}</Text>
      ) : null}
    </CardFrame>
  );
});
