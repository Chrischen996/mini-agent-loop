import React, { useEffect, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import { TUI_COLORS as C } from "../theme.ts";
import { CardFrame } from "./CardFrame.tsx";
import type { PendingPermissionState } from "../state.ts";
import { permissionRiskLabel, toolArgumentSummary } from "../claude-style.ts";
import { toolVisualName } from "../tool-lines.ts";
import { permissionArgumentLines, permissionDetailWindow, PERMISSION_DETAIL_VIEWPORT_ROWS } from "../permission-details.ts";

type PermissionPanelProps = {
  request: PendingPermissionState;
  width?: number;
};

function riskColor(risk: PendingPermissionState["risk"]): string {
  if (risk === "high") return C.error;
  if (risk === "medium") return C.running;
  return C.success;
}

/**
 * Visual confirmation card shown while a tool permission request is pending.
 *
 * The argument detail view is an in-card, two-row viewport. V toggles it and
 * arrow/Page keys scroll; the global permission handler still owns A/D/Enter/Esc.
 * The fixed six-row footprint keeps the feed budget deterministic.
 */
export const PermissionPanel = React.memo(function PermissionPanel({ request, width }: PermissionPanelProps): React.ReactElement {
  const accent = riskColor(request.risk);
  const argument = toolArgumentSummary(request.tool, request.arguments ?? {});
  const detailLines = permissionArgumentLines(request.arguments ?? {}, width);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detailOffset, setDetailOffset] = useState(0);
  const detailsOpenRef = useRef(detailsOpen);
  detailsOpenRef.current = detailsOpen;
  const detailLinesRef = useRef(detailLines);
  detailLinesRef.current = detailLines;

  useEffect(() => {
    detailsOpenRef.current = false;
    setDetailsOpen(false);
    setDetailOffset(0);
  }, [request.requestId]);

  useInput((ch, key) => {
    if (ch === "v" || ch === "V") {
      const next = !detailsOpenRef.current;
      detailsOpenRef.current = next;
      setDetailsOpen(next);
      setDetailOffset(0);
      return;
    }
    if (!detailsOpenRef.current) return;
    const navigationKey = key as typeof key & { home?: boolean; end?: boolean };
    const delta = key.pageUp ? -PERMISSION_DETAIL_VIEWPORT_ROWS
      : key.pageDown ? PERMISSION_DETAIL_VIEWPORT_ROWS
        : key.upArrow ? -1
          : key.downArrow ? 1
            : 0;
    if (delta !== 0) {
      setDetailOffset((current) => Math.max(
        0,
        Math.min(detailLinesRef.current.length - PERMISSION_DETAIL_VIEWPORT_ROWS, current + delta),
      ));
    } else if (navigationKey.home) {
      setDetailOffset(0);
    } else if (navigationKey.end) {
      setDetailOffset(Math.max(0, detailLinesRef.current.length - PERMISSION_DETAIL_VIEWPORT_ROWS));
    }
  });

  const details = permissionDetailWindow(detailLines, detailOffset);
  return (
    <CardFrame borderColor={accent} width={width}>
      {detailsOpen ? (
        <>
          <Box gap={1} minWidth={0}>
            <Text color={accent} bold wrap="truncate-end">⚠ {toolVisualName(request.tool)} · {permissionRiskLabel(request.risk)} · A allow</Text>
          </Box>
          {details.lines.map((line, index) => (
            <Text key={`${request.requestId}-detail-${details.start + index}`} color={C.info} wrap="truncate-end">{line}</Text>
          ))}
          <Box gap={1} minWidth={0}>
            <Text color={C.muted} dimColor wrap="truncate-end">Lines {details.start + 1}-{Math.min(details.end, detailLines.length)}/{detailLines.length} · ↑↓ scroll · V summary · D deny</Text>
          </Box>
        </>
      ) : (
        <>
          <Box gap={1} minWidth={0}>
            <Text color={accent} bold wrap="truncate-end">⚠ Tool call approval required</Text>
            <Text color={C.assistant} bold wrap="truncate-end">{toolVisualName(request.tool)}</Text>
            {argument && <Text color={C.info} wrap="truncate-end">({argument})</Text>}
          </Box>
          <Box gap={1}>
            <Text color={C.muted} dimColor wrap="truncate-end">Risk: {permissionRiskLabel(request.risk)}</Text>
          </Box>
          <Box gap={1}>
            <Text color={C.assistant} wrap="truncate-end">Do you want to proceed?</Text>
          </Box>
          <Box gap={1}>
            <Text color={C.muted}>V details</Text>
            <Text color={C.muted}>·</Text>
            <Text color={C.running} bold>A Allow</Text>
            <Text color={C.muted}>·</Text>
            <Text color={C.assistant}>D/Enter Deny</Text>
            <Text color={C.muted}>·</Text>
            <Text color={C.muted}>Esc cancel</Text>
          </Box>
        </>
      )}
    </CardFrame>
  );
});
