import type { PermissionMode } from "../permissions.ts";
import type { TuiAction } from "./state.ts";
import type { AgentMessage } from "../types.ts";
import {
  PLAN_ONLY_SUFFIX,
  approveCurrentPlan,
  archiveCurrentPlan,
  createAndSavePlan,
  formatPlanDocumentPreview,
  listPlanHistory,
  loadPlanDocument,
  markPlanExecutionResult,
  preparePlanForExecution,
  rejectCurrentPlan,
} from "../plan/index.ts";
import { lastAssistantMessage, assistantContentAsString } from "./messages-utils.ts";
import { switchPermissionMode } from "./permission-utils.ts";
import { parseAcceptanceCriteria } from "../requirement/spec.ts";
import { isAskUserToolName } from "../communication/ask-user.ts";
import {
  specNotSavedNotice,
  specSavedNotice,
  type PlanCapture,
} from "./requirement-commands.ts";

export type PlanOverrideResult = {
  displayText: string;
  prompt: string;
  forceMode?: PermissionMode;
  restoreMode?: PermissionMode;
};

export type PlanTurnOverrideDeps = {
  cwd: string;
  dispatch: (action: TuiAction) => void;
  setInput: (value: string) => void;
  planCaptureRef: { current: PlanCapture | null };
  execCaptureRef: { current: { mode: "run" | "retry" } | null };
  permissionManager: import("../permissions.ts").PermissionManager;
  /** Text the user typed, for the transcript row when `trimmed` was expanded. */
  displayInput?: string;
};

/**
 * Parse a /plan* slash command and return the override payload (if any).
 * Pure read of the command; writes are delegated to dispatch.
 */
