import { randomUUID } from "node:crypto";
import type { TuiAction } from "./state.ts";
import type { PermissionManager } from "../permissions.ts";
import type { ToolCall } from "../types.ts";
import type { Tool, ToolProvider, ToolResult } from "../tools/types.ts";
import { findToolForCall, resolveToolProvider } from "../tools/types.ts";
import { SPAWN_AGENT_TOOL_NAME, findSpawnAgentTool } from "../subagent/tool-helpers.ts";
import { ToolExecutionBroker } from "../runtime/tool-execution-broker.ts";
import { nextTodoRevision } from "../todo.ts";
import type { RuntimeExecutionContext } from "../runtime/policy-types.ts";

export type DirectToolRunnerDeps = {
  allTools: ToolProvider;
  permissionSessionId: string;
  getPermissionManager: () => PermissionManager;
  abortSignal: AbortSignal;
  dispatch: (action: TuiAction) => void;
  toolExecutionBroker?: ToolExecutionBroker;
  runtimeContext?: RuntimeExecutionContext;
  /**
   * Extra tool set consulted when `allTools` has no tool of the requested
   * name. The SpecDev path uses this to resolve `spawn_agent` (or its legacy
   * `subagent` alias) against the depth-capped factory tool set that the
   * ordinary agent loop never sees.
   * Resolution order is strict: `allTools` first, then this set. When the
   * name is in neither, the explicit `Unknown tool` result is returned —
   * never a silent fallback.
   */
  extraTools?: ToolProvider;
};

export type DirectToolRunResult = {
  call: ToolCall;
  result: ToolResult;
};

/**
 * Execute a tool directly without going through the agent loop.
 */
export async function runDirectTool(
  toolName: string,
  args: Record<string, unknown>,
  deps: DirectToolRunnerDeps,
): Promise<DirectToolRunResult> {
  const { allTools, permissionSessionId, getPermissionManager, abortSignal, dispatch } = deps;

  const findTool = (tools: Tool[]): Tool | undefined =>
    findToolForCall(tools, toolName)
    ?? (toolName === SPAWN_AGENT_TOOL_NAME ? findSpawnAgentTool(tools) : undefined);
  const tool = findTool(resolveToolProvider(allTools))
    ?? (deps.extraTools ? findTool(resolveToolProvider(deps.extraTools)) : undefined);
  const fakeCall: ToolCall = { id: `direct-${randomUUID()}`, name: toolName, arguments: args };

  if (!tool) {
    const result: ToolResult = { content: `Unknown tool: ${toolName}`, isError: true };
    dispatch({
      type: "LOOP_EVENT",
      event: { type: "tool_end", call: fakeCall, result },
    });
    return { call: fakeCall, result };
  }

  dispatch({ type: "LOOP_EVENT", event: { type: "tool_start", call: fakeCall } });

  const permissionManager = getPermissionManager();
  const permissionTurn = permissionManager.beginTurn(
    permissionSessionId,
    (request) => dispatch({ type: "LOOP_EVENT", event: { type: "permission_required", request } }),
    abortSignal,
  );

  try {
    const result = await (deps.toolExecutionBroker ?? new ToolExecutionBroker()).execute(tool, args, {
      signal: abortSignal,
      permissionTurn,
      ...deps.runtimeContext,
    });
    if (result.todoUpdate) {
      dispatch({
        type: "LOOP_EVENT",
        event: { type: "todo_updated", todos: result.todoUpdate, revision: nextTodoRevision() },
      });
    }
    dispatch({ type: "LOOP_EVENT", event: { type: "tool_end", call: fakeCall, result } });
    return { call: fakeCall, result };
  } catch (err) {
    const result: ToolResult = {
      content: err instanceof Error ? err.message : String(err),
      isError: true,
    };
    dispatch({
      type: "LOOP_EVENT",
      event: {
        type: "tool_end",
        call: fakeCall,
        result,
      },
    });
    return { call: fakeCall, result };
  } finally {
    permissionTurn.close();
  }
}
