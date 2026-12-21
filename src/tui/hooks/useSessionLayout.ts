// Layout metrics for the Ink session view.
//
// Every vertical budget in the TUI (feed height, picker height, prompt rows)
// has to agree, otherwise the frame overflows and Ink clears the screen. This
// hook computes them from one set of inputs so a new panel only has to be
// added in one place.

import { useMemo, useSyncExternalStore } from "react";
import type { TuiState } from "../state.ts";
import type { AcMode } from "../input-utils.ts";
import type { CustomModelSetupState, ModelSetupState, ProfileListState } from "../types.ts";
import type { ModelPickerSection } from "../model-picker.ts";
import type { InputStore } from "../input-store.ts";
import { getMessageFeedHeight, getPickerLayout } from "../layout.ts";
import { getWelcomeHeaderHeight } from "../welcome-panel.ts";
import { getTodoPanelRows } from "../todo-format.ts";
import { terminalStringWidth } from "../terminal-width.ts";
import { estimatePromptInputRows } from "../components/PromptInput.tsx";
import { MODE_REQUEST_CARD_ROWS, PERMISSION_CARD_ROWS, planApprovalCardRows } from "../terminal-overlay-lines.ts";
import { customModelChoiceOptions } from "../features/model-profile/add-custom-model.ts";
import { askUserCardRows } from "../ask-user-card-metrics.ts";

/** No-op subscriber so a missing `inputStore` never re-subscribes. */
const STABLE_NO_SUBSCRIBE: (listener: () => void) => () => void = () => () => {};

export type SessionLayoutInput = {
  state: TuiState;
  acMode: AcMode;
  modelSetup: ModelSetupState | undefined;
  customModelSetup: CustomModelSetupState | undefined;
  modelPickerSection: ModelPickerSection;
  cmdCandidateCount: number;
  fileCandidateCount: number;
  modelCandidateCount: number;
  configuredModelCandidateCount: number;
  profileListState: ProfileListState | null;
  /**
   * External prompt store. When supplied, the hook re-renders the owning view
   * only when the prompt's physical row count changes (newline / wrap / resize),
   * never on a plain character — so the top level stays stable during typing.
   */
  inputStore?: InputStore;
  /**
   * Prompt text; used only when `inputStore` is not supplied (tests / headless
   * callers pass a stable snapshot).
   */
  input?: string;
  /** Pending `/tasks run` confirmation panel, when the user must decide. */
  pendingTodoRunPlan: boolean;
  queuedCount: number;
  foregroundCommandWaiting: boolean;
  sendableWaitWaiting: boolean;
  termWidth: number;
  termRows: number;
  /** Document layout renders no Header component. */
  isDocumentLayout: boolean;
  hasInputBorder: boolean;
};

export type SessionLayout = {
  showWelcome: boolean;
  promptPlaceholder: string;
  promptWidth: number;
  promptRows: number;
  todoRows: number;
  permissionRows: number;
  planApprovalRows: number;
  pickerLayout: ReturnType<typeof getPickerLayout>;
  feedHeight: number;
};

/**
 * Placeholder text for the prompt row. Busy and picker states take precedence
 * over the idle hint because they explain what Enter will do right now.
 */