export async function parsePlanTurnOverride(
  trimmed: string,
  deps: PlanTurnOverrideDeps,
): Promise<PlanOverrideResult | null | undefined> {
  const { cwd, dispatch, setInput, planCaptureRef, execCaptureRef, permissionManager, displayInput } = deps;

  // /plan-show /plan-approve /plan-reject /plan-history /plan-archive — no agent turn
  if (trimmed === "/plan-show") {
    setInput("");
    try {
      const doc = await loadPlanDocument(cwd);
      if (!doc) {
        dispatch({ type: "SET_TODO_PLAN", plan: undefined });
        dispatch({ type: "ADD_NOTICE", title: "Plan", text: "No saved plan. Use /plan <task> to generate one." });
      } else {
        // A display refresh of an already-saved plan: keep the live checklist.
        dispatch({ type: "REFRESH_TODO_PLAN", plan: doc });
        dispatch({ type: "ADD_NOTICE", title: "Current plan", text: formatPlanDocumentPreview(doc) });
      }
    } catch (err) {
      dispatch({ type: "ADD_NOTICE", title: "Plan error", text: err instanceof Error ? err.message : String(err) });
    }
    return null;
  }

  if (trimmed === "/plan-approve") {
    setInput("");
    try {
      const doc = await approveCurrentPlan(cwd, "user");
      // Approving only changes the document status; the running checklist stays.
      dispatch({ type: "REFRESH_TODO_PLAN", plan: doc });
      dispatch({
        type: "ADD_NOTICE",
        title: "Plan approved",
        text: `id=${doc.id} status=${doc.status}\n\n${formatPlanDocumentPreview(doc)}`,
      });
    } catch (err) {
      dispatch({ type: "ADD_NOTICE", title: "Plan error", text: err instanceof Error ? err.message : String(err) });
    }
    return null;
  }

  if (trimmed === "/plan-reject") {
    setInput("");
    try {
      const doc = await rejectCurrentPlan(cwd);
      dispatch({ type: "SET_TODO_PLAN", plan: doc });
      dispatch({ type: "ADD_NOTICE", title: "Plan rejected", text: `id=${doc.id} status=${doc.status}` });
    } catch (err) {
      dispatch({ type: "ADD_NOTICE", title: "Plan error", text: err instanceof Error ? err.message : String(err) });
    }
    return null;
  }

  if (trimmed === "/plan-history") {
    setInput("");
    try {
      const history = await listPlanHistory(cwd);
      if (history.length === 0) {
        dispatch({ type: "ADD_NOTICE", title: "Plan history", text: "No archived plans." });
      } else {
        const lines = history.map((doc: any) => {
          const promptSlice = doc.prompt.length > 60 ? `${doc.prompt.slice(0, 60)}…` : doc.prompt;
          return `${doc.id}  ${doc.status.padEnd(10)}  ${doc.updatedAt}  ${promptSlice}`;
        });
        dispatch({ type: "ADD_NOTICE", title: "Plan history", text: lines.join("\n") });
      }
    } catch (err) {
      dispatch({ type: "ADD_NOTICE", title: "Plan error", text: err instanceof Error ? err.message : String(err) });
    }
    return null;
  }

  if (trimmed === "/plan-archive") {
    setInput("");
    try {
      const { archivedPath, document } = await archiveCurrentPlan(cwd, { clearCurrent: true });
      // The plan no longer backs the Todo panel once archived.
      dispatch({ type: "SET_TODO_PLAN", plan: undefined });
      dispatch({
        type: "ADD_NOTICE",
        title: "Plan archived",
        text: `id=${document.id}\npath=${archivedPath}`,
      });
    } catch (err) {
      dispatch({ type: "ADD_NOTICE", title: "Plan error", text: err instanceof Error ? err.message : String(err) });
    }
    return null;
  }

  // /plan [task] — generate a plan via agent turn in plan mode
  const planMatch = trimmed.match(/^\/plan(?:\s+(.*))?$/i);
  if (planMatch && !trimmed.startsWith("/plan-")) {
    const task = (planMatch[1] ?? "").trim();
    if (!task) {
      setInput("");
      try {
        const doc = await loadPlanDocument(cwd);
        if (doc) {
          dispatch({ type: "REFRESH_TODO_PLAN", plan: doc });
          dispatch({ type: "ADD_NOTICE", title: "Current plan", text: formatPlanDocumentPreview(doc) });
        } else {
          dispatch({ type: "ADD_NOTICE", title: "Plan", text: "Usage: /plan <task>" });
        }
      } catch (err) {
        dispatch({ type: "ADD_NOTICE", title: "Plan error", text: err instanceof Error ? err.message : String(err) });
      }
      return null;
    }
    planCaptureRef.current = { prompt: task };
    execCaptureRef.current = null;
    if (switchPermissionMode(permissionManager, "plan")) {
      dispatch({ type: "SET_PERMISSION_MODE", mode: "plan" });
    }
    const taskDisplay = (displayInput ?? trimmed).trim().replace(/^\/plan\s+/i, "");
    return {
      displayText: `/plan ${taskDisplay || task}`,
      prompt: task + PLAN_ONLY_SUFFIX,
      forceMode: "plan",
    };
  }

  // /plan-run and /plan-retry — execute approved plan in bypass mode
  if (trimmed === "/plan-run" || trimmed === "/plan-retry") {
    const isRetry = trimmed === "/plan-retry";
    let executionPromptSuffix: string;
    try {
      const prepared = await preparePlanForExecution(cwd, {
        yes: false,
        workspaceRoot: cwd,
      });
      executionPromptSuffix = prepared.executionPromptSuffix;
      dispatch({
        type: "ADD_NOTICE",
        title: isRetry ? "Plan retry" : "Plan execution",
        text: `id=${prepared.document.id} status=executing\nprompt: ${prepared.document.prompt}`,
      });
      dispatch({ type: "SET_TODO_PLAN", plan: prepared.document });
    } catch (err) {
      setInput("");
      dispatch({ type: "ADD_NOTICE", title: "Plan error", text: err instanceof Error ? err.message : String(err) });
      return null;
    }
    execCaptureRef.current = { mode: isRetry ? "retry" : "run" };
    planCaptureRef.current = null;
    const previousMode = permissionManager.getMode();
    if (switchPermissionMode(permissionManager, "bypass")) {
      dispatch({ type: "SET_PERMISSION_MODE", mode: "bypass" });
    }
    return {
      displayText: displayInput ?? trimmed,
      prompt: `Execute the approved plan.${executionPromptSuffix}`,
      forceMode: "bypass",
      restoreMode: previousMode,
    };
  }

  return undefined;
}

export type FinalizePlanDeps = {
  cwd: string;
  planCaptureRef: { current: PlanCapture | null };
  history: AgentMessage[];
  succeeded: boolean;
  dispatch: (action: TuiAction) => void;
};

