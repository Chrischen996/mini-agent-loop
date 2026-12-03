import { useCallback, useEffect, useState } from "react";
import type { BgTaskManager } from "../../../bg-tasks/manager.js";

/** How often the badge re-reads while any task is running. */
const BADGE_POLL_MS = 1000;

export type BgTaskBadge = {
  /** Running + starting task count shown in the status bar. */
  count: number;
  /** Re-read the count immediately (e.g. after a tool event). */
  refresh: () => Promise<void>;
};

/**
 * Running background-task count for the status-bar badge.
 *
 * The badge polls only while it is non-zero: an idle session costs nothing,
 * and the first non-zero count arrives from a tool event calling `refresh()`.
 * Read errors are swallowed because the count is decorative.
 */
export function useBgTaskBadge(getManager: () => BgTaskManager | null): BgTaskBadge {
  const [count, setCount] = useState(0);

  const refresh = useCallback(async () => {
    const manager = getManager();
    if (!manager) return;
    try {
      await manager.initialize();
      const tasks = await manager.list();
      setCount(tasks.filter((task) => task.status === "running" || task.status === "starting").length);
    } catch {
      // Count is decorative; never fail the command on a read error.
    }
  }, [getManager]);

  // Event-driven immediacy: the manager emits "changed"/"settled" on every
  // lifecycle transition, so the badge updates within one event. The poll
  // below remains the correctness fallback (its contract: refresh at ~1s
  // while the count is non-zero, stop at zero); with pid-based liveness in
  // the manager, list() no longer spawns subprocesses, so the poll is cheap.
  // Subscription is optional: plain-object managers (tests, embedders) may
  // not be EventEmitters.
  useEffect(() => {
    const manager = getManager();
    if (!manager) return;
    if (typeof manager.on !== "function" || typeof manager.off !== "function") return;
    const onChange = (): void => void refresh();
    manager.on("changed", onChange);
    manager.on("settled", onChange);
    return () => {
      manager.off("changed", onChange);
      manager.off("settled", onChange);
    };
  }, [getManager, refresh]);

  useEffect(() => {
    if (!getManager() || count === 0) return;
    const timer = setInterval(() => void refresh(), BADGE_POLL_MS);
    return () => clearInterval(timer);
  }, [count, getManager, refresh]);

  return { count, refresh };
}