function resolvePromptPlaceholder(input: Pick<SessionLayoutInput,
  "state" | "acMode" | "modelSetup" | "customModelSetup" | "queuedCount" | "foregroundCommandWaiting" | "sendableWaitWaiting"
>): string {
  const { state, acMode, modelSetup, customModelSetup, queuedCount, foregroundCommandWaiting, sendableWaitWaiting } = input;
  if (state.busy && queuedCount > 0) return "Working; Enter sends the next queued message";
  if (state.busy && (foregroundCommandWaiting || sendableWaitWaiting)) return "Waiting; Enter sends now · Ctrl+Enter steers";
  if (state.busy) return "Working; Enter queues · Ctrl+Enter steers";
  if (acMode === "model-picker") return "Search models";
  if (acMode === "model-setup" && modelSetup?.field === "baseUrl") return "Enter Base URL";
  if (acMode === "model-setup" && modelSetup?.field === "deleteConfirm") return "y to delete this model, n to cancel";
  if (acMode === "model-setup" && modelSetup?.field === "protocol") return "Request/response format: ↑↓ choose Model default, Chat Completions, Responses, or Messages; Enter confirm";
  if (acMode === "model-setup") return "Enter API key (or leave blank to use an environment variable)";
  if (acMode === "profile-name") return "Enter a profile name (for example coding-fast)";
  if (acMode === "custom-model-setup") {
    if (customModelSetup?.field === "provider") return "Enter a provider id (for example my-gateway)";
    if (customModelSetup?.field === "baseUrl") return "Enter Base URL";
    if (customModelSetup?.field === "apiKey") return "Enter API key";
    if (customModelSetup?.field === "protocol") return "Default request/response format: ↑↓ Chat Completions, Responses, or Messages, Enter confirm";
    if (customModelSetup?.field === "modelId") return "Enter model id (optional; Enter discovers models from /models)";
    if (customModelSetup?.field === "reasoning") return "Reasoning? ↑↓ No/Yes, Enter confirm (or type no/yes/all/list)";
    if (customModelSetup?.field === "displayName") return "Enter a custom model name (optional; Enter keeps the provider id)";
    if (customModelSetup?.field === "thinkingLevel") {
      const levels = customModelSetup?.reasoningLevels?.length ? customModelSetup.reasoningLevels : "minimal, low, medium, high";
      return `Default thinking level: ↑↓ off or ${levels}, Enter confirm`;
    }
  }
  if (acMode === "profile-list") return "↑↓ select profile, Enter activate";
  return "Message, /command, or @file reference";
}

/** Rows the open picker wants, capped per mode so it never eats the feed. */
function resolveRequestedPickerItems(input: Pick<SessionLayoutInput,
  "acMode" | "cmdCandidateCount" | "fileCandidateCount" | "modelCandidateCount"
  | "configuredModelCandidateCount" | "modelPickerSection" | "profileListState"
  | "customModelSetup"
>): number {
  const { acMode, cmdCandidateCount, fileCandidateCount, modelCandidateCount, configuredModelCandidateCount, modelPickerSection, profileListState, customModelSetup } = input;
  if (acMode === "command") return Math.min(6, cmdCandidateCount);
  if (acMode === "file") return Math.min(8, fileCandidateCount);
  if (acMode === "model" || acMode === "model-picker") {
    return Math.min(12, modelPickerSection === "configured" ? configuredModelCandidateCount : modelCandidateCount);
  }
  if (acMode === "profile-list") return Math.min(10, profileListState?.profiles.length ?? 0);
  // Wizard choice fields (protocol, reasoning, thinking level) show their
  // full option list; text fields reserve the small default.
  if (acMode === "custom-model-setup") {
    return customModelSetup ? customModelChoiceOptions(customModelSetup).length : 0;
  }
  return acMode ? 4 : 0;
}

