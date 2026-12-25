import type { LlmConfig } from "../../llm/index.ts";
import type { PermissionManager } from "../../permissions.ts";
import { runAgentLoop } from "../../loop.ts";
import { resolveToolProvider, type ToolProvider } from "../../tools/types.ts";
import type { RuntimeExecutionContext } from "../../runtime/policy-types.ts";
import type { TuiAction } from "../state.ts";
import { assistantContentAsString } from "../messages-utils.ts";
import { runDirectTool, type DirectToolRunResult } from "../direct-tool-runner.ts";
import { buildTuiSystemPrompt, type TuiSystemPromptContext } from "../system-prompt.ts";
import {
  SPECDEV_CODER_TOOLS,
  SPECDEV_REVIEWER_TOOLS,
  type SpecAgentTaskRequest,
} from "../requirement-commands.ts";

const READ_ONLY_BLOCKED_TOOLS = new Set([
  "bash",
  "write",
  "edit",
  "patch",
  "mkdir",
  "copy",
  "move",
  "delete",
  "document_edit",
  "apply_edits",
]);

export type SessionDirectToolDeps = {
  getAllTools: () => ToolProvider;
  getExtraTools?: () => ToolProvider;
  permissionSessionId: string;
  getPermissionManager: () => PermissionManager;
  getAbortSignal: () => AbortSignal;
  dispatch: (action: TuiAction) => void;
  getRuntimeContext: () => RuntimeExecutionContext;
};

/** Create the session's direct-tool adapter from live getters and stable callbacks. */
export function createSessionDirectToolRunner(
  deps: SessionDirectToolDeps,
): (toolName: string, args: Record<string, unknown>) => Promise<DirectToolRunResult> {
  return (toolName, args) => runDirectTool(toolName, args, {
    allTools: deps.getAllTools(),
    ...(deps.getExtraTools ? { extraTools: deps.getExtraTools() } : {}),
    permissionSessionId: deps.permissionSessionId,
    getPermissionManager: deps.getPermissionManager,
    abortSignal: deps.getAbortSignal(),
    dispatch: deps.dispatch,
    runtimeContext: deps.getRuntimeContext(),
  });
}

export type SpecAgentTaskDeps = {
  getParentSignal: () => AbortSignal;
  getPermissionManager: () => PermissionManager;
  permissionSessionId: string;
  dispatch: (action: TuiAction) => void;
  getTools: () => ToolProvider;
  getLlm: () => LlmConfig;
  getRoleLlm?: (agentType: string) => LlmConfig | undefined;
  getSystemPromptContext: () => TuiSystemPromptContext;
  getRuntimeContext: () => RuntimeExecutionContext;
};

/**
 * Resolve the active SpecDev role's allowlist without ever widening it.
 *
 * Callers may narrow the role's canonical tool set, but cannot add tools
 * outside it (for example, `bash` for a reviewer).
 */
export function resolveSpecAgentAllowedTools(
  request: Pick<SpecAgentTaskRequest, "agentType" | "tools">,
): ReadonlySet<string> {
  const canonical = request.agentType === "reviewer"
    ? SPECDEV_REVIEWER_TOOLS
    : SPECDEV_CODER_TOOLS;
  const requested = request.tools ? new Set(request.tools) : undefined;
  const allowed = requested
    ? canonical.filter((tool) => requested.has(tool))
    : canonical;
  return new Set(allowed);
}

/** Create a SpecDev coder/reviewer runner with isolated permission and cancel state. */
export function createSpecAgentTaskRunner(
  deps: SpecAgentTaskDeps,
): (request: SpecAgentTaskRequest) => Promise<string> {
  return async (request) => {
    const abortController = new AbortController();
    const parentSignal = deps.getParentSignal();
    const abortFromParent = () => abortController.abort(parentSignal.reason);
    if (parentSignal.aborted) abortFromParent();
    else parentSignal.addEventListener("abort", abortFromParent, { once: true });

    const permissionManager = deps.getPermissionManager();
    const previousMode = permissionManager.getMode();
    const agentType = request.agentType ?? "coder";
    const requestedMode = agentType === "reviewer" ? "plan" : request.permissionMode;
    if (previousMode !== requestedMode) {
      permissionManager.setMode(requestedMode);
      deps.dispatch({ type: "SET_PERMISSION_MODE", mode: requestedMode });
    }

    const permissionTurn = permissionManager.beginTurn(
      deps.permissionSessionId,
      (request) => deps.dispatch({ type: "LOOP_EVENT", event: { type: "permission_required", request } }),
      abortController.signal,
    );
    try {
      const allowedTools = resolveSpecAgentAllowedTools(request);
      const tools = resolveToolProvider(deps.getTools()).filter((tool) => {
        if (!allowedTools.has(tool.name)) return false;
        if (agentType === "reviewer" && READ_ONLY_BLOCKED_TOOLS.has(tool.name)) return false;
        return true;
      });
      const messages = await runAgentLoop(request.message, {
        llm: deps.getRoleLlm?.(agentType) ?? deps.getLlm(),
        tools,
        systemPrompt: buildTuiSystemPrompt(requestedMode, deps.getSystemPromptContext()),
        permissionMode: requestedMode,
        permissionTurn,
        signal: abortController.signal,
        runtimeContext: deps.getRuntimeContext(),
        onEvent: (event) => deps.dispatch({ type: "LOOP_EVENT", event }),
      });
      const last = [...messages].reverse().find((message) => message.role === "assistant");
      return last?.role === "assistant" ? assistantContentAsString(last) : "";
    } finally {
      permissionTurn.close();
      parentSignal.removeEventListener("abort", abortFromParent);
      if (permissionManager.getMode() !== previousMode) {
        permissionManager.setMode(previousMode);
        deps.dispatch({ type: "SET_PERMISSION_MODE", mode: previousMode });
      }
    }
  };
}
