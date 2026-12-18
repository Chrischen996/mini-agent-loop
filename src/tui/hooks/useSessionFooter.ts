// View model for the pinned bottom chrome (`SessionFooter`).
//
// `SessionFooter` takes grouped props for five concerns (approval cards, the
// prompt, the status bar, the takeover panels, and the pending todo plan).
// Assembling that object inline made the session component's return statement
// the largest block in the file even after the JSX moved out.
//
// This hook is the adapter between live session state and that shape. It holds
// no state of its own: every input is either current state, a stable callback,
// or a ref read at call time.

import { useMemo } from "react";
import type { SessionFooter } from "../components/SessionFooter.tsx";
import type { PromptInputProps } from "../components/PromptInput.tsx";
import type { InputStore } from "../input-store.ts";
import type { LlmConfig } from "../../llm/index.ts";
import type { AcMode } from "../input-utils.ts";
import type { PromptQueue } from "../prompt-queue.ts";
import type { TuiState } from "../state.ts";
import type { CustomModelSetupState, ModelSetupState } from "../types.ts";

type FooterProps = React.ComponentProps<typeof SessionFooter>;

export type UseSessionFooterOptions = {
  state: TuiState;
  termWidth: number;
  termHeight: number;
  hasInputBorder: boolean;
  pendingTodoRunPlan: FooterProps["pendingTodoRunPlan"];

  // Prompt wiring.
  inputStore: InputStore;
  inputEpoch: number;
  inputHistory: PromptInputProps["inputHistory"];
  acMode: AcMode;
  modelSetup: ModelSetupState | undefined;
  customModelSetup: CustomModelSetupState | undefined;
  onChange: PromptInputProps["onChange"];
  onPasteImage: PromptInputProps["onPasteImage"];
  onTab: PromptInputProps["onTab"];
  onScrollContext: PromptInputProps["onScrollContext"];
  onSubmit: PromptInputProps["onSubmit"];
  placeholder: string;
  queuedCount: number;
  steerCount: number;
  steerDraft: (draft: string) => boolean;
  steering: () => readonly string[];

  /** True when an option-list question owns the keyboard. */
  questionOwnsKeyboard: boolean;
  bgPanelOpen: boolean;
  tasksPaneOpen: boolean;
  queuePopupOpen: boolean;
  dashboardOpen: boolean;
  themeDialogOpen: boolean;
  active: boolean;

  // Status bar.
  llm: LlmConfig;
  bgTaskCount: number;
  mcpStatus: string | undefined;
  goalStatus?: string;
  goalState?: import("../../goal/index.ts").GoalSnapshot | null;
  goalEnabled?: boolean;

  // Takeover panels.
  conversationId: string;
  subagentRegistry: FooterProps["panels"]["subagentRegistry"];
  getBgManager: () => FooterProps["panels"]["bgManager"];
  promptQueue: PromptQueue;
  wakeups: () => readonly string[];
  mcpDetails: FooterProps["panels"]["mcpDetails"];
  mcpDetailsScroll: number;
  onCloseTasksPane: () => void;
  onCloseBgPanel: () => void;
};

