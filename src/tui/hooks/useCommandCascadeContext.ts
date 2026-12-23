// Assembly of the slash-command cascade context.
//
// `CommandCascadeContext` is a ~70-field bag of live refs, stable callbacks, and
// a few plain values. Building it inline in the session component meant ~74
// lines of pure wiring in the middle of the render, and it is rebuilt every
// render on purpose: the cascade must always see the live callbacks, and
// `handleSubmit` reads it through a ref at submit time.
//
// The hook takes the values it cannot derive (the per-session refs, the
// already-built callbacks) and fills in the two fields that are always derived
// the same way:
//   - `setMcpDetails` resets the scroll offset so a new `/mcp` view starts at
//     the top,
//   - `launchBackgroundTask` binds the live model's tool set and session id.

import type { Dispatch, MutableRefObject } from "react";
import type { CommandCascadeContext } from "../session/command-cascade.ts";
import type { LlmConfig, ModelSwitchOverrides } from "../../llm/index.ts";
import type { ModelThinkingLevel } from "../../pi-ai/types.ts";
import type { ToolProvider } from "../../tools/types.ts";
import type { AgentMessage } from "../../types.ts";
import type { McpServerStatus } from "../../mcp/types.ts";
import type { Tool } from "../../tools/types.ts";
import type { BgTaskManager } from "../../bg-tasks/manager.ts";
import type { PermissionManager } from "../../permissions.ts";
import type { SessionManager } from "../../session-manager.ts";
import type { CopyTarget } from "../copy-text.ts";
import type { ModelSelectOptions } from "../model-switcher.ts";
import type { SlashCommand } from "../slash-commands.ts";
import type { TuiSystemPromptContext } from "../system-prompt.ts";
import type { ThinkingMode } from "../../thinking-policy.ts";
import type { ImageAttachment, TuiAction, TuiState } from "../state.ts";
import type { AcMode } from "../input-utils.ts";
import type { ModelPickerSection } from "../model-picker.ts";
import { launchBackgroundResearchTask } from "../background-task-launch.ts";
import type { PlanCapture } from "../requirement-commands.ts";

export type UseCommandCascadeContextOptions = {
  cwd: string;
  state: TuiState;
  dispatch: Dispatch<TuiAction>;
  setInput: (value: string) => void;
  termWidth: number;
  feedHeight: number;
  getSealedStaticCount: () => number;
  /** Shared row cache so `/search` does not re-project a long transcript. */
  getMessageHeightCache?: () => import("../message-viewport.ts").MessageHeightCache;

  llm: LlmConfig;
  llmRef: MutableRefObject<LlmConfig>;
  historyRef: MutableRefObject<AgentMessage[]>;
  activeTodosRef: MutableRefObject<TuiState["todoItems"]>;
  localRoleLlmConfigsRef: MutableRefObject<Record<string, LlmConfig>>;
  pendingImagesRef: MutableRefObject<ImageAttachment[]>;
  skillNamesRef: MutableRefObject<string[]>;
  thinkingPolicyModeRef: MutableRefObject<ThinkingMode>;
  sessionProvenanceRef: MutableRefObject<Record<string, unknown>>;
  workspaceSnapshotRef: MutableRefObject<unknown>;
  planCaptureRef: MutableRefObject<PlanCapture | null>;
  execCaptureRef: MutableRefObject<{ mode: "run" | "retry" } | null>;
  diffFilesRef: MutableRefObject<string[]>;
  foregroundCommandRunningRef: MutableRefObject<boolean>;
  specdevSelectionRef: MutableRefObject<{ useSubagents?: boolean; modelConfirmed?: boolean; planId?: string; revision?: number } | undefined>;
  resizeRefreshRef: MutableRefObject<number>;
  sessionManagerRef: MutableRefObject<SessionManager | null>;
  acModeRef: MutableRefObject<AcMode>;
  modelPickerSectionRef: MutableRefObject<ModelPickerSection>;
  allToolsRef: MutableRefObject<ToolProvider>;

  mcpStatuses?: () => readonly McpServerStatus[];
  mcpTools?: () => readonly Tool[];
  setMcpDetails: (details: { title: string; text: string } | null) => void;
  setMcpDetailsScroll: (offset: number) => void;
  modelContextWindows: Record<string, number>;
  systemPromptContext: TuiSystemPromptContext;

  getBgManager: () => BgTaskManager | null;
  getPermissionManager: () => PermissionManager;
  getSessionManager: () => SessionManager;
  refreshBgTaskCount: () => Promise<void>;
  persistSessionSnapshot: (messages: AgentMessage[], config?: LlmConfig) => Promise<void>;
  resumeSession: (prefix: string) => Promise<boolean>;
  importForeign: (source: "claude" | "codex", reference: string) => Promise<void>;
  copyResolvedText: (target?: CopyTarget) => Promise<void>;
  addPendingImageRef: (image: ImageAttachment) => boolean;
  handlePasteImageRef: () => Promise<boolean>;
  runDirectToolRef: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  runSpecAgentTask?: (profile: "coder" | "reviewer", task: string, permissionMode: import("../../permissions.ts").PermissionMode) => Promise<string>;
  /** P1-4 host verification executor for /specdev (optional; preview/tests omit it). */
  runSpecVerification?: (options: {
    cwd: string;
    permissionMode: import("../../permissions.ts").PermissionMode;
    signal?: AbortSignal;
  }) => Promise<import("../../requirement/verification.ts").VerificationReport>;
  /** P1-4 session cancel signal, forwarded to the host verification process tree. */
  getSpecAbortSignal?: () => AbortSignal;
  /** Live tool set for `/bg`, bound to the current model. */
  getToolsForModel: () => Tool[];
  getConversationId: () => string;

  runTodosCommand: (input: string, parsed: SlashCommand, confirmed?: boolean) => Promise<void>;
  selectModelRef: (reference: string, overrides?: ModelSwitchOverrides, options?: ModelSelectOptions) => void;
  openProfileListRef: (profileNames?: string[]) => Promise<unknown>;
  openModelPicker: (query?: string) => void;
  openEffortPicker: () => void;
  startAddCustomModel: () => void;
  handleEffortConfirm: (level: ModelThinkingLevel) => void;
  setSkillNames: (names: string[]) => void;
  setConversationId: (id: string) => void;
  setAcMode: (mode: AcMode) => void;
  setAcIndex: (index: number) => void;
  setBgPanelOpen: (open: boolean) => void;
  setTasksPaneOpen: (open: boolean) => void;
  setThemeDialogOpen: (open: boolean) => void;
  setDiffFileCandidates: (files: string[]) => void;
  exit: () => void;
};

