// Per-session Ink view.
//
// One mounted instance per conversation: it owns the reducer, tool providers,
// subagent registry, stream bursts and layout budgets for a single agent, and
// reports a dashboard snapshot upward. `App.tsx` is the root container that
// keeps several of these alive (one visible, the rest mounted but inactive).
//
// Command routing lives in `session/command-cascade.ts`, turn execution in
// `session/turn-execution.ts`, stream emission in `hooks/useStreamBursts.ts`,
// and height budgets in `hooks/useSessionLayout.ts`.
//
// Everything that only *needs* the component's live values is a hook or a pure
// submit helper instead of component body: goal session wiring
// (`hooks/useGoalSession.ts`), `/goal` submission (`session/goal-submit.ts`),
// profile and `/model` form steps (`session/profile-submit.ts`), Enter routing
// (`session/prompt-submit.ts`), persistence (`hooks/useSessionPersistence.ts`),
// permissions (`hooks/useSessionPermissions.ts`), model controls
// (`hooks/useModelControls.ts`), and the pinned bottom chrome
// (`components/SessionFooter.tsx`). This file keeps state ownership, effect
// wiring, and the JSX that composes them.

import { randomUUID } from "node:crypto";
import React, { useReducer, useState, useCallback, useRef, useEffect, useMemo, useLayoutEffect } from "react";
import {
  Box,
  Text,
  useApp
} from "ink";
import { useTerminalSize } from "./hooks/useTerminalSize.ts";
import { useLazyRef } from "./hooks/useLazyRef.ts";
import { useGoalSession } from "./hooks/useGoalSession.ts";


import { useSessionSubmit } from "./hooks/useSessionSubmit.ts";

import { useSessionRuntimeRefs, TUI_PERMISSION_SESSION_ID } from "./hooks/useSessionRuntimeRefs.ts";
import { useCommandCascadeContext } from "./hooks/useCommandCascadeContext.ts";
import { buildTuiSystemPrompt } from "./system-prompt.ts";
import { assistantContentAsString } from "./messages-utils.ts";
import { useSmoothScroll } from "./hooks/useSmoothScroll.ts";
import { useSessionView } from "./hooks/useSessionView.ts";
import { useSessionEnvironment } from "./hooks/useSessionEnvironment.ts";
import { MODEL_PROTOCOL_CHOICES } from "./model-protocol-choices.ts";


import { SessionView } from "./components/SessionView.tsx";
import { useBackgroundWakeups } from "./hooks/useBackgroundWakeups.ts";
import { useStreamBursts } from "./hooks/useStreamBursts.ts";
import { useSessionLayout } from "./hooks/useSessionLayout.ts";
import { useSessionPersistence } from "./hooks/useSessionPersistence.ts";
import { MAX_IN_MEMORY_MESSAGES } from "./session/limits.ts";
import { SubagentEventRouter } from "./subagent-event-router.ts";

import { usePromptQueue } from "./hooks/usePromptQueue.ts";
import { useBgManager } from "./hooks/useBgManager.ts";
import { useTodosRunExecutors } from "./hooks/useTodosRunExecutors.ts";
import { useTodosRunCommand } from "./hooks/useTodosRunCommand.ts";
import { buildSubagentToolsDeps, buildSpecdevSubagentToolsDeps } from "./subagent-tools-deps.ts";
import { useAutocomplete } from "./hooks/useAutocomplete.ts";
import { tuiReducer, createInitialState } from "./state.ts";
import { runAgentLoop, type AgentRuntimeRef } from "../loop.ts";
import { resolveToolProvider } from "../tools/types.ts";
import { defaultProfiles } from "../subagent/profiles.ts";
import { THINKING_LEVEL_DISPLAY_LABELS } from "../pi-ai/thinking-levels.ts";

import { type Tool } from "../tools/types.ts";

import type { ImageAttachment, PendingTodoRunPlan } from "./state.ts";
import { SubagentTaskRegistry } from "../subagent/task-registry.ts";
import type { SubagentEvent } from "../subagent/types.ts";


import { getTuiViewportHeight } from "./layout.ts";
import { usesInputBorder } from "./input-container.ts";
import type { LlmConfig } from "../llm/index.ts";
import { discoverWorkspaceSkills } from "../skills/index.ts";
import { shouldPromptForThemeAtStartup } from "./theme.ts";
import type { PermissionTurnContext } from "../permissions.ts";
import type { MessageContent } from "../types.ts";
import { MessageHeightCache } from "./message-viewport.ts";

import { sendNowWhileBusy as sendNow, type SendNowDeps } from "./session/send-now.ts";
import { resolveTuiLayoutMode } from "./layout-mode.ts";
import { bootProbe } from "./boot-trace.ts";

import { resolveAtRefs } from "./at-refs-resolver.ts";
import { runDirectTool } from "./direct-tool-runner.ts";
import { addPendingImage, handlePasteImage } from "./image-handler.ts";
import { SubagentToolsFactory } from "./subagent-tools-factory.ts";
import { runHostVerification } from "../requirement/verification.ts";

import { useMcpFailureNotice, useMcpStatus } from "./features/mcp-status/index.ts";
import { useCopyResolvedText } from "./features/clipboard/index.ts";
import { useTodoRunConfirmation } from "./features/todo-run-confirm/index.ts";
import { useBgTaskBadge } from "./features/bg-task-badge/index.ts";
import { useAddCustomModel, useModelPickerDeleteConfigured } from "./features/model-profile/index.ts";
import { isAddCustomModelRow } from "./model-picker.ts";
import { useDiagnosticsNoticeSink } from "./features/diagnostics/index.ts";
import { useKeyboardHandler } from "./hooks/useKeyboardHandler.ts";
import { useSteering } from "./hooks/useSteering.ts";

import { TerminalInputHistory } from "./terminal-input-history.ts";

import { buildRoleLlmConfigs } from "./tui-core/bootstrap.ts";

import { createInputStore } from "./input-store.ts";
import { consumeEarlyInput } from "./early-input.ts";
import { sanitizeInput, type AcMode } from "./input-utils.ts";
import { isPlanInFlight, loadPlanDocument } from "../plan/index.ts";

