// Dashboard snapshot fan-out for one session.
//
// The dashboard only renders the fields below, so compare them and skip the
// update when nothing visible changed. Before this was extracted,
// smooth-scroll's ~16ms SCROLL_TO cadence funnelled every tick through `state`
// here and setState the root container, re-rendering every mounted session.
//
// The callback is read through a ref so a changed `onSnapshot` identity does
// not force a re-emit, and the effect only depends on the fields it projects.

import { useEffect, useRef } from "react";
import type { DashboardAgentSnapshot } from "../session/props.ts";
import type { TuiState } from "../state.ts";

export type UseDashboardSnapshotOptions = {
  agentId: string;
  cwd: string;
  state: TuiState;
  onSnapshot: (snapshot: DashboardAgentSnapshot) => void;
};

export function useDashboardSnapshot({
  agentId,
  cwd,
  state,
  onSnapshot,
}: UseDashboardSnapshotOptions): void {
  const lastSnapshotRef = useRef<DashboardAgentSnapshot | undefined>(undefined);
  const onSnapshotRef = useRef(onSnapshot);
  onSnapshotRef.current = onSnapshot;

  useEffect(() => {
    const status = state.pendingPermission || state.pendingModeRequest || state.pendingQuestion ? "Needs input"
      : state.busy ? "Working"
        : state.taskStatus === "failed" ? "Failed"
          : state.taskStatus === "cancelled" ? "Cancelled"
            : state.taskStatus === "paused" ? "Paused"
              : state.taskStatus === "completed" ? (state.goal ? "Completed" : "Idle")
                : "Idle";
    const activity = state.activeToolId
      ? state.toolById[state.activeToolId]?.name ?? state.status
      : state.status;
    const next: DashboardAgentSnapshot = {
      id: agentId,
      task: state.taskTitle || state.goal || "No request submitted",
      status,
      activity,
      active: state.busy || Boolean(state.pendingPermission) || Boolean(state.pendingModeRequest) || Boolean(state.pendingQuestion),
      failed: state.taskStatus === "failed",
      startedAt: state.taskStartedAt,
      workspace: cwd,
    };
    const previous = lastSnapshotRef.current;
    const changed = !previous
      || previous.status !== next.status
      || previous.activity !== next.activity
      || previous.task !== next.task
      || previous.active !== next.active
      || previous.failed !== next.failed
      || previous.startedAt !== next.startedAt
      || previous.workspace !== next.workspace;
    if (!changed) return;
    lastSnapshotRef.current = next;
    onSnapshotRef.current(next);
  }, [agentId, cwd, state]);
}
