import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject } from "react";
import { applyPermissionModePrompt } from "../../loop/prompt.ts";
import { modeRequestContinuationPrompt, modeRequestLabel } from "../mode-request.ts";
import type { PermissionDecision, PermissionManager, PermissionMode } from "../../permissions.ts";
import type { TuiAction, TuiState } from "../state.ts";
import type { AgentMessage } from "../../types.ts";
import type { PromptQueue } from "../prompt-queue.ts";

export type UseSessionPermissionsOptions = {
  state: TuiState;
  stateRef: MutableRefObject<TuiState>;
  historyRef: MutableRefObject<AgentMessage[]>;
  dispatch: Dispatch<TuiAction>;
  getPermissionManager: () => PermissionManager;
  /** Live manager ref; a pending request can only be resolved by the manager that issued it. */
  permissionManagerRef: MutableRefObject<PermissionManager | null>;
  promptQueue: PromptQueue;
};

/** Own pending permission decisions and model-requested mode transitions. */
export function useSessionPermissions({
  state, stateRef, historyRef, dispatch, getPermissionManager, permissionManagerRef, promptQueue,
}: UseSessionPermissionsOptions) {
  const resolvePendingPermission = useCallback((decision: PermissionDecision) => {
    const pending = state.pendingPermission;
    const permissionManager = permissionManagerRef.current;
    if (!pending || !permissionManager) return false;
    const resolved = permissionManager.resolve(pending.sessionId, pending.requestId, decision);
    if (resolved) dispatch({ type: "CLEAR_PENDING_PERMISSION" });
    return resolved;
  }, [dispatch, permissionManagerRef, state.pendingPermission]);

  const autoSwitchModeRef = useRef(false);
  const applyModeRequest = useCallback((mode: PermissionMode, reason?: string) => {
    const manager = getPermissionManager();
    if (manager.getMode() !== mode) {
      manager.setMode(mode, "model_request", reason);
      if (historyRef.current.length > 0) applyPermissionModePrompt(historyRef.current, mode);
    }
    dispatch({ type: "SET_PERMISSION_MODE", mode });
    dispatch({ type: "CLEAR_MODE_REQUEST" });
    dispatch({
      type: "ADD_NOTICE",
      title: "Permission mode",
      text: `Switched to ${modeRequestLabel(mode)}. Continuing the task.`,
    });
    promptQueue.unshift(modeRequestContinuationPrompt(mode));
  }, [dispatch, getPermissionManager, historyRef, promptQueue]);

  const resolveModeRequest = useCallback((decision: "switch" | "dismiss") => {
    const pending = stateRef.current.pendingModeRequest;
    if (!pending) return;
    if (decision === "dismiss") {
      autoSwitchModeRef.current = false;
      dispatch({ type: "CLEAR_MODE_REQUEST" });
      dispatch({ type: "ADD_NOTICE", title: "Mode request dismissed", text: `Staying in ${stateRef.current.permissionMode} mode.` });
      return;
    }
    if (stateRef.current.busy) {
      autoSwitchModeRef.current = true;
      dispatch({
        type: "ADD_NOTICE",
        title: "Mode switch queued",
        text: `Will switch to ${modeRequestLabel(pending.mode)} as soon as the current turn finishes.`,
      });
      return;
    }
    applyModeRequest(pending.mode, pending.reason);
  }, [applyModeRequest, dispatch, stateRef]);

  useEffect(() => {
    if (!autoSwitchModeRef.current || state.busy) return;
    const pending = state.pendingModeRequest;
    autoSwitchModeRef.current = false;
    if (!pending) return;
    applyModeRequest(pending.mode, pending.reason);
  }, [state.busy, state.pendingModeRequest, applyModeRequest]);

  return { resolvePendingPermission, resolveModeRequest };
}
