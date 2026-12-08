import { useCallback, useEffect, useRef } from "react";
import { BgTaskManager, stableBgTaskInstanceId } from "../../bg-tasks/manager.js";

/**
 * Lazily own a `BgTaskManager` for the current workspace.
 *
 * Split out of AgentSessionApp, which is over the repo's file-size budget and
 * only needs the resulting accessor. Creation is deferred to first use so TUI
 * startup is not blocked when the tmux backend is unavailable, and the manager
 * is disposed when the workspace changes so a session switch cannot keep a
 * stale instance alive.
 */
export type UseBgManagerOptions = {
  cwd: string;
  /** Injected manager factory; tests and the server pass one. */
  bgManagerForCwd?: (cwd: string) => BgTaskManager | undefined;
};

export type BgManagerHandle = {
  /** Resolve the manager, creating it on first use. */
  get: () => BgTaskManager | null;
  /**
   * Release the owned manager. The cwd-change effect calls this itself; the
   * component also needs it on unmount, since the manager holds fs watchers and
   * child-process pipes that would otherwise keep the process alive.
   */
  dispose: () => void;
};

export function useBgManager({ cwd, bgManagerForCwd }: UseBgManagerOptions): BgManagerHandle {
  const managerRef = useRef<BgTaskManager | null | "unavailable">(null);
  const ownedRef = useRef(false);

  const dispose = useCallback(() => {
    const manager = managerRef.current;
    if (manager && manager !== "unavailable" && ownedRef.current) manager.dispose();
    managerRef.current = null;
    ownedRef.current = false;
  }, []);

  useEffect(() => {
    dispose();
  }, [cwd, bgManagerForCwd, dispose]);

  const get = useCallback((): BgTaskManager | null => {
    if (managerRef.current === "unavailable") return null;
    if (managerRef.current) return managerRef.current;
    if (bgManagerForCwd) {
      const manager = bgManagerForCwd(cwd);
      managerRef.current = manager ?? "unavailable";
      return manager ?? null;
    }
    const enabled = process.env.MINI_AGENT_BG_TASKS !== "0" && process.env.MINI_AGENT_BG_TASKS !== "false";
    if (!enabled) {
      managerRef.current = "unavailable";
      return null;
    }
    try {
      managerRef.current = new BgTaskManager(cwd, stableBgTaskInstanceId(cwd));
      ownedRef.current = true;
      return managerRef.current;
    } catch {
      managerRef.current = "unavailable";
      return null;
    }
  }, [cwd, bgManagerForCwd]);

  return { get, dispose };
}