export function useSessionFooter(options: UseSessionFooterOptions): FooterProps {
  const o = options;

  return useMemo<FooterProps>(() => ({
    state: o.state,
    termWidth: o.termWidth,
    termHeight: o.termHeight,
    hasInputBorder: o.hasInputBorder,
    pendingTodoRunPlan: o.pendingTodoRunPlan,
    prompt: {
      inputStore: o.inputStore,
      inputEpoch: o.inputEpoch,
      inputHistory: o.inputHistory,
      disableArrowNavigation: Boolean(o.acMode),
      onChange: o.onChange,
      onPasteImage: o.onPasteImage,
      onTab: o.onTab,
      onScrollContext: o.onScrollContext,
      onControlKey: (_keyInput, key) => {
        if (o.state.busy && key.ctrl && key.return) {
          // Live store read: steer the current draft even though the top view
          // has not re-rendered since the last keystroke. Steering, not abort:
          // the running turn keeps its progress and sees this message at its
          // next checkpoint.
          return o.steerDraft(o.inputStore.get());
        }
        return false;
      },
      pasteEnabled: !o.state.pendingPermission && !o.state.pendingModeRequest && !o.questionOwnsKeyboard && !o.pendingTodoRunPlan,
      editable: !o.state.pendingPermission && !o.state.pendingModeRequest && !o.questionOwnsKeyboard && !o.pendingTodoRunPlan,
      focus: o.active
        && !o.state.pendingPermission
        && !o.state.pendingModeRequest
        && !o.questionOwnsKeyboard
        && !o.pendingTodoRunPlan
        && !o.bgPanelOpen
        && !o.tasksPaneOpen
        && !o.queuePopupOpen
        && !o.dashboardOpen
        && o.acMode !== "effort-picker"
        && !o.themeDialogOpen,
      mask: (o.acMode === "model-setup" && o.modelSetup?.field === "apiKey")
        || (o.acMode === "custom-model-setup" && o.customModelSetup?.field === "apiKey") ? "*" : undefined,
      // custom-model-setup masks its API-key field through the shared placeholder
      // below; the wizard overlay shows saved/set status, never the value.
      onSubmit: o.onSubmit,
      placeholder: o.placeholder,
      queuedCount: o.queuedCount,
      steerCount: o.steerCount,
      steerDraft: o.steerDraft,
    },
    status: {
      modelName: o.llm.displayName ?? o.state.modelName,
      contextWindow: o.llm.contextWindow,
      queuedCount: o.queuedCount,
      bgTaskCount: o.bgTaskCount,
      mcpStatus: o.mcpStatus,
      goalStatus: o.goalStatus,
      goalState: o.goalState,
      goalEnabled: o.goalEnabled,
      taskStartedAt: o.state.taskStartedAt,
      thinkingLevel: o.llm.thinkingLevel ?? (o.llm.reasoning ? "medium" : "off"),
      cacheReadTokens: o.state.cacheReadTokens,
      cacheWriteTokens: o.state.cacheWriteTokens,
    },
    panels: {
      tasksPaneOpen: o.tasksPaneOpen,
      sessionId: o.conversationId,
      subagentRegistry: o.subagentRegistry,
      bgManager: o.getBgManager(),
      queuePopup: {
        open: o.queuePopupOpen,
        queue: o.promptQueue,
        steering: o.steering,
        wakeups: o.wakeups,
      },
      mcpDetails: o.mcpDetails,
      mcpDetailsScroll: o.mcpDetailsScroll,
      bgPanelOpen: o.bgPanelOpen,
      onCloseTasksPane: o.onCloseTasksPane,
      onCloseBgPanel: o.onCloseBgPanel,
    },
  }), [
    o.state, o.termWidth, o.termHeight, o.hasInputBorder, o.pendingTodoRunPlan,
    o.inputStore, o.inputEpoch, o.inputHistory, o.acMode, o.modelSetup, o.customModelSetup, o.onChange,
    o.onPasteImage, o.onTab, o.onScrollContext, o.onSubmit, o.placeholder,
    o.queuedCount, o.steerCount, o.steerDraft, o.steering, o.questionOwnsKeyboard,
    o.bgPanelOpen, o.tasksPaneOpen, o.queuePopupOpen, o.dashboardOpen,
    o.themeDialogOpen, o.active, o.llm, o.bgTaskCount, o.mcpStatus, o.goalStatus,
    o.goalState, o.goalEnabled,
    o.conversationId, o.subagentRegistry, o.getBgManager, o.promptQueue, o.wakeups,
    o.mcpDetails, o.mcpDetailsScroll, o.onCloseTasksPane, o.onCloseBgPanel,
  ]);
}
