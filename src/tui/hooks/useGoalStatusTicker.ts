import { useEffect, useMemo, useRef, useState } from "react";
import { goalStatusSegmentElapsed, type GoalSnapshot } from "../../goal/index.ts";
import { peekTuiClock, subscribeTuiClock } from "../tui-clock.ts";

/** Cadence of the goal status segment: its rendered text changes at most once
 *  per second under a minute and once per minute afterwards. */
const GOAL_TICK_MS = 1_000;

/**
 * The only thing the status line displays for a goal. While a goal is active,
 * the elapsed segment changes once per second under a minute and once per
 * minute afterwards, so a 1 Hz timer must not re-render the whole session when
 * this value is unchanged.
 */
export function goalStatusTickKey(
  goalState: GoalSnapshot | null,
  nowMs: number,
  taskStartedAt?: number,
): string | undefined {
  if (goalState?.status !== "active") return undefined;
  return goalStatusSegmentElapsed(goalState, nowMs, taskStartedAt);
}

/**
 * Wall-clock ticker for the goal status segment, 1 Hz, only while a goal is
 * active AND a turn is running. State changes only when the rendered segment
 * changes, so a long-running goal (for example "Goal 12m") does not trigger a
 * session-wide re-render every second.
 */
export function useGoalStatusTicker(
  goalState: GoalSnapshot | null,
  busy: boolean,
  taskStartedAt?: number,
): number {
  const [nowMs, setNowMs] = useState(() => peekTuiClock(GOAL_TICK_MS));
  const ticking = goalState?.status === "active" && busy;
  const goalStateRef = useRef(goalState);
  const taskStartedAtRef = useRef(taskStartedAt);
  goalStateRef.current = goalState;
  taskStartedAtRef.current = taskStartedAt;
  useEffect(() => {
    if (!ticking) return;
    const initialNow = Date.now();
    let lastKey = goalStatusTickKey(goalStateRef.current, initialNow, taskStartedAtRef.current);
    setNowMs(initialNow);
    return subscribeTuiClock(GOAL_TICK_MS, () => {
      const now = Date.now();
      const key = goalStatusTickKey(goalStateRef.current, now, taskStartedAtRef.current);
      if (key !== lastKey) {
        lastKey = key;
        setNowMs(now);
      }
    });
  }, [ticking]);
  return nowMs;
}

/**
 * Rendered goal segment for a leaf component. Keeping this here means the
 * 1 Hz tick re-renders the status bar, not the whole session tree.
 */
export function useGoalStatusText(
  goalState: GoalSnapshot | null,
  enabled: boolean,
  busy: boolean,
  taskStartedAt?: number,
): string | undefined {
  const nowMs = useGoalStatusTicker(goalState, enabled && busy, taskStartedAt);
  return useMemo(
    () => goalState && enabled
      ? goalStatusSegmentElapsed(goalState, busy ? nowMs : Date.now(), taskStartedAt)
      : undefined,
    [goalState, enabled, busy, nowMs, taskStartedAt],
  );
}
