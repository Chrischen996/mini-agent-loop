import type { LlmConfig } from "../../llm/index.ts";
import type { PermissionManager, PermissionMode } from "../../permissions.ts";
import { defaultProfiles } from "../../subagent/profiles.ts";
import { runAgentLoop } from "../../loop.ts";
import { resolveToolProvider, type ToolProvider } from "../../tools/types.ts";
import type { RuntimeExecutionContext } from "../../runtime/policy-types.ts";
import type { TuiAction } from "../state.ts";
import { assistantContentAsString } from "../messages-utils.ts";
import { runDirectTool, type DirectToolRunResult } from "../direct-tool-runner.ts";
import { buildTuiSystemPrompt, type TuiSystemPromptContext } from "../system-prompt.ts";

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
  getSystemPromptContext: () => TuiSystemPromptContext;
  getRuntimeContext: () => RuntimeExecutionContext;
};

/** Create a SpecDev coder/reviewer runner with isolated permission and cancel state. */
export function createSpecAgentTaskRunner(
  deps: SpecAgentTaskDeps,
): (profile: "coder" | "reviewer", task: string, permissionMode: PermissionMode) => Promise<string> {
  return async (profile, task, permissionMode) => {
    const abortController = new AbortController();
    const parentSignal = deps.getParentSignal();
    const abortFromParent = () => abortController.abort(parentSignal.reason);
    if (parentSignal.aborted) abortFromParent();
    else parentSignal.addEventListener("abort", abortFromParent, { once: true });

    const permissionManager = deps.getPermissionManager();
    const previousMode = permissionManager.getMode();
    const requestedMode = profile === "reviewer" ? "plan" : permissionMode;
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
      const profileConfig = defaultProfiles.find((item) => item.name === profile);
      const tools = resolveToolProvider(deps.getTools()).filter((tool) => {
        if (!profileConfig) return false;
        if (!(profileConfig.allowedTools ?? []).includes(tool.name)) return false;
        if (profile === "reviewer" && [
          "bash", "write", "edit", "patch", "mkdir", "copy", "move", "delete", "document_edit", "apply_edits",
        ].includes(tool.name)) return false;
        return true;
      });
      const messages = await runAgentLoop(task, {
        llm: deps.getLlm(),
        tools,
        systemPrompt: buildTuiSystemPrompt(requestedMode, deps.getSystemPromptContext()),
        permissionMode: requestedMode,
        permissionTurn,
        signal: abortController.signal,
        maxTurns: profileConfig?.maxTurns ?? 20,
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
