import { useCallback, useRef } from "react";
import type { BgTaskManager } from "../../bg-tasks/manager.js";
import type { Tool } from "../../tools/types.ts";
import type { TodosRunExecutors } from "../tui-core/command-runners.ts";
import { todosRunExecutors } from "../tui-core/command-runners.ts";
import { buildTodosRunExecutors } from "../todos-run-executors.ts";
import type { SubagentToolsFactory } from "../subagent-tools-factory.ts";

/**
 * Lazily build the `/tasks run --parallel` executor set.
 *
 * Split out of AgentSessionApp, which is over the repo's file-size budget and
 * only needs the accessor. The executors are constructed once and reused: they
 * close over the manager and factory, which are stable for a session.
 */
export type UseTodosRunExecutorsOptions = {
  getBgManager: () => BgTaskManager | null;
  getSessionId: () => string;
  subagentFactory: SubagentToolsFactory;
  /** Resolve the live model's tools; the `spawn_agent` tool is picked from these. */
  getTools: () => Tool[];
};

export function useTodosRunExecutors(options: UseTodosRunExecutorsOptions): () => TodosRunExecutors {
  const ref = useRef<TodosRunExecutors | null>(null);
  const { getBgManager, getSessionId, subagentFactory, getTools } = options;

  return useCallback((): TodosRunExecutors => {
    if (ref.current) return ref.current;
    ref.current = buildTodosRunExecutors(
      { getBgManager, getSessionId, subagentFactory, getTools },
      todosRunExecutors,
    );
    return ref.current;
  }, [getBgManager, getSessionId, subagentFactory, getTools]);
}
