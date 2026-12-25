import type { BgTaskManager } from "../bg-tasks/manager.js";
import type { Tool } from "../tools/types.ts";
import type { SubagentToolsFactory, SubagentToolsFactoryDeps } from "./subagent-tools-factory.ts";
import type { TodosRunExecutors } from "./tui-core/command-runners.ts";
import { findSpawnAgentTool } from "../subagent/tool-helpers.ts";

/**
 * Build the `/tasks run --parallel` executor set.
 *
 * Extracted from `AgentSessionApp` because the wiring needs two casts that read
 * as noise inline: the factory is passed as its dependency type while still
 * exposing `getTools`, and the subagent tool is filtered out of the live model's
 * tool list. Neither needs React, so keeping them here lets the component stay
 * a pure wiring layer.
 */
export type TodosRunExecutorsInput = {
  getBgManager: () => BgTaskManager | null;
  getSessionId: () => string;
  subagentFactory: SubagentToolsFactory;
  /** Resolve the live model's tools; the `spawn_agent` tool is picked from these. */
  getTools: () => Tool[];
};

export function buildTodosRunExecutors(
  input: TodosRunExecutorsInput,
  build: (options: {
    getBgManager: () => BgTaskManager | null;
    getSessionId: () => string;
    subagentFactory: SubagentToolsFactoryDeps & {
      getTools: (deps: SubagentToolsFactoryDeps) => Tool[];
    };
    getSubagentTools: () => Tool[];
  }) => TodosRunExecutors,
): TodosRunExecutors {
  return build({
    getBgManager: input.getBgManager,
    getSessionId: input.getSessionId,
    subagentFactory: input.subagentFactory as unknown as SubagentToolsFactoryDeps & {
      getTools: (deps: SubagentToolsFactoryDeps) => Tool[];
    },
    getSubagentTools: () => {
      const tool = findSpawnAgentTool(input.getTools());
      return tool ? [tool] : [];
    },
  });
}