import { usePendingQuestion } from "./hooks/usePendingQuestion.ts";
import { useSessionPermissions } from "./hooks/useSessionPermissions.ts";
import { useModelControls } from "./hooks/useModelControls.ts";
import {
  loadGlobalConcurrencyLimitFromEnv,
  loadGlobalTokenBudgetFromEnv,
  loadSessionSubagentConcurrencyLimitFromEnv
} from "../runtime/limits.ts";
import type { AgentSessionAppProps } from "./session/props.ts";

const DEFAULT_IMAGE_PROMPT = "Analyze the attached image";

export function AgentSessionAppInner({ cwd, projectCwd, systemPromptContext = {}, startupSessionRequest, agentTools, allTools, agentToolsForCwd, allToolsForCwd, bgManagerForCwd, mcpStatuses, mcpTools, mcpFailure, layoutMode, layoutFallback, writeStaticBurst, requestClearScreen, setPinnedRows, agentId, initialSessionId, initialPrompt, active, dashboardOpen, screenEpoch, sessionLabel, onOpenDashboard, onCloseDashboard, onSnapshot, onWorkspaceChange, logNotice, onLogNoticeHandled }: AgentSessionAppProps): React.ReactElement | null {
  bootProbe("session-render");
  const effectiveLayoutMode = layoutMode ?? resolveTuiLayoutMode();
  // `layoutMode` is always supplied by the real entry (`ink-main`), which
  // resolves it through `resolveTuiLayout` so the TERM-based automatic
  // fallback is already applied. The default below therefore only serves
  // direct component renders (tests), and it deliberately uses the
  // env-only resolver: pulling the TERM heuristic in here would make those
  // renders depend on the ambient TERM and flip them on `TERM=dumb` CI.
  // Document layout shares the inline burst pipeline; only its frame policy,
  // live-text projection and paragraph-level streaming commits differ.
  const isDocumentLayout = effectiveLayoutMode === "document";
  const usesStreamChannel = effectiveLayoutMode === "inline" || isDocumentLayout;
  const { exit } = useApp();
  const terminalSize = useTerminalSize();
  const termWidth = terminalSize.columns;
  // The Claude-style input container wraps the prompt in a two-row border.
  // Below 20 columns the border eats the text area, so fall back to the
  // borderless prompt row.
  const useClaudeStyleInputBorder = usesInputBorder(termWidth);
  // Leave one terminal row unused so Ink never enters its full-screen clear
  // path (`outputHeight >= rows`) while streamed reasoning is growing.
  const termHeight = getTuiViewportHeight(terminalSize.rows);
  // Model, budgets, skill list, and tool sets are loaded once per workspace
  // (see `hooks/useSessionEnvironment.ts`).
  const {
    llm,
    setLlm,
    llmRef,
    vision,
    autoSubagent,
    globalTokenBudget,
    globalConcurrencyLimit,
    sessionConcurrencyLimit,
    skillNames,
    setSkillNames,
    skillNamesRef,
    allToolsRef,
    agentToolsRef,
  } = useSessionEnvironment({ cwd, agentTools, allTools, agentToolsForCwd, allToolsForCwd });

  // Lazy manager: creation is deferred so startup is not blocked when tmux is unavailable.
  const { get: getBgManager, dispose: disposeBgManager } = useBgManager({ cwd, bgManagerForCwd });
  // Badge polling lives in its feature module (see src/tui/features/).
  const { count: bgTaskCount, refresh: refreshBgTaskCount } = useBgTaskBadge(getBgManager);
  const [bgPanelOpen, setBgPanelOpen] = useState(false);
  const [mcpDetails, setMcpDetails] = useState<{ title: string; text: string } | null>(null);
  const [mcpDetailsScroll, setMcpDetailsScroll] = useState(0);
  const [pendingTodoRunPlan, setPendingTodoRunPlan] = useState<PendingTodoRunPlan | undefined>(undefined);
  const confirmedTodoRunRef = useRef<PendingTodoRunPlan | undefined>(undefined);
  // Create the subagent tool — dispatches SubagentEvents to the TUI reducer
  const subagentFactory = useLazyRef(() => new SubagentToolsFactory()).current;
  // Second factory for the SpecDev direct tool path. Independent instance:
  // its tools are depth-capped (maxDepth 1) so SpecDev children cannot
  // delegate further, while `subagentFactory` above keeps the ordinary
  // agent loop's default nested behaviour. The caches are per-instance
  // state, so rebuilding one never touches the other's tool set.
  const specdevSubagentFactory = useLazyRef(() => new SubagentToolsFactory()).current;
  const specdevSubagentTaskRegistry = useLazyRef(() => new SubagentTaskRegistry(projectCwd)).current;
  const subagentTaskRegistry = useLazyRef(() => new SubagentTaskRegistry(projectCwd)).current;
  const globalRoleLlmConfigs = useMemo(() => buildRoleLlmConfigs(llm), []);
  const localRoleLlmConfigsRef = useRef<Record<string, LlmConfig>>({});
  const subagentRuntimeRef = useRef<AgentRuntimeRef>({});
  const subagentEventRouter = useRef<SubagentEventRouter | null>(null);
  const getSubagentTools = useCallback((parentLlm = llm): Tool[] => {
    return subagentFactory.getTools(buildSubagentToolsDeps({
      parentLlm,
      parentTools: agentToolsRef.current,
      taskRegistry: subagentTaskRegistry,
      vision,
      onSubagentEvent: (event: SubagentEvent) => {
        // The router is built later in the render (after its refs are ready);
        // it is guaranteed to exist by the time sub-agent tools fire events.
        const router = subagentEventRouter.current;
        if (!router) throw new Error("SubagentEventRouter is not initialized; sub-agent events cannot be routed.");
        router.handle(event);
      },
      getPermissionTurn: () => permissionTurnRef.current ?? undefined,
      getBackgroundPermissionTurn: () => getPermissionManagerRef.current().beginTurn(
        permissionSessionId,
        (request) => dispatch({ type: "LOOP_EVENT", event: { type: "permission_required", request } }),
      ),
      parentRuntime: subagentRuntimeRef.current,
      globalTokenBudget,
      globalConcurrencyLimit,
      sessionConcurrencyLimit,
      roleLlmConfigs: globalRoleLlmConfigs,
      sessionRoleLlmConfigs: localRoleLlmConfigsRef.current,
      worktreeSourceCwd: projectCwd,
    }));
  }, [llm, vision, subagentTaskRegistry, projectCwd, sessionConcurrencyLimit]);

  // Depth-capped sub-agent tool set for the SpecDev direct tool path:
  // same deps assembly as `getSubagentTools`, with the nesting cap applied.
  // Its cache lives on `specdevSubagentFactory`, so ordinary loop calls can
  // never invalidate or alter the returned SpecDev tools and vice versa.
  // `maxDepth` is part of the factory deps but not of the component-level
  // input, so it is applied by the SpecDev builder seam, not inlined here:
  // children at depth 1 cannot delegate further, and the cap never reaches
  // the ordinary `getSubagentTools` set.
  const getSpecdevSubagentTools = useCallback((parentLlm = llm): Tool[] => {
    return specdevSubagentFactory.getTools(buildSpecdevSubagentToolsDeps({
      parentLlm,
      parentTools: agentToolsRef.current,
      taskRegistry: specdevSubagentTaskRegistry,
      vision,
      onSubagentEvent: (event: SubagentEvent) => {
        const router = subagentEventRouter.current;
        if (!router) throw new Error("SubagentEventRouter is not initialized; sub-agent events cannot be routed.");
        router.handle(event);
      },
      getPermissionTurn: () => permissionTurnRef.current ?? undefined,
      getBackgroundPermissionTurn: () => getPermissionManagerRef.current().beginTurn(
        permissionSessionId,
        (request) => dispatch({ type: "LOOP_EVENT", event: { type: "permission_required", request } }),
      ),
      parentRuntime: subagentRuntimeRef.current,
      globalTokenBudget,
      globalConcurrencyLimit,
      sessionConcurrencyLimit,
      roleLlmConfigs: globalRoleLlmConfigs,
      sessionRoleLlmConfigs: localRoleLlmConfigsRef.current,
      worktreeSourceCwd: projectCwd,
    }));
  }, [llm, vision, specdevSubagentTaskRegistry, projectCwd, sessionConcurrencyLimit]);

  // Executors for `/tasks run --parallel` (subagent + background tasks).
  const getTodosRunExecutors = useTodosRunExecutors({
    getBgManager,
    getSessionId: () => conversationIdRef.current,
    subagentFactory,
    getTools: () => getSubagentTools(llmRef.current),
  });

  // The transcript offload cap is a per-session policy: alternate has no
  // native scrollback, so it keeps a bounded in-memory window by default.
  // Resolved once here (not per dispatch) so the reducer stays a pure function
  // of `state`.
  const [state, dispatch] = useReducer(
    tuiReducer,
    { model: `${llm.provider}/${llm.model}`, layoutMode: effectiveLayoutMode },
    (init) => createInitialState(init.model, init.layoutMode),
  );
  const [foregroundCommandWaiting, setForegroundCommandWaiting] = useState(false);
  const [sendableWaitWaiting, setSendableWaitWaiting] = useState(false);
  const handleSubmitRef = useRef<(text: string) => Promise<void>>(async () => undefined);
  useEffect(() => {
    if (!active) {
      setForegroundCommandWaiting(false);
      return;
    }
    const manager = getBgManager();
    if (!manager) {
      setForegroundCommandWaiting(false);
      return;
    }
    const onWaitChanged = (waiting: boolean) => setForegroundCommandWaiting(waiting);
    manager.on("foreground-wait-changed", onWaitChanged);
    onWaitChanged(manager.isForegroundWaiting());
    return () => {
      manager.off("foreground-wait-changed", onWaitChanged);
    };
  }, [active, getBgManager]);
  const jumpToBottomRef = useRef<() => void>(() => undefined);
  const inputHistoryRef = useLazyRef(() => new TerminalInputHistory());
  // Generate a stable conversation session ID on startup
  const [conversationId, setConversationId] = useState(() => initialSessionId || process.env.MINI_AGENT_SESSION_ID || randomUUID());
  // /tasks-pane: this session's parallel tasks pane (subagents + background
  // tasks, Grok Build tasks_pane semantics). A conversation switch means a
  // new session, and the pane's task sets are per-session, so close it.
  const [tasksPaneOpen, setTasksPaneOpen] = useState(false);
  // Theme dialog state lives here because slash-command dispatch reads it.
  const [themeDialogOpen, setThemeDialogOpen] = useState<boolean>(() => active && shouldPromptForThemeAtStartup());
  const resizeRefreshRef = useRef(termWidth);
  useEffect(() => {
    setTasksPaneOpen(false);
  }, [conversationId]);


  const pendingImagesRef = useRef<ImageAttachment[]>([]);
  pendingImagesRef.current = state.pendingImages;
  // The queue owns its items, the "Queue n" badge count and the Ctrl+O popup flag.
  const { promptQueue, queuedCount, popup: queuePopup } = usePromptQueue();
  const diffFilesRef = useRef<string[]>([]);
  const [diffFileCandidates, setDiffFileCandidates] = useState<string[]>([]);
  const pendingSubagentPromptsRef = useRef(new Map<string, string[]>());
  const sendNowPendingRef = useRef(false);
  const sendNowWaitToolIdsRef = useRef(new Set<string>());
  // The prompt text lives in an external store instead of component state:
  // a keystroke no longer re-renders the whole AgentSessionApp tree (feed,
  // status bar, overlays). The live text is subscribed *locally* by the leaf
  // components (PromptArea, Overlays) and by useAutocomplete's trigger
  // snapshot, so a single character never re-runs this view.
  //
  // The first-mounted agent seeds its box with any keystrokes the user typed
  // during the startup window (the early capture buffers them, `ink-main`
  // stashes clean typed text via `stashEarlyInput`); later agents get "".
  const inputStore = useLazyRef(() => createInputStore(consumeEarlyInput())).current;
  // No top-level reactive input: the live text is read via `inputStore.get()`
  // at the points that need it and subscribed *locally* by the leaf components
  // (PromptArea, Overlays) and by useAutocomplete's trigger snapshot, so a
  // single character never re-runs this view.
  const setInput = useCallback((value: string) => inputStore.set(value), [inputStore]);
  // Mid-turn follow-ups ("Send Immediately"): Ctrl+Enter or `/now <message>`
  // injects into the running turn instead of waiting for it to end. Declared
  // after `setInput` because the steering buffer clears the prompt box.
  const steering = useSteering({
    promptQueue,
    busy: state.busy,
    dispatch,
    setInput,
  });
  // Bump to remount the text input so ink-text-input resets cursorOffset to value.length
  // after programmatic completions (Tab @file / slash commands).
  const [inputEpoch, setInputEpoch] = useState(0);
  // Runtime refs (state/dispatch/history/abort/stream buffer/permission slots)
  // are grouped in `hooks/useSessionRuntimeRefs.ts`: they share one lifecycle
  // and the hook owns the unmount teardown.
  const {
    stateRef,
    dispatchRef,
    conversationIdRef,
    setInputRef,
    permissionManagerRef,
    getPermissionManagerRef,
    permissionTurnRef,
    planCaptureRef,
    execCaptureRef,
    pendingPermissionRef,
    suppressInputEchoRef,
    streamBufferRef,
    abortControllerRef,
    abortRef,
    historyRef,
    activeTodosRef,
    thinkingPolicyModeRef,
    sessionProvenanceRef,
    workspaceSnapshotRef,
    getPermissionManager,
  } = useSessionRuntimeRefs({
    state,
    dispatch,
    conversationId,
    setInput,
    systemPromptContext,
    // The background-task manager owns fs watchers and child-process pipes.
    // The hook disposes on cwd change; a plain unmount needs the same cleanup.
    onUnmount: disposeBgManager,
  });

  const permissionSessionId = TUI_PERMISSION_SESSION_ID;

  // ── /tasks run /todos run --parallel runner ───────────────────────────────
  // The runner mechanics live in `hooks/useTodosRunCommand.ts`; this binds the
  // live refs it reads at call time.
  const runTodosCommand = useTodosRunCommand({
    cwd,
    dispatch,
    getState: () => stateRef.current,
    getSessionId: () => conversationIdRef.current,
    getPermissionManager: () => getPermissionManagerRef.current(),
    getExecutors: getTodosRunExecutors,
    getTools: () => agentToolsRef.current,
    abortSignal: () => abortControllerRef.current.signal,
    historyRef,
    clearInput: () => setInputRef.current(""),
    jumpToBottom: () => jumpToBottomRef.current(),
    confirmedPlanRef: confirmedTodoRunRef,
    setPendingTodoRunPlan,
  });

  // Build the background-sub-agent event router once, after every ref it
  // depends on is declared. The queues are read through getters (not captured
  // instances), so reassigning a ref later cannot leave the router writing
  // into a stale array or map.
  subagentEventRouter.current ??= new SubagentEventRouter({
    conversationId: () => conversationIdRef.current,
    getState: () => stateRef.current,
    dispatch,
    registry: subagentTaskRegistry,
    pendingSubagentPrompts: () => pendingSubagentPromptsRef.current,
    promptQueue: () => promptQueue,
    submitPrompt: (text) => handleSubmitRef.current(text),
  });

  const heightCacheRef = useLazyRef(() => new MessageHeightCache());
  // Goal session wiring (store, manager, detached launcher, status ticker)
  // lives in its own hook; only the rendered status text comes back here.
  const { goalConfig, goalState, getGoalSession } = useGoalSession({
    conversationId: () => conversationIdRef.current,
    projectCwd,
    registry: subagentTaskRegistry,
    dispatch,
  });
  /**
   * Latest sealed-transcript boundary, read by the `/search` command when it
   * plans a scroll target. `useStreamBursts` computes it later in this render,
   * so the cascade context reads this ref instead of capturing a stale value.
   */
  const sealedStaticCountRef = useRef(0);

  // Smooth scrolling (controller, reducer sync, one-shot scrollback hint).
  const { scrollBy, jumpToBottom } = useSmoothScroll({ state, dispatch, usesStreamChannel });
  jumpToBottomRef.current = jumpToBottom;

  const addPendingImageRef = useCallback((image: ImageAttachment): boolean => {
    return addPendingImage(image, { pendingImages: pendingImagesRef.current, pendingImagesRef, dispatch, cwd });
  }, [dispatch, cwd]);

  const handlePasteImageRef = useCallback(async (): Promise<boolean> => {
    return handlePasteImage({ pendingImages: pendingImagesRef.current, pendingImagesRef, dispatch, cwd });
  }, [dispatch, cwd]);

  const setInputSafe = useCallback((value: string) => {
    // An option-list question owns the keyboard (see `resolveQuestionKey`);
    // a free-form question needs the prompt for typing, so only the option
    // case blocks here, mirroring the mode-request card.
    if (pendingPermissionRef.current || stateRef.current.pendingModeRequest || stateRef.current.pendingQuestion?.options?.length) return;
    // PromptInput ignores Ctrl/Meta chords, so do not swallow the next character.
    suppressInputEchoRef.current = false;
    setInput(sanitizeInput(value));
  }, []);

  // ── autocomplete hook ────────────────────────────────────────────────────
  const resetInputCursorToEnd = useCallback(() => {
    setInputEpoch((n) => n + 1);
  }, []);

  // ── session recovery and persistence ──────────────────────────────────────
  const {
    getSessionManager,
    listSessions,
    resumeSession,
    importForeign,
    resumeSelectedSession,
    persistSessionSnapshot,
    setWorkspaceSnapshot,
    sessionManagerRef,
    sessionSnapshotFields,
  } = useSessionPersistence({
    cwd,
    projectCwd,
    agentId,
    conversationIdRef,
    stateRef,
    llmRef,
    historyRef,
    activeTodosRef,
    localRoleLlmConfigsRef,
    skillNamesRef,
    thinkingPolicyModeRef,
    sessionProvenanceRef,
    workspaceSnapshotRef,
    dispatch,
    systemPromptContext,
    getPermissionManager,
    setConversationId,
    setLlm,
    setSkillNames,
    onWorkspaceChange,
    startupSessionRequest,
    setInput,
  });

  // MCP status segment lives in its feature module (see src/tui/features/).
  const mcpStatus = useMcpStatus(mcpStatuses);

  // Required-MCP failure notice also lives in the feature module.
  useMcpFailureNotice(mcpFailure, dispatch, exit);

  // Diagnostics diverted from stderr, addressed by the root to the session
  // that owned the screen when the lines were captured.
  useDiagnosticsNoticeSink({
    ...(logNotice ? { notice: logNotice } : {}),
    active,
    agentId,
    dispatch,
    ...(onLogNoticeHandled ? { onHandled: onLogNoticeHandled } : {}),
  });

  // Automatic layout fallback: the UI changed shape, so say why once. Only the
  // active session may print (they share one terminal), and the notice is a
  // transcript row, so it is emitted exactly once per session mount.
  const layoutFallbackShownRef = useRef(false);
  useEffect(() => {
    if (!layoutFallback || !active || layoutFallbackShownRef.current) return;
    layoutFallbackShownRef.current = true;
    dispatch({
      type: "ADD_NOTICE",
      title: "Terminal layout",
      text: layoutFallback.reason,
    });
  }, [layoutFallback, active, dispatch]);

  const handleModelPickerDeleteConfigured = useModelPickerDeleteConfigured({
    llmRef, historyRef, setLlm, dispatch, persistSession: persistSessionSnapshot,
  });

  const {
    acMode,
    setAcMode,
    acIndex,
    setAcIndex,
    cmdCandidates,
    fileCandidates,
    modelCandidates,
    configuredModelCandidates,
    modelPickerSection,
    sessionCandidates,
    sessionCommand,
    sessionLoading,
    modelContextWindows,
    modelQuery,
    modelSetup,
    setModelSetup,
    pendingProfileSetup,
    setPendingProfileSetup,
    profileListState,
    setProfileListState,
    fileFragment,
    clearAc,
    acceptCommand,
    acceptFile,
    handleTabAt,
    handleAutocompleteKey,
    openModelPicker,
  } = useAutocomplete({
    inputStore,
    cwd,
    setInput,
    resetInputCursorToEnd,
    listSessions,
    onResumeSession: resumeSelectedSession,
    onModelPickerDeleteConfigured: handleModelPickerDeleteConfigured,
  });
  // Read live acMode inside callbacks whose dependency arrays omit acMode (notably
  // handleSubmit). Prevents stale `null` values that skip picker-scoped behavior.
  const acModeRef = useRef<AcMode>(acMode);
  acModeRef.current = acMode;
  // Same for the model-setup form state, which the handleSubmit form-flow
  // branches (Base URL → API key → effort) read.
  const modelSetupRef = useRef(modelSetup);
  modelSetupRef.current = modelSetup;
  const moveModelProtocol = useCallback((delta: number) => {
    setModelSetup((current) => {
      if (!current || current.field !== "protocol") return current;
      const currentIndex = current.protocolIndex ?? 0;
      const nextIndex = Math.min(Math.max(currentIndex + delta, 0), MODEL_PROTOCOL_CHOICES.length - 1);
      return nextIndex === currentIndex ? current : { ...current, protocolIndex: nextIndex };
    });
  }, [setModelSetup]);
  // The model-picker section (configured vs catalog) decides whether catalog
  // selections must re-enter the API key. handleSubmit omits it from its
  // dependency array, so read the live value from a ref here.
  const modelPickerSectionRef = useRef(modelPickerSection);
  modelPickerSectionRef.current = modelPickerSection;

  const { resolvePendingPermission, resolveModeRequest } = useSessionPermissions({
    state,
    stateRef,
    historyRef,
    dispatch,
    getPermissionManager,
    permissionManagerRef,
    promptQueue,
  });

  /**
   * Answer, move within, or dismiss the model's pending question. The hook
   * owns the decision routing and the answer-as-prompt submission so the
   * component keeps only wiring.
   */
  const { resolveQuestion } = usePendingQuestion({
    stateRef,
    dispatch,
    handleSubmitRef,
    onQuestionSkipped: () => {
      if (planCaptureRef.current?.kind === "spec") planCaptureRef.current = null;
      specdevSelectionRef.current = undefined;
    },
  });

  /**
   * An option-list question owns the keyboard, so the prompt input yields
   * focus and paste like it does for a mode request. A free-form question is
   * answered by typing, so the prompt must stay active for it.
   */
  const questionOwnsKeyboard = Boolean(state.pendingQuestion?.options?.length);

  useEffect(() => {
    void discoverWorkspaceSkills(cwd).catch(() => { /* non-fatal */ });
  }, [cwd]);

  /**
   * Mount-time plan load.
   *
   * The Todo panel is a projection of *this* session's work, so the panel is
   * only seeded from a plan that is genuinely in flight. A plan left behind by
   * a previous conversation — pending, approved-and-idle, completed, rejected —
   * used to appear as `Todos 0/N completed · No active task` on every fresh
   * terminal, which reads like the new session already has a stale checklist.
   * Keeping it out of `todoPlan` leaves the file untouched and still reachable
   * through `/plan-show`, which dispatches `REFRESH_TODO_PLAN` on demand.
   */
  useEffect(() => {
    void loadPlanDocument(cwd)
      .then((plan) => {
        if (plan && !isPlanInFlight(plan)) {
          // Not in flight: leave the panel empty for this fresh session.
          dispatch({ type: "REFRESH_TODO_PLAN", plan: undefined });
          return;
        }
        dispatch({ type: "REFRESH_TODO_PLAN", plan: plan ?? undefined });
      })
      .catch(() => { /* a missing or unreadable plan is non-fatal */ });
  }, [cwd]);

  // ── model switching and effort controls ──────────────────────────────────
  const {
    selectModelRef,
    openProfileListRef,
    activateConfiguredProfileRef,
    adjustThinkingLevel,
    effortLevels,
    effortPreviewLevel,
    effortSelectedIndex,
    openEffortPicker,
    handleEffortPreview,
    handleEffortConfirm,
    handleEffortCancel,
  } = useModelControls({
    state,
    llm,
    llmRef,
    historyRef,
    dispatch,
    setLlm,
    setInput,
    setAcMode,
    setAcIndex,
    setModelSetup,
    setProfileListState,
    localRoleLlmConfigsRef,
    submitRef: handleSubmitRef,
    modelSetup,
    acMode,
    openModelPicker,
    clearAc,
    persistSessionSnapshot,
  });
  const {
    customModelSetup,
    startAddCustomModel,
    submitCustomModel,
    moveCustomModelChoice,
    cancelAddCustomModel,
  } = useAddCustomModel({
    setAcMode,
    setInput,
    dispatch,
    // Activate the profile created by the wizard, then reopen the configured
    // section. openModelPicker reloads the store, so the new active row appears
    // immediately with the same behavior as other saved profile selections.
    onSaved: async (profileName) => {
      let pickerOpened = false;
      const openConfiguredPicker = () => {
        openModelPicker("", undefined, "configured");
        pickerOpened = true;
      };
      await activateConfiguredProfileRef(profileName, openConfiguredPicker);
      if (!pickerOpened) openConfiguredPicker();
    },
    onCancelled: () => openModelPicker(),
  });
  const {
    showWelcome,
    promptPlaceholder,
    promptRows,
    permissionRows,
    planApprovalRows,
    todoRows,
    pickerLayout,
    feedHeight,
  } = useSessionLayout({
    state,
    acMode,
    modelSetup,
    customModelSetup,
    modelPickerSection,
    cmdCandidateCount: cmdCandidates.length,
    fileCandidateCount: fileCandidates.length,
    modelCandidateCount: modelCandidates.length,
    configuredModelCandidateCount: configuredModelCandidates.length,
    profileListState,
    inputStore,
    pendingTodoRunPlan: Boolean(pendingTodoRunPlan),
    queuedCount,
    foregroundCommandWaiting,
    sendableWaitWaiting,
    termWidth,
    termRows: terminalSize.rows,
    isDocumentLayout,
    hasInputBorder: useClaudeStyleInputBorder,
  });

  // Pinned bottom chrome of the dynamic frame: approval cards, the todo
  // panel, pending images, the input container (prompt rows + optional
  // border), and the bordered status bar. The renderer keeps safe streaming
  // bursts from blanking or re-emitting these rows, so the input box does
  // not flicker while LLM lines commit one by one.
  const pinnedChromeRows =
    permissionRows +
    planApprovalRows +
    todoRows +
    state.pendingImages.length +
    promptRows +
    (useClaudeStyleInputBorder ? 2 : 0) +
    3; // bordered status bar
  useLayoutEffect(() => {
    if (!active) return;
    setPinnedRows?.(pinnedChromeRows);
  }, [active, pinnedChromeRows, setPinnedRows]);

  // /copy support lives in its feature module (see src/tui/features/).
  const copyResolvedText = useCopyResolvedText(dispatch, {
    messages: state.messages,
    focusedIndex: state.focusedMessageIndex,
    streamingText: state.streamingText,
    streamingReasoning: state.streamingReasoning,
    getInput: inputStore.get,
  });

  // ── Todo run plan confirmation ────────────────────────────────────────────
  useTodoRunConfirmation(dispatch, {
    pending: pendingTodoRunPlan,
    clear: () => setPendingTodoRunPlan(undefined),
    run: (plan) => {
      void runTodosCommand(plan.parsed.raw, {
        cmd: "todos-run",
        args: { ...plan.parsed, dryRun: false, confirm: true },
      });
    },
    active,
  });

  // ── keyboard handler ─────────────────────────────────────────────────────

  useKeyboardHandler({
    exit, abortRef, copyResolvedText, pasteImage: handlePasteImageRef, getPermissionManager,
    adjustThinkingLevel, resolvePendingPermission, resolveModeRequest, resolveQuestion, dispatch, scrollBy, jumpToBottom,
    clearScreen: requestClearScreen,
    acMode, state, feedHeight, handleAutocompleteKey, historyRef,
    customModelSetup, onMoveCustomModelChoice: moveCustomModelChoice,
    modelSetup, onMoveModelProtocol: moveModelProtocol,
    suppressInputEchoRef, pendingPermissionRef,
    bgPanelOpen, onCloseBgPanel: () => setBgPanelOpen(false),
    mcpDetailsOpen: mcpDetails !== null, onCloseMcpDetails: () => setMcpDetails(null),
    scrollMcpDetails: (delta) => setMcpDetailsScroll((offset) => Math.max(0, offset + delta)),
    backgroundForegroundTask: async () => getBgManager()?.backgroundForegroundTask(),
    dashboardOpen, onCloseDashboard, onOpenDashboard,
    tasksPaneOpen, onCloseTasksPane: () => setTasksPaneOpen(false),
    queuePopupOpen: queuePopup.open, onToggleQueuePopup: queuePopup.toggle, isActive: active,
  });

  // ── direct tool invocation ────────────────────────────────────────────────

  // The SpecDev sub-agent set is resolved lazily: the factory caches the
  // built tools and only rebuilds when its dependencies change, mirroring
  // `getSubagentTools`.
  const getSpecdevSubagentToolsRef = useRef(getSpecdevSubagentTools);
  getSpecdevSubagentToolsRef.current = getSpecdevSubagentTools;

  const runDirectToolRef = useCallback(async (toolName: string, args: Record<string, unknown>) => {
    return runDirectTool(toolName, args, {
      allTools: allToolsRef.current,
      // The ordinary tool set has no sub-agent tools; the SpecDev
      // depth-capped factory is the fallback source for `subagent`.
      extraTools: () => getSpecdevSubagentToolsRef.current(llmRef.current),
      permissionSessionId,
      getPermissionManager,
      abortSignal: abortRef.current.signal,
      dispatch,
      runtimeContext: { sessionId: conversationId, workspaceId: projectCwd, cwd },
    });
  }, [getPermissionManager, abortRef, conversationId, dispatch, cwd, projectCwd]);

  // ── @file resolver ────────────────────────────────────────────────────────

  const resolveAtRefsRef = useCallback(async (text: string, permissionTurn: PermissionTurnContext): Promise<MessageContent> => {
    return resolveAtRefs(text, permissionTurn, allToolsRef.current, undefined, { sessionId: conversationId, workspaceId: projectCwd, cwd }, projectCwd);
  }, [allToolsRef, conversationId, cwd, projectCwd]);

  // ── submit handler ────────────────────────────────────────────────────────

  // "Send immediately": queue ahead of the running turn and restart it. The
  // mechanics live in `session/send-now.ts`; this only binds live values.
  const sendNowDepsRef = useRef<SendNowDeps | null>(null);
  sendNowDepsRef.current = {
    getState: () => stateRef.current,
    dispatch,
    setInput,
    queue: promptQueue,
    getBgManager,
    abort: () => abortRef.current,
    sendNowPendingRef,
  };
  const sendNowWhileBusy = useCallback((text?: string): boolean => {
    const deps = sendNowDepsRef.current;
    return deps ? sendNow(deps, text) : false;
  }, []);

  // Slash-command dispatch context. Rebuilt per render so the cascade always
  // sees the live callbacks; `handleSubmit` reads it at submit time.
  const foregroundCommandRunningRef = useRef(false);
  const specdevSelectionRef = useRef<{ useSubagents?: boolean; modelConfirmed?: boolean; planId?: string; revision?: number } | undefined>(undefined);
  const commandCascadeContext = useCommandCascadeContext({
    cwd,
    state,
    dispatch,
    setInput,
    termWidth,
    feedHeight,
    getSealedStaticCount: () => sealedStaticCountRef.current,
    getMessageHeightCache: () => heightCacheRef.current,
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
    setMcpDetails,
    setMcpDetailsScroll,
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
    runSpecAgentTask: async (profile, task, permissionMode) => {
      const abortController = new AbortController();
      const parentSignal = abortRef.current.signal;
      const abortFromParent = () => abortController.abort(parentSignal.reason);
      if (parentSignal.aborted) abortFromParent();
      else parentSignal.addEventListener("abort", abortFromParent, { once: true });
      const permissionManager = getPermissionManager();
      const previousMode = permissionManager.getMode();
      const requestedMode = profile === "reviewer" ? "plan" : permissionMode;
      if (permissionManager.getMode() !== requestedMode) {
        permissionManager.setMode(requestedMode);
        dispatch({ type: "SET_PERMISSION_MODE", mode: requestedMode });
      }
      const permissionTurn = permissionManager.beginTurn(
        permissionSessionId,
        (request) => dispatch({ type: "LOOP_EVENT", event: { type: "permission_required", request } }),
        abortController.signal,
      );
      try {
        const profileConfig = defaultProfiles.find((item) => item.name === profile);
        const tools = resolveToolProvider(agentToolsRef.current).filter((tool) => {
          if (!profileConfig) return false;
          if (!(profileConfig.allowedTools ?? []).includes(tool.name)) return false;
          if (profile === "reviewer" && ["bash", "write", "edit", "patch", "mkdir", "copy", "move", "delete", "document_edit", "apply_edits"].includes(tool.name)) return false;
          return true;
        });
        const messages = await runAgentLoop(task, {
          llm: { ...llmRef.current, sessionId: conversationIdRef.current },
          tools,
          systemPrompt: buildTuiSystemPrompt(requestedMode, systemPromptContext),
          permissionMode: requestedMode,
          permissionTurn,
          signal: abortController.signal,
          maxTurns: profileConfig?.maxTurns ?? 20,
          runtimeContext: { sessionId: conversationIdRef.current, workspaceId: projectCwd, cwd },
          onEvent: (event) => dispatch({ type: "LOOP_EVENT", event }),
        });
        const last = [...messages].reverse().find((message) => message.role === "assistant");
        return last?.role === "assistant" ? assistantContentAsString(last) : "";
      } finally {
        permissionTurn.close();
        parentSignal.removeEventListener("abort", abortFromParent);
        if (permissionManager.getMode() !== previousMode) {
          permissionManager.setMode(previousMode);
          dispatch({ type: "SET_PERMISSION_MODE", mode: previousMode });
        }
      }
    },
    // P1-4: the host runs the whitelisted test/typecheck/build scripts between
    // the spec coder and reviewer, so a reviewer "all passed" verdict is only
    // honoured when those commands actually passed. The cancel signal is the
    // session's, so an aborted run kills the verification process tree.
    runSpecVerification: (opts) => runHostVerification(opts),
    getSpecAbortSignal: () => abortRef.current.signal,
    getToolsForModel: () => getSubagentTools(llmRef.current),
    getConversationId: () => conversationIdRef.current,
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
  });

  // `handleSubmit` is intentionally identity-stable (the queue and startup
  // effects depend on it), so it reads the dispatch context through a ref
  // instead of capturing a per-render object.
  const commandCascadeContextRef = useRef(commandCascadeContext);
  commandCascadeContextRef.current = commandCascadeContext;

  const handleSubmit = useSessionSubmit({
    getState: () => stateRef.current,
    dispatch,
    setInput,
    queue: promptQueue,
    submitRef: handleSubmitRef,
    jumpToBottom,
    onOpenDashboard,
    sendNowWhileBusy,
    foregroundCommandWaiting,
    sendableWaitWaiting,
    sendNowPendingRef,
    steering: steering.actions,
    acMode,
    acModeRef,
    modelSetupRef,
    pendingProfileSetup,
    profileListState,
    setAcMode,
    setModelSetup,
    setPendingProfileSetup,
    clearAc,
    submitCustomModel,
    goalConfig,
    getGoalSession,
    projectCwd,
    conversationId: () => conversationIdRef.current,
    registry: subagentTaskRegistry,
    commandCascadeContextRef,
    pendingImagesRef,
    turnContext: {
      cwd,
      projectCwd,
      conversationId,
      state,
      dispatch,
      setInput,
      llm,
      llmRef,
      setLlm,
      historyRef,
      activeTodosRef,
      pendingImagesRef,
      skillNamesRef,
      thinkingPolicyModeRef,
      planCaptureRef,
      execCaptureRef,
      permissionTurnRef,
      abortRef,
      streamBufferRef,
      stateRef,
      sendNowWaitToolIdsRef,
      agentToolsRef,
      subagentRuntimeRef,
      subagentTaskRegistry,
      autoSubagent,
      vision,
      globalTokenBudget,
      goalConfig,
      getGoalSession,
      getPermissionManager,
      getSessionManager,
      refreshBgTaskCount,
      persistSessionSnapshot,
      resolveAtRefsRef,
      setSendableWaitWaiting,
      permissionSessionId,
      maxInMemoryMessages: MAX_IN_MEMORY_MESSAGES,
      defaultImagePrompt: DEFAULT_IMAGE_PROMPT,
      sessionSnapshotFields,
      getSubagentTools,
    },
  });

  handleSubmitRef.current = handleSubmit;

  useBackgroundWakeups({
    active,
    conversationId,
    dispatch,
    stateRef,
    getBgManager,
    refreshBgTaskCount,
    subagentTaskRegistry,
    promptQueue,
    pendingSubagentPromptsRef,
    handleSubmit,
    handleSubmitRef,
    busy: state.busy,
    pendingPermission: Boolean(state.pendingPermission),
    pendingModeRequest: Boolean(state.pendingModeRequest),
    pendingQuestion: Boolean(state.pendingQuestion),
    planPhase: state.phase,
    planStatus: state.currentPlan?.status,
  });

  const initialPromptStartedRef = useRef(false);
  useEffect(() => {
    if (!initialPrompt || initialPromptStartedRef.current) return;
    initialPromptStartedRef.current = true;
    void handleSubmit(initialPrompt);
  }, [handleSubmit, initialPrompt]);

  // ── render ────────────────────────────────────────────────────────────────
  // Everything between "state is ready" and "SessionView gets its props" lives
  // in `hooks/useSessionView.ts`: stream bursts, scroll accounting, the Enter
  // handler, and the footer/overlay view models. Those are hooks, so they run
  // unconditionally — the inactive/dashboard guard stays below, as before.
  const sessionView = useSessionView({
    state,
    dispatch,
    dispatchRef,
    termWidth,
    termHeight,
    isDocumentLayout,
    usesStreamChannel,
    cwd,
    active,
    dashboardOpen,
    screenEpoch,
    sessionLabel,
    writeStaticBurst,
    heightCache: heightCacheRef.current,
    resizeRefreshRef,
    sealedStaticCountRef,
    feedHeight,
    todoRows,
    hasBorder: useClaudeStyleInputBorder,
    pendingTodoRunPlan,
    showWelcome,
    promptPlaceholder,
    pickerItemRows: pickerLayout.itemRows,
    agentId,
    onSnapshot,
    themeDialogOpen,
    setThemeDialogOpen,
    inputStore,
    inputEpoch,
    inputHistory: inputHistoryRef.current,
    setInput,
    setInputSafe,
    handlePasteImage: handlePasteImageRef,
    handleTab: handleTabAt,
    scrollBy,
    submit: (value) => { void handleSubmit(value); },
    steering: {
      steerCount: steering.steerCount,
      steerDraft: steering.actions.steerDraft,
      listSteering: steering.actions.listSteering,
    },
    questionOwnsKeyboard,
    acMode,
    acIndex,
    cmdCandidates,
    fileCandidates,
    diffFileCandidates,
    fileFragment,
    modelCandidates,
    configuredModelCandidates,
    modelPickerSection,
    sessionCandidates,
    sessionCommand,
    sessionLoading,
    modelContextWindows,
    modelQuery,
    modelSetup,
    customModelSetup,
    pendingProfileSetup,
    profileListState,
    setAcMode,
    acceptCommand,
    acceptFile,
    acceptSession: (index) => {
      const session = sessionCandidates[index];
      if (session) resumeSelectedSession(session.id);
      clearAc();
    },
    activateConfiguredProfile: activateConfiguredProfileRef,
    addCustomModel: startAddCustomModel,
    // Keep the sentinel on the Add custom model path even if a prompt submit
    // races with autocomplete state updates and reaches this callback as a
    // catalog selection.
    selectModel: (reference) => {
      if (isAddCustomModelRow(reference)) {
        startAddCustomModel();
        return;
      }
      selectModelRef(reference, {}, { forceSetup: true });
    },
    getDiffFiles: () => diffFilesRef.current,
    recordHistory: (value) => inputHistoryRef.current.add(value),
    effortLevels,
    effortLabels: THINKING_LEVEL_DISPLAY_LABELS,
    effortPreviewLevel,
    effortSelectedIndex,
    onEffortPreview: handleEffortPreview,
    onEffortConfirm: handleEffortConfirm,
    onEffortCancel: handleEffortCancel,
    llm,
    queuedCount,
    bgTaskCount,
    mcpStatus,
    goalState,
    goalEnabled: goalConfig.enabled,
    conversationId,
    subagentRegistry: subagentTaskRegistry,
    getBgManager,
    promptQueue,
    getWakeups: () => pendingSubagentPromptsRef.current.get(conversationId) ?? [],
    mcpDetails,
    mcpDetailsScroll,
    bgPanelOpen,
    tasksPaneOpen,
    queuePopupOpen: queuePopup.open,
    onCloseTasksPane: () => setTasksPaneOpen(false),
    onCloseBgPanel: () => setBgPanelOpen(false),
  });

  if (!active || dashboardOpen) return null;

  return <SessionView {...sessionView} />;
}

export const AgentSessionApp = React.memo(AgentSessionAppInner);
