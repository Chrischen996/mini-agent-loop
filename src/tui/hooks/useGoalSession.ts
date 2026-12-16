// Goal session wiring for the TUI session view.
//
// One goal session per conversation: it owns the goal store/manager pair, the
// detached background launcher the model may call through `create_goal`, the
// optional diagnostics tap. The component keeps the persisted snapshot plus
// the getter the submit and turn paths call; the 1 Hz status text is computed
// by the leaf StatusBar, so a running goal does not re-render the session.

import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch } from "react";
import {
  attachGoalDiagnostics,
  backgroundGoalNotice,
  createGoalLog,
  createGoalSession,
  launchBackgroundGoal,
  resolveGoalConfig,
  type GoalFeatureConfig,
  type GoalSessionContext,
  type GoalSnapshot,
} from "../../goal/index.ts";
import { loadGlobalGoalWorkerLimitFromEnv } from "../../runtime/limits.ts";
import type { SubagentTaskRegistry } from "../../subagent/task-registry.ts";
import type { TuiAction } from "../state.ts";

export type UseGoalSessionOptions = {
  /** Live conversation id; a changed id invalidates the cached session. */
  conversationId: () => string;
  /** Workspace root; also the checkout the detached worker branches from. */
  projectCwd: string;
  registry: SubagentTaskRegistry;
  dispatch: Dispatch<TuiAction>;
};

export type UseGoalSessionResult = {
  goalConfig: GoalFeatureConfig;
  goalState: GoalSnapshot | null;
  /** Cached per-conversation goal session, or null when goals are disabled. */
  getGoalSession: () => GoalSessionContext | null;
};

export function useGoalSession(options: UseGoalSessionOptions): UseGoalSessionResult {
  const { conversationId, projectCwd, registry, dispatch } = options;

  const goalConfig = useMemo(() => resolveGoalConfig(), []);
  const goalSessionRef = useRef<GoalSessionContext | null>(null);
  const [goalState, setGoalState] = useState<GoalSnapshot | null>(null);

  const getGoalSession = useCallback((): GoalSessionContext | null => {
    if (!goalConfig.enabled) return null;
    if (goalSessionRef.current && goalSessionRef.current.sessionId === conversationId()) {
      return goalSessionRef.current;
    }
    const session = createGoalSession({
      ...goalConfig,
      sessionId: conversationId(),
      onEvent: (event) => setGoalState(event.goal),
      steering: {
        onGoalSnapshot: (snapshot) => setGoalState(snapshot),
      },
      // Model-initiated background goals: create_goal(background=true) forks
      // the same detached worktree worker as `/goal ... --bg`.
      launchBackground: async ({ objective }) => {
        const launch = await launchBackgroundGoal({
          cwd: projectCwd,
          ownerSessionId: conversationId(),
          objective,
          registry,
          store: session.store,
          concurrencyLimit: loadGlobalGoalWorkerLimitFromEnv(),
        });
        dispatch({ type: "ADD_NOTICE", title: "Goal", text: backgroundGoalNotice(launch) });
        return launch;
      },
    });
    // Opt-in diagnostics (MINI_AGENT_GOAL_LOG=1). Taps the existing callbacks
    // and wraps the runtime's steering/continuation methods in place, so the
    // session, store, and TUI state updates above are all preserved.
    attachGoalDiagnostics(session, {
      log: createGoalLog(conversationId()),
      onEvent: (event) => setGoalState(event.goal),
      onGoalSnapshot: (snapshot) => setGoalState(snapshot),
    });
    goalSessionRef.current = session;
    void session.manager.initialize().catch(() => {
      // Initialization races workspace teardown in short-lived sessions; the
      // next goal operation recreates the store on demand.
    });
    return session;
  }, [goalConfig, conversationId, projectCwd, registry, dispatch]);

  // Seed the status line from the persisted goal on session (re)mount.
  useEffect(() => {
    if (!goalConfig.enabled) return;
    void getGoalSession()?.manager.get().then((current) => {
      setGoalState(current ? current.snapshot : null);
    }).catch(() => {
      // The workspace may disappear (session switch, test teardown) while the
      // goal store lock is still being acquired; a missing goal is not fatal.
    });
  }, [getGoalSession, goalConfig.enabled]);

  return { goalConfig, goalState, getGoalSession };
}