export function useCommandCascadeContext(
  o: UseCommandCascadeContextOptions,
): CommandCascadeContext {
  const {
    cwd, state, dispatch, setInput, termWidth, feedHeight, getSealedStaticCount,
    getMessageHeightCache,
    llm, llmRef, historyRef, activeTodosRef, localRoleLlmConfigsRef,
    pendingImagesRef, skillNamesRef, thinkingPolicyModeRef, sessionProvenanceRef,
    workspaceSnapshotRef, planCaptureRef, execCaptureRef, diffFilesRef, foregroundCommandRunningRef,
    specdevSelectionRef, resizeRefreshRef, sessionManagerRef, acModeRef, modelPickerSectionRef,
    allToolsRef, mcpStatuses, mcpTools, setMcpDetails, setMcpDetailsScroll,
    modelContextWindows, systemPromptContext, getBgManager, getPermissionManager,
    getSessionManager, refreshBgTaskCount, persistSessionSnapshot, resumeSession,
    importForeign, copyResolvedText, addPendingImageRef, handlePasteImageRef,
    runDirectToolRef, runSpecAgentTask, runSpecVerification, getSpecAbortSignal, getToolsForModel, getConversationId, runTodosCommand,
    selectModelRef, openProfileListRef, openModelPicker, openEffortPicker, startAddCustomModel,
    handleEffortConfirm, setSkillNames, setConversationId, setAcMode, setAcIndex,
    setBgPanelOpen, setTasksPaneOpen, setThemeDialogOpen, setDiffFileCandidates,
    exit,
  } = o;

  // Rebuilt every render on purpose: the cascade must see the live callbacks,
  // and `handleSubmit` reads this through a ref at submit time.
  return {
    cwd,
    state,
    dispatch,
    setInput,
    termWidth,
    feedHeight,
    getSealedStaticCount,
    ...(getMessageHeightCache ? { getMessageHeightCache } : {}),
    llm,
    llmRef,
    historyRef,
    activeTodosRef,
    localRoleLlmConfigsRef,
    pendingImagesRef,
    skillNamesRef,
    thinkingPolicyModeRef,
    sessionProvenanceRef,
    workspaceSnapshotRef,
    planCaptureRef,
    execCaptureRef,
    diffFilesRef,
    foregroundCommandRunningRef,
    specdevSelectionRef,
    resizeRefreshRef,
    sessionManagerRef,
    acModeRef,
    modelPickerSectionRef,
    allToolsRef,
    ...(mcpStatuses ? { mcpStatuses } : {}),
    ...(mcpTools ? { mcpTools } : {}),
    // A new `/mcp` view always starts scrolled to the top.
    setMcpDetails: (details) => {
      setMcpDetailsScroll(0);
      setMcpDetails(details);
    },
    modelContextWindows,
    systemPromptContext,
    getBgManager,
    getPermissionManager,
    getSessionManager,
    refreshBgTaskCount,
    persistSessionSnapshot,
    resumeSession,
    importForeign,
    copyResolvedText,
    addPendingImageRef,
    handlePasteImageRef,
    runDirectToolRef,
    ...(runSpecAgentTask ? { runSpecAgentTask } : {}),
    ...(runSpecVerification ? { runSpecVerification } : {}),
    ...(getSpecAbortSignal ? { getSpecAbortSignal } : {}),
    getConversationId,
    // /bg <task>: the launch logic lives in background-task-launch.ts; this
    // only binds the live model's tool set and the wake's session id.
    launchBackgroundTask: (task: string) => launchBackgroundResearchTask(task, {
      getTools: getToolsForModel,
      sessionId: getConversationId,
      cwd,
    }),
    runTodosCommand,
    selectModelRef,
    openProfileListRef,
    openModelPicker,
    openEffortPicker,
    startAddCustomModel,
    handleEffortConfirm,
    setSkillNames,
    setConversationId,
    setAcMode,
    setAcIndex,
    setBgPanelOpen,
    setTasksPaneOpen,
    setThemeDialogOpen,
    setDiffFileCandidates,
    exit,
  };
}

/** Kept as a named type so callers can annotate the ref. */
export type SessionCommandCascadeContext = CommandCascadeContext;