export async function finalizePlanCapture(deps: FinalizePlanDeps): Promise<void> {
  const { cwd, planCaptureRef, history, succeeded, dispatch } = deps;
  const capture = planCaptureRef.current;
  if (!capture) return;
  if (!succeeded) {
    planCaptureRef.current = null;
    return;
  }
  const lastAssistant = lastAssistantMessage(history);
  // A spec clarification turn ends by asking a card question. Keep the capture
  // alive so the answer's next turn can continue clarifying or emit the spec;
  // consuming it here would strand the original requirement with no capture.
  if (
    capture.kind === "spec"
    && lastAssistant?.role === "assistant"
    && lastAssistant.toolCalls?.some((call) => isAskUserToolName(call.name))
  ) {
    return;
  }
  planCaptureRef.current = null;
  const answer = assistantContentAsString(lastAssistant);
  if (!answer.trim()) {
    dispatch({ type: "ADD_NOTICE", title: "Plan", text: "The agent did not return savable plan content." });
    return;
  }
  // A `/spec` turn that only asked clarifying questions has no acceptance
  // criteria yet. Saving it would create a plan whose criteria list is empty,
  // and a bare `/specdev` would then have nothing to judge. Leave the workspace
  // untouched and tell the user what a spec still needs.
  if (capture.kind === "spec" && parseAcceptanceCriteria(answer).length === 0) {
    dispatch({ type: "ADD_NOTICE", title: "Spec", text: specNotSavedNotice() });
    return;
  }
  try {
    const doc = await createAndSavePlan(cwd, capture.prompt, answer);
    dispatch({ type: "SET_TODO_PLAN", plan: doc });
    dispatch({
      type: "ADD_NOTICE",
      title: capture.kind === "spec" ? "Spec saved" : "Plan saved",
      text: capture.kind === "spec"
        ? `id=${doc.id} status=${doc.status}\n\n${formatPlanDocumentPreview(doc)}\n\n${specSavedNotice()}`
        : `id=${doc.id} status=${doc.status}\n\n${formatPlanDocumentPreview(doc)}\n\nUse /plan-approve to approve it, then /plan-run to execute.`,
    });
  } catch (err) {
    dispatch({
      type: "ADD_NOTICE",
      title: "Plan save failed",
      text: err instanceof Error ? err.message : String(err),
    });
  }
}

export type FinalizeExecCaptureDeps = {
  cwd: string;
  execCaptureRef: { current: { mode: "run" | "retry" } | null };
  history: AgentMessage[];
  succeeded: boolean;
  errorMessage?: string;
  dispatch: (action: TuiAction) => void;
};

export async function finalizeExecCapture(deps: FinalizeExecCaptureDeps): Promise<void> {
  const { cwd, execCaptureRef, history, succeeded, errorMessage, dispatch } = deps;
  const capture = execCaptureRef.current;
  if (!capture) return;
  execCaptureRef.current = null;
  try {
    if (succeeded) {
      const lastAssistant = lastAssistantMessage(history);
      const summary = assistantContentAsString(lastAssistant).slice(0, 500) || undefined;
      const completed = await markPlanExecutionResult(cwd, {
        ok: true,
        summary,
        workspaceRoot: cwd,
      });
      dispatch({ type: "SET_TODO_PLAN", plan: completed });
      const audit = completed.execution?.auditReport
        ? `\n${completed.execution.auditReport.slice(0, 400)}`
        : "";
      dispatch({
        type: "ADD_NOTICE",
        title: "Plan execution completed",
        text: `id=${completed.id} status=${completed.status}${audit}`,
      });
    } else {
      const failed = await markPlanExecutionResult(cwd, {
        ok: false,
        error: errorMessage ?? "execution failed",
        workspaceRoot: cwd,
      });
      dispatch({ type: "SET_TODO_PLAN", plan: failed });
      const audit = failed.execution?.auditReport
        ? `\n${failed.execution.auditReport.slice(0, 400)}`
        : "";
      dispatch({
        type: "ADD_NOTICE",
        title: "Plan execution failed",
        text: `id=${failed.id} status=${failed.status}\n${errorMessage ?? ""}${audit}`,
      });
    }
  } catch (err) {
    dispatch({
      type: "ADD_NOTICE",
      title: "Plan result could not be recorded",
      text: err instanceof Error ? err.message : String(err),
    });
  }
}
