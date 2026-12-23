import type { PermissionTurnContext } from "../permissions.ts";
import type { RuntimeExecutionContext } from "../runtime/policy-types.ts";
import {
  executeToolWithBroker,
  type ToolExecutionAuditEvent,
  type ToolExecutionBroker,
} from "../runtime/tool-execution-broker.ts";
import { createGitTools } from "../tools/git.ts";
import type { Tool } from "../tools/types.ts";

/** Tools that change the workspace and therefore trigger an automatic checkpoint. */
export const WRITE_LIKE_TOOL_NAMES: readonly string[] = [
  "write",
  "edit",
  "apply_edits",
  "delete",
  "mkdir",
  "copy",
  "move",
  "patch",
  "document_edit",
];

export type AutoCheckpointOptions = {
  enabled: boolean;
  workspace: string;
  broker: ToolExecutionBroker;
  runtimeContext: RuntimeExecutionContext;
  signal?: AbortSignal;
  permissionTurn?: PermissionTurnContext;
  authorizeTool?: (tool: Tool, args: Record<string, unknown>, signal?: AbortSignal) => Promise<void>;
  onAudit?: (event: ToolExecutionAuditEvent) => void;
};

/**
 * Build a hook that checkpoints the workspace once, before the first
 * write-like tool of a run.
 *
 * The checkpoint goes through the same broker as a model-issued `git_checkpoint`
 * call, so the permission turn and the sandbox policy apply to
 * it too. Running `GitWorkflow` directly would create a second, unchecked path
 * into the workspace.
 */
export function createAutoCheckpointer(options: AutoCheckpointOptions): (tool: Tool) => Promise<void> {
  const checkpointTool = createGitTools(options.workspace).find((tool) => tool.name === "git_checkpoint");
  let checkpointPromise: Promise<unknown> | undefined;
  return async (tool) => {
    if (!options.enabled || !WRITE_LIKE_TOOL_NAMES.includes(tool.name)) return;
    if (!checkpointTool) return;
    // Concurrent writes share the snapshot already in flight instead of skipping it.
    checkpointPromise ??= executeToolWithBroker({
      broker: options.broker,
      tool: checkpointTool,
      args: { label: `before-turn-${Date.now()}` },
      runtimeContext: { ...options.runtimeContext, cwd: options.runtimeContext.cwd ?? options.workspace },
      signal: options.signal,
      permissionTurn: options.permissionTurn,
      authorizeTool: options.authorizeTool,
      onAudit: options.onAudit,
    });
    const attempt = checkpointPromise;
    try {
      await attempt;
    } catch (error) {
      // Forget the failed attempt so the next write in this run retries the snapshot.
      if (checkpointPromise === attempt) checkpointPromise = undefined;
      throw error;
    }
  };
}
