import type { Tool, ToolExecutionOptions, ToolResult } from "../tools/types.ts";
import { createSubagentBatchToolImpl } from "./batch-tool.ts";
import { createSubagentTaskTools } from "./task-tools.ts";
import type { SubagentTaskRegistry } from "./task-registry.ts";
import type { SubagentArgs, SubagentToolOptions } from "./types.ts";
import { SPAWN_AGENT_TOOL_NAME, SUBAGENT_TOOL_NAME } from "./tool-helpers.ts";

type SubagentToolFactory = (options: SubagentToolOptions) => Tool<SubagentArgs>;

const CHILD_TASK_TOOL_NAMES = new Set([
  "subagent_tasks",
  "subagent_output",
  "subagent_wait",
  "subagent_send",
  "subagent_kill",
]);

const OUTSIDE_SUBTREE_ERROR: ToolResult = {
  content: "Task not found in this sub-agent's subtree.",
  isError: true,
};

export function isDescendantAgentPath(agentPath: unknown, rootAgentPath: string): agentPath is string {
  return typeof agentPath === "string" && agentPath.startsWith(`${rootAgentPath}/`);
}

async function allTasksInSubtree(
  registry: SubagentTaskRegistry,
  taskIds: string[],
  rootAgentPath: string,
  execution?: ToolExecutionOptions,
): Promise<boolean> {
  if (taskIds.length === 0) return false;
  const records = await Promise.all(taskIds.map((id) => registry.get(id, execution?.sessionId)));
  return records.every((record) => isDescendantAgentPath(record?.agentPath, rootAgentPath));
}

function scopeTaskToolToSubtree(
  tool: Tool,
  registry: SubagentTaskRegistry,
  rootAgentPath: string,
): Tool {
  return {
    ...tool,
    description: `${tool.description} Scoped to sub-agents spawned by this sub-agent.`,
    execute: async (args, signal, execution): Promise<ToolResult> => {
      if (tool.name === "subagent_tasks") {
        const result = await tool.execute(args, signal, execution);
        if (result.isError || typeof result.content !== "string") return result;
        try {
          const parsed: unknown = JSON.parse(result.content);
          if (Array.isArray(parsed)) {
            const visible = parsed.filter(
              (item) => item && typeof item === "object"
                && isDescendantAgentPath((item as { agentPath?: unknown }).agentPath, rootAgentPath),
            );
            return { ...result, content: JSON.stringify(visible, null, 2) };
          }
        } catch {
          return result;
        }
        return result;
      }
      if (tool.name === "subagent_send") {
        const allowed = await allTasksInSubtree(registry, [String(args.taskId ?? "")], rootAgentPath, execution);
        if (!allowed) return OUTSIDE_SUBTREE_ERROR;
      } else if (Array.isArray(args.taskIds)) {
        const ids = args.taskIds.map(String);
        const allowed = await allTasksInSubtree(registry, ids, rootAgentPath, execution);
        if (!allowed) return OUTSIDE_SUBTREE_ERROR;
      }
      return tool.execute(args, signal, execution);
    },
  };
}

function isToolPermitted(toolName: string, allowedTools: string[] | undefined): boolean {
  return allowedTools === undefined || allowedTools.includes(toolName);
}

function isSpawnAgentPermitted(allowedTools: string[] | undefined): boolean {
  return isToolPermitted(SPAWN_AGENT_TOOL_NAME, allowedTools)
    || isToolPermitted(SUBAGENT_TOOL_NAME, allowedTools);
}

/**
 * Build the delegation tools available inside one sub-agent.
 *
 * - Nested `spawn_agent` and `subagent_batch` are both exposed when depth permits
 *   and the explicit `tools` allowlist (if any) permits them.
 * - Task management tools are restricted to the child's own descendant
 *   subtree, respect the `tools` allowlist, and never include `subagent_merge`
 *   (merging worktrees belongs to the top-level orchestrator).
 */
export function buildChildDelegationTools(input: {
  nestedOptions: SubagentToolOptions;
  childTools: Tool[];
  taskRegistry?: SubagentTaskRegistry;
  childAgentPath: string;
  canSpawnChildren: boolean;
  allowedTools?: string[];
  createSubagentTool: SubagentToolFactory;
}): Tool[] {
  const {
    nestedOptions,
    childTools,
    taskRegistry,
    childAgentPath,
    canSpawnChildren,
    allowedTools,
    createSubagentTool,
  } = input;
  if (!canSpawnChildren) return [];

  const extras: Tool[] = [];
  const existingNames = new Set(childTools.map((tool) => tool.name));
  const addTool = (tool: Tool): void => {
    if (!existingNames.has(tool.name)) {
      existingNames.add(tool.name);
      extras.push(tool);
    }
  };

  if (isSpawnAgentPermitted(allowedTools)) {
    addTool(createSubagentTool(nestedOptions) as Tool);
  }
  if (isToolPermitted("subagent_batch", allowedTools)) {
    const {
      launchAsyncBatch: _launchAsyncBatch,
      batchWorkerJobId: _batchWorkerJobId,
      ...nestedBatchOptions
    } = nestedOptions;
    addTool(createSubagentBatchToolImpl(nestedBatchOptions, createSubagentTool));
  }
  if (taskRegistry) {
    for (const taskTool of createSubagentTaskTools(taskRegistry)) {
      if (!CHILD_TASK_TOOL_NAMES.has(taskTool.name)) continue;
      if (!isToolPermitted(taskTool.name, allowedTools)) continue;
      addTool(scopeTaskToolToSubtree(taskTool, taskRegistry, childAgentPath));
    }
  }

  return extras;
}
