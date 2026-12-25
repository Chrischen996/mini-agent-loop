import type { Tool } from "../tools/types.ts";
import { findSpawnAgentTool } from "../subagent/tool-helpers.ts";

/**
 * Start a read-only research sub-agent for `/bg <task>` and return its task id.
 *
 * Extracted from `AgentSessionApp` so the component only wires dependencies and
 * reports the outcome. The component is over the repo's file-size budget, and
 * this block has no React state of its own: it is a pure call into the
 * `spawn_agent` tool plus result shaping.
 *
 * The TUI's subagent tool has a task registry but no detached-worker fork, so
 * `runInBackground` runs the loop in this process (no worktree, no bypass). The
 * existing completion auto-wake delivers the result back into the session, which
 * is why only the task text and the session id are needed here.
 */
export type LaunchBackgroundTaskDeps = {
  /** Resolve the current tool set; may change with the active model. */
  getTools: () => Tool[];
  /** Session the completion wake should be keyed to. */
  sessionId: () => string;
  cwd: string;
};

export type LaunchBackgroundTaskResult = {
  taskId?: string;
  error?: string;
};

const TASK_ID_PATTERN = /(sub_[a-f0-9-]{36})/i;
const BACKGROUND_RESEARCH_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "batch_search",
  "quick_outline",
  "codebase_open",
  "codebase_search",
  "codebase_read",
  "codebase_explain",
];

export async function launchBackgroundResearchTask(
  task: string,
  deps: LaunchBackgroundTaskDeps,
): Promise<LaunchBackgroundTaskResult> {
  try {
    const subagentTool = findSpawnAgentTool(deps.getTools());
    if (!subagentTool) {
      return { error: "The subagent tool is not available in this session." };
    }
    const result = await subagentTool.execute(
      {
        task_name: "background_research",
        message: task,
        fork_turns: "none",
        agent_type: "researcher",
        tools: BACKGROUND_RESEARCH_TOOLS,
        runInBackground: true,
      } as Record<string, unknown>,
      undefined,
      { sessionId: deps.sessionId(), cwd: deps.cwd },
    );
    if (result.isError) {
      return {
        error: typeof result.content === "string" ? result.content : "Could not start the background task.",
      };
    }
    const taskId = typeof result.content === "string" ? result.content.match(TASK_ID_PATTERN)?.[1] : undefined;
    return { taskId };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