export function useSessionLayout(input: SessionLayoutInput): SessionLayout {
  const {
    state,
    acMode,
    input: promptInputProp,
    inputStore,
    pendingTodoRunPlan,
    queuedCount,
    foregroundCommandWaiting,
    sendableWaitWaiting,
    modelSetup,
    modelPickerSection,
    customModelSetup,
    cmdCandidateCount,
    fileCandidateCount,
    modelCandidateCount,
    configuredModelCandidateCount,
    profileListState,
    termWidth,
    termRows,
    isDocumentLayout,
    hasInputBorder,
  } = input;

  const promptPlaceholder = resolvePromptPlaceholder({
    state, acMode, modelSetup, customModelSetup, queuedCount, foregroundCommandWaiting, sendableWaitWaiting,
  });
  const promptWidth = Math.max(
    1,
    termWidth - 4 - (hasInputBorder ? 2 : 0)
      - (state.busy && queuedCount > 0 ? terminalStringWidth(`Queue ${queuedCount}`) : 0),
  );

  // Re-budget the feed only when the prompt's physical row count changes
  // (newline / wrap / resize / queue-badge). The snapshot is an INT, so a plain
  // character that keeps the row count identical never re-renders the owning
  // view; the live text is read from the external store on each notification.
  const promptRows = useSyncExternalStore(
    inputStore ? inputStore.subscribe : STABLE_NO_SUBSCRIBE,
    () => estimatePromptInputRows(
      inputStore ? inputStore.get() : (promptInputProp ?? ""),
      promptWidth,
      promptPlaceholder,
    ),
    () => estimatePromptInputRows(
      promptInputProp ?? "",
      promptWidth,
      promptPlaceholder,
    ),
  );

  return useMemo(() => {
    // While a picker overlay is open the welcome panel yields its rows so the
    // picker, prompt, and status chrome all stay visible.
    const showWelcome = state.messages.length === 0 && !state.busy && !state.pendingPermission && !state.pendingModeRequest && !state.pendingQuestion && !acMode;
    const todoRows = getTodoPanelRows(
      { plan: state.todoPlan, todos: state.todoItems },
      state.todoViewMode,
    );
    // Approval chrome: the permission card / plan approval bar render between
    // the feed and the input row; reserve their rows in every height budget.
    // The constants come from the renderers themselves — reserving 4 rows for a
    // 6-row card made the frame overflow (and Ink clears the screen on overflow).
    const permissionRows = (state.pendingPermission ? PERMISSION_CARD_ROWS : 0)
      + (state.pendingModeRequest ? MODE_REQUEST_CARD_ROWS : 0)
      + askUserCardRows(state.pendingQuestion)
      + (pendingTodoRunPlan ? 5 : 0);
    // The plan approval card is variable (11-12 rows): reserve what it renders.
    const planApprovalRows = planApprovalCardRows(
      state.phase === "review" ? state.currentPlan : undefined,
    );
    const headerRows = showWelcome ? getWelcomeHeaderHeight(termWidth, true) : undefined;
    const pickerLayout = getPickerLayout({
      termRows,
      requestedItems: resolveRequestedPickerItems({
        acMode, cmdCandidateCount, fileCandidateCount, modelCandidateCount,
        configuredModelCandidateCount, modelPickerSection, profileListState,
        customModelSetup,
      }),
      inputRows: promptRows,
      hasHeader: !isDocumentLayout,
      ...(headerRows !== undefined ? { headerRows } : {}),
      hasPendingImages: state.pendingImages.length > 0,
      todoRows,
      extraRows: acMode === "model-picker" ? 4 : acMode === "model" || acMode === "file" ? 3 : 2,
      permissionRows,
      planApprovalRows,
      hasInputBorder,
    });
    const feedHeight = getMessageFeedHeight({
      termRows,
      inputRows: promptRows,
      hasHeader: !isDocumentLayout,
      ...(headerRows !== undefined ? { headerRows } : {}),
      hasPendingImages: state.pendingImages.length > 0,
      todoRows,
      pickerRows: pickerLayout.totalRows,
      permissionRows,
      planApprovalRows,
      hasInputBorder,
    });

    return {
      showWelcome,
      promptPlaceholder,
      promptWidth,
      promptRows,
      todoRows,
      permissionRows,
      planApprovalRows,
      pickerLayout,
      feedHeight,
    };
    // Primitive deps only: `promptRows` is the subscribed int snapshot (it
    // changes only when the prompt's physical row count changes), so a plain
    // keystroke does not re-budget the feed. `state` already covers the busy
    // flag and the queue-badge width used above.
  }, [
    state,
    acMode,
    modelSetup,
    customModelSetup,
    modelPickerSection,
    cmdCandidateCount,
    fileCandidateCount,
    modelCandidateCount,
    configuredModelCandidateCount,
    profileListState,
    promptRows,
    promptPlaceholder,
    promptWidth,
    pendingTodoRunPlan,
    queuedCount,
    foregroundCommandWaiting,
    sendableWaitWaiting,
    termWidth,
    termRows,
    isDocumentLayout,
    hasInputBorder,
  ]);
}
