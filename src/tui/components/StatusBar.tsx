import React from "react";
import { Box, Text } from "ink";
import type { PermissionMode } from "../state.ts";
import { TUI_COLORS as C } from "../theme.ts";
import { panelBorderStyle } from "../pixel-glyphs.ts";
import { buildStatusSegments, type StatusLineInput } from "../status-line.ts";
import type { ModelThinkingLevel } from "../../pi-ai/types.ts";
import type { GoalSnapshot } from "../../goal/index.ts";
import { useGoalStatusText } from "../hooks/useGoalStatusTicker.ts";

type StatusBarProps = {
  modelName: string;
  tokenEstimate: number;
  contextWindow: number;
  busy: boolean;
  status?: string;
  queuedCount?: number;
  /** Live background task counter, rendered as `N bg tasks` when non-zero. */
  bgTaskCount?: number;
  /** Compact MCP connection summary, for example `MCP 2 ready`. */
  mcpStatus?: string;
  /** Compact goal status segment, for example `Goal 12K/50K`. */
  goalStatus?: string;
  /** Live goal inputs for the leaf ticker; `goalStatus` wins when supplied. */
  goalState?: GoalSnapshot | null;
  goalEnabled?: boolean;
  taskStartedAt?: number;
  permissionMode: PermissionMode;
  thinkingLevel: ModelThinkingLevel;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  promptTokens?: number;  // Total prompt tokens for accurate cache percentage
};

/**
 * Pure render body, exported for direct-call tests (memo-wrapped components
 * are not callable as functions).
 */
export function StatusBarStatic({ modelName, tokenEstimate, contextWindow, busy, status = "Ready", queuedCount = 0, bgTaskCount, mcpStatus, goalStatus, permissionMode, thinkingLevel, cacheReadTokens, cacheWriteTokens, promptTokens }: StatusBarProps): React.ReactElement {
  const segments = buildStatusSegments({
    modelName,
    cwd: undefined,
    permissionMode,
    thinkingLevel,
    contextTokens: tokenEstimate,
    contextWindow,
    busy,
    status,
    queuedCount,
    mcpStatus,
    goalStatus,
    cacheReadTokens,
    cacheWriteTokens,
    promptTokens,
  } satisfies StatusLineInput);
  const bgTaskLabel = bgTaskCount !== undefined && bgTaskCount > 0
    ? ` · ${bgTaskCount} bg task${bgTaskCount === 1 ? "" : "s"}`
    : "";

  return (
    <Box
      borderStyle={panelBorderStyle()}
      borderColor={C.border}
      paddingX={1}
      flexDirection="column"
    >
      <Box>
        {segments.map((segment, segmentIndex) => (
          <Text
            key={`${segment.role}-${segmentIndex}`}
            color={segment.color}
            dimColor={segment.dim}
            bold={segment.bold}
            wrap="truncate-end"
          >{segment.text}</Text>
        ))}
        {bgTaskLabel && <Text color={C.running}>{bgTaskLabel}</Text>}
      </Box>
    </Box>
  );
}

/**
 * Memoized: the status bar re-renders only when one of its segments changes.
 * During keystrokes and spinner ticks the parent re-renders with identical
 * props, and this boundary keeps that work off the frame path.
 */
export const StatusBar = React.memo(function StatusBar(props: StatusBarProps): React.ReactElement {
  const computedGoalStatus = useGoalStatusText(
    props.goalState ?? null,
    props.goalEnabled === true,
    props.busy === true,
    props.taskStartedAt,
  );
  return <StatusBarStatic {...props} goalStatus={computedGoalStatus ?? props.goalStatus} />;
});
