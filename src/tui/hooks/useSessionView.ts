// Render-time wiring for one session: everything between "state is ready" and
// "`SessionView` gets its props".
//
// This is the last block of the session component's render path. It owns:
//   - `useStreamBursts` (sealed transcript emission) and the sealed count ref,
//   - `useTranscriptScroll` (viewport height + max-offset + growth compensation),
//   - the arrow-key line-scroll handler,
//   - the change-gated dashboard snapshot,
//   - the prompt's Enter handler,
//   - the footer and overlay view models.
//
// All of these are hooks, so they must run unconditionally — the caller keeps
// the `if (!active || dashboardOpen) return null` guard *after* this hook, which
// is the same order the inline code had.

import { useCallback, type Dispatch, type MutableRefObject } from "react";
import type { SessionView } from "../components/SessionView.tsx";
import type { Overlays } from "../components/Overlays.tsx";
import type { SessionFooter } from "../components/SessionFooter.tsx";
import type { MessageHeightCache } from "../message-viewport.ts";
import type { TuiAction, TuiState } from "../state.ts";
import type { InputStore } from "../input-store.ts";
import type { LlmConfig } from "../../llm/index.ts";
import type { AcMode } from "../input-utils.ts";
import type { CommandDef } from "../slash-commands.ts";
import type { ModelPickerSection } from "../model-picker.ts";
import type { PromptQueue } from "../prompt-queue.ts";
import type { PersistedSessionMeta } from "../../session-store.ts";
import type { ModelThinkingLevel } from "../../pi-ai/types.ts";
import type {
  CustomModelSetupState,
  ModelSetupState,
  PendingProfileSetup,
  ProfileListState,
  ProfileSummary,
} from "../types.ts";
import type { PendingTodoRunPlan } from "../state.ts";
import type { ResumeMessageCandidate } from "../session-serialization.ts";
import { useStreamBursts } from "./useStreamBursts.ts";
import { useTranscriptScroll } from "./useTranscriptScroll.ts";
import { useDashboardSnapshot } from "./useDashboardSnapshot.ts";
import { usePromptSubmit } from "./usePromptSubmit.ts";
import { useSessionFooter } from "./useSessionFooter.ts";
import { useOverlaysProps } from "./useOverlaysProps.ts";
import { applyTheme, persistThemeName } from "../theme.ts";

type SessionViewProps = React.ComponentProps<typeof SessionView>;
type FooterProps = React.ComponentProps<typeof SessionFooter>;
type OverlaysProps = React.ComponentProps<typeof Overlays>;

export type UseSessionViewOptions = {
  // Frame.
  state: TuiState;
  dispatch: Dispatch<TuiAction>;
  dispatchRef: MutableRefObject<Dispatch<TuiAction>>;
  termWidth: number;
  termHeight: number;
  isDocumentLayout: boolean;
  usesStreamChannel: boolean;
  cwd: string;
  active: boolean;
  dashboardOpen: boolean;
  screenEpoch: number;
  sessionLabel: string;
  writeStaticBurst?: (text: string) => void;
  heightCache: MessageHeightCache;
  resizeRefreshRef: MutableRefObject<number>;
  /** Set by `useStreamBursts`' consumer so `/search` can read the boundary. */
  sealedStaticCountRef: MutableRefObject<number>;

  // Feed layout.
  feedHeight: number;
  todoRows: number;
  hasBorder: boolean;
  pendingTodoRunPlan: PendingTodoRunPlan | undefined;
  showWelcome: boolean;
  promptPlaceholder: string;
  pickerItemRows: number;

  // Dashboard.
  agentId: string;
  onSnapshot: SessionViewProps["dashboardOpen"] extends never ? never : (snapshot: never) => void;

  // Theme dialog.
  themeDialogOpen: boolean;
  setThemeDialogOpen: (open: boolean) => void;

  // Prompt.
  inputStore: InputStore;
  inputEpoch: number;
  inputHistory: FooterProps["prompt"]["inputHistory"];
  setInput: (value: string) => void;
  setInputSafe: (value: string) => void;
  handlePasteImage: () => Promise<boolean>;
  handleTab: (value: string) => void;
  scrollBy: (delta: number) => void;
  submit: (value: string) => void;
  steering: {
    steerCount: number;
    steerDraft: (draft: string) => boolean;
    listSteering: () => readonly string[];
  };
  questionOwnsKeyboard: boolean;

  // Autocomplete / pickers.
  acMode: AcMode;
  acIndex: number;
  cmdCandidates: CommandDef[];
  fileCandidates: string[];
  diffFileCandidates: string[];
  fileFragment: string;
  modelCandidates: string[];
  configuredModelCandidates: ProfileSummary[];
  modelPickerSection: ModelPickerSection;
  sessionCandidates: PersistedSessionMeta[];
  sessionCommand: OverlaysProps["sessionCommand"];
  sessionLoading: boolean;
  resumeMessageCandidates?: ResumeMessageCandidate[];
  modelContextWindows: Record<string, number>;
  modelQuery: string;
  modelSetup: ModelSetupState | undefined;
  customModelSetup: CustomModelSetupState | undefined;
  pendingProfileSetup: PendingProfileSetup | null;
  profileListState: ProfileListState | null;
  setAcMode: (mode: AcMode) => void;
  acceptCommand: (index: number) => void;
  acceptFile: (index: number) => void;
  acceptSession: (index: number) => void;
  activateConfiguredProfile: (name: string) => void;
  addCustomModel: () => void;
  selectModel: (reference: string) => void;
  getDiffFiles: () => readonly string[];
  recordHistory: (value: string) => void;

  // Effort slider.
  effortLevels: readonly ModelThinkingLevel[];
  effortLabels: OverlaysProps["effortLabels"];
  effortPreviewLevel: ModelThinkingLevel | undefined;
  effortSelectedIndex: number;
  onEffortPreview: (level: ModelThinkingLevel) => void;
  onEffortConfirm: (level: ModelThinkingLevel) => void;
  onEffortCancel: () => void;

  // Status bar + panels.
  llm: LlmConfig;
  queuedCount: number;
  bgTaskCount: number;
  mcpStatus: string | undefined;
  goalStatus?: string;
  goalState?: import("../../goal/index.ts").GoalSnapshot | null;
  goalEnabled?: boolean;
  conversationId: string;
  subagentRegistry: FooterProps["panels"]["subagentRegistry"];
  getBgManager: () => FooterProps["panels"]["bgManager"];
  promptQueue: PromptQueue;
  getWakeups: () => readonly string[];
  mcpDetails: FooterProps["panels"]["mcpDetails"];
  mcpDetailsScroll: number;
  bgPanelOpen: boolean;
  tasksPaneOpen: boolean;
  queuePopupOpen: boolean;
  onCloseTasksPane: () => void;
  onCloseBgPanel: () => void;
};

export function useSessionView(o: UseSessionViewOptions): SessionViewProps {
  const {
    state, dispatch, dispatchRef, termWidth, termHeight, isDocumentLayout,
    usesStreamChannel, cwd, active, dashboardOpen, screenEpoch, sessionLabel,
    writeStaticBurst, heightCache, resizeRefreshRef,
    sealedStaticCountRef,
  } = o;

  // Inline layout: transcript messages that reached their final form are
  // emitted once into the terminal's native scrollback through the renderer's
  // static-burst channel; the dynamic frame only renders the unsealed tail
  // (running tools, subagent cards, streaming text) plus chrome.
  const {
    sealedStatic,
    streamSealPendingIndex,
    sealedPendingAssistantRows,
    committedPendingAssistantTexts,
    committedStreamingRows,
  } = useStreamBursts({
    state,
    dispatchRef,
    usesStreamChannel,
    isDocumentLayout,
    ...(writeStaticBurst ? { writeStaticBurst } : {}),
    termWidth,
    termHeight,
    cwd,
    active,
    screenEpoch,
    sessionLabel,
    modelLabel: o.llm.displayName ?? state.modelName,
    heightCache,
    resizeRefreshRef,
  });
  sealedStaticCountRef.current = sealedStatic.sealedCount;

  useTranscriptScroll({
    state,
    dispatch,
    termWidth,
    feedHeight: o.feedHeight,
    isDocumentLayout,
    historyStartIndex: sealedStatic.sealedCount,
    documentMode: isDocumentLayout,
    committedStreamingRows,
    sealedAssistantRows: sealedPendingAssistantRows,
    committedAssistantTexts: committedPendingAssistantTexts,
    streamSealPendingIndex,
    cache: heightCache,
  });

  const handleScrollContext = useCallback((direction: "up" | "down") => {
    // PageUp/PageDown are owned by useKeyboardHandler so one keypress moves
    // exactly one viewport; this path only handles arrow-key line scrolling.
    o.scrollBy(direction === "up" ? 3 : -3);
  }, [o.scrollBy]);

  // Dashboard snapshot fan-out (change-gated).
  useDashboardSnapshot({
    agentId: o.agentId,
    cwd,
    state,
    onSnapshot: o.onSnapshot as never,
  });

  const submitPrompt = usePromptSubmit({
    dispatch,
    cwd,
    setInput: o.setInput,
    setAcMode: o.setAcMode,
    acMode: o.acMode,
    acIndex: o.acIndex,
    modelPickerSection: o.modelPickerSection,
    cmdCandidates: o.cmdCandidates,
    configuredModelCandidates: o.configuredModelCandidates,
    modelCandidates: o.modelCandidates,
    customModelSetup: o.customModelSetup,
    getDiffFiles: o.getDiffFiles,
    acceptCommand: o.acceptCommand,
    acceptFile: o.acceptFile,
    acceptSession: o.acceptSession,
    activateConfiguredProfile: o.activateConfiguredProfile,
    addCustomModel: o.addCustomModel,
    selectModel: o.selectModel,
    recordHistory: o.recordHistory,
    submit: o.submit,
  });

  const footer = useSessionFooter({
    state,
    termWidth,
    termHeight,
    hasInputBorder: o.hasBorder,
    pendingTodoRunPlan: o.pendingTodoRunPlan,
    inputStore: o.inputStore,
    inputEpoch: o.inputEpoch,
    inputHistory: o.inputHistory,
    acMode: o.acMode,
    modelSetup: o.modelSetup,
    customModelSetup: o.customModelSetup,
    onChange: o.setInputSafe,
    onPasteImage: o.handlePasteImage,
    onTab: o.handleTab,
    onScrollContext: handleScrollContext,
    onSubmit: submitPrompt,
    placeholder: o.promptPlaceholder,
    queuedCount: o.queuedCount,
    steerCount: o.steering.steerCount,
    steerDraft: o.steering.steerDraft,
    steering: o.steering.listSteering,
    questionOwnsKeyboard: o.questionOwnsKeyboard,
    bgPanelOpen: o.bgPanelOpen,
    tasksPaneOpen: o.tasksPaneOpen,
    queuePopupOpen: o.queuePopupOpen,
    dashboardOpen,
    themeDialogOpen: o.themeDialogOpen,
    active,
    llm: o.llm,
    bgTaskCount: o.bgTaskCount,
    mcpStatus: o.mcpStatus,
    goalStatus: o.goalStatus,
    goalState: o.goalState,
    goalEnabled: o.goalEnabled,
    conversationId: o.conversationId,
    subagentRegistry: o.subagentRegistry,
    getBgManager: o.getBgManager,
    promptQueue: o.promptQueue,
    wakeups: o.getWakeups,
    mcpDetails: o.mcpDetails,
    mcpDetailsScroll: o.mcpDetailsScroll,
    onCloseTasksPane: o.onCloseTasksPane,
    onCloseBgPanel: o.onCloseBgPanel,
  });

  const overlays = useOverlaysProps({
    acMode: o.acMode,
    inputStore: o.inputStore,
    acIndex: o.acIndex,
    cmdCandidates: o.cmdCandidates,
    fileCandidates: o.fileCandidates,
    diffFileCandidates: o.diffFileCandidates,
    fileFragment: o.fileFragment,
    modelCandidates: o.modelCandidates,
    configuredModelCandidates: o.configuredModelCandidates,
    modelPickerSection: o.modelPickerSection,
    sessionCandidates: o.sessionCandidates,
    sessionCommand: o.sessionCommand,
    sessionLoading: o.sessionLoading,
    ...(o.resumeMessageCandidates ? { resumeMessageCandidates: o.resumeMessageCandidates } : {}),
    modelContextWindows: o.modelContextWindows,
    modelQuery: o.modelQuery,
    currentModel: `${o.llm.provider}/${o.llm.model}`,
    modelSetup: o.modelSetup,
    customModelSetup: o.customModelSetup,
    pendingProfileSetup: o.pendingProfileSetup,
    profileListState: o.profileListState,
    pickerItemRows: o.pickerItemRows,
    termWidth,
    effortLevels: o.effortLevels,
    effortLabels: o.effortLabels,
    effortPreviewLevel: o.effortPreviewLevel,
    effortSelectedIndex: o.effortSelectedIndex,
    onEffortPreview: o.onEffortPreview,
    onEffortConfirm: o.onEffortConfirm,
    onEffortCancel: o.onEffortCancel,
  });

  return {
    state,
    modelLabel: o.llm.displayName ?? state.modelName,
    termWidth,
    termHeight,
    isDocumentLayout,
    dashboardOpen,
    cwd,
    showWelcome: o.showWelcome,
    feed: {
      sealedCount: sealedStatic.sealedCount,
      committedStreamingRows,
      sealedAssistantRows: sealedPendingAssistantRows,
      committedAssistantTexts: committedPendingAssistantTexts,
      streamSealPendingIndex,
      feedHeight: o.feedHeight,
      todoRows: o.todoRows,
      heightCache,
    },
    theme: {
      open: o.themeDialogOpen,
      onSelect: (name: string) => {
        applyTheme(name);
        persistThemeName(name);
        o.setThemeDialogOpen(false);
        // Repaint the recent window with the committed palette.
        resizeRefreshRef.current = Number.NaN;
        dispatch({ type: "ADD_NOTICE", title: "Theme", text: `Theme set to "${name}". Selection saved for next start.` });
      },
      onCancel: () => o.setThemeDialogOpen(false),
    },
    overlays,
    footer,
  };
}

/** Kept as named types so callers can annotate their wiring. */
export type { FooterProps, OverlaysProps, PendingTodoRunPlan };
