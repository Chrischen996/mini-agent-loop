import { useInput, type Key } from "ink";
import { useRef } from "react";
import { resolvePendingPermissionDecision } from "../pending-permission.ts";
import { resolveModeRequestDecision } from "../mode-request.ts";
import { resolveQuestionKey } from "./question-key.ts";
import type { QuestionDecision } from "./usePendingQuestion.ts";
import { nextPermissionMode, switchPermissionMode } from "../permission-utils.ts";
import { kittyScrollAction } from "../kitty-scroll.ts";
import { applyPermissionModePrompt } from "../../loop.ts";
import type { Dispatch } from "react";
import type { TuiAction } from "../state.ts";
import type { PermissionDecision, PermissionManager } from "../../permissions.ts";
import type { CustomModelSetupState, ModelSetupState } from "../types.ts";
import { customModelChoiceOptions } from "../features/model-profile/add-custom-model.ts";
import { MODEL_PROTOCOL_CHOICES } from "../model-protocol-choices.ts";

export type { QuestionDecision } from "./usePendingQuestion.ts";

export type UseKeyboardHandlerDeps = {
  exit: () => void;
  abortRef: React.MutableRefObject<AbortController>;
  copyResolvedText: (target?: import("../copy-text.ts").CopyTarget) => Promise<void>;
  pasteImage: () => Promise<boolean>;
  getPermissionManager: () => PermissionManager;
  historyRef: React.MutableRefObject<import("../../types.ts").AgentMessage[]>;
  adjustThinkingLevel: (direction: "increase" | "decrease", wrap?: boolean) => void;
  resolvePendingPermission: (decision: PermissionDecision) => boolean;
  /** Apply or dismiss the model's pending permission-mode request. */
  resolveModeRequest?: (decision: "switch" | "dismiss") => void;
  /** Answer, move the cursor in, or dismiss the model's pending question. */
  resolveQuestion?: (decision: QuestionDecision) => void;
  dispatch: Dispatch<TuiAction>;
  scrollBy?: (delta: number) => void;
  jumpToBottom?: () => void;
  /** Ctrl+L: clear the visible screen, keep the native scrollback, repaint the frame. */
  clearScreen?: () => void;
  acMode: string | null;
  state: { busy: boolean; pendingPermission?: unknown; pendingModeRequest?: unknown; pendingQuestion?: { options?: string[]; cursor: number; workflow?: "specdev-clarification" }; phase: string; currentPlan?: { id: string } };
  feedHeight: number;
  handleAutocompleteKey: (key: import("ink").Key & { ch?: string }) => boolean;
  /** Custom-model wizard state; its choice fields (protocol, reasoning, thinking level) show a picker. */
  customModelSetup?: CustomModelSetupState;
  /** Move the highlighted row of the wizard's current choice picker (↑↓). */
  onMoveCustomModelChoice?: (delta: number) => void;
  /** Ctrl+A in the model picker: open the Add custom model wizard. */
  startAddCustomModel?: () => void;
  /** Esc in the custom-model wizard: abort discovery/save and return to the picker. */
  cancelAddCustomModel?: () => void;
  modelSetup?: ModelSetupState;
  onMoveModelProtocol?: (delta: number) => void;
  suppressInputEchoRef: React.MutableRefObject<boolean>;
  pendingPermissionRef: React.MutableRefObject<boolean>;
  /** Background live-panel open/close; Esc closes the panel before other work. */
  bgPanelOpen?: boolean;
  onCloseBgPanel?: () => void;
  /** Per-session tasks-pane open/close; Esc closes the pane before other work. */
  tasksPaneOpen?: boolean;
  onCloseTasksPane?: () => void;
  /** MCP detail overlay owns Esc before generation cancellation. */
  mcpDetailsOpen?: boolean;
  onCloseMcpDetails?: () => void;
  /** Scroll an open MCP details view; positive delta moves toward earlier lines. */
  scrollMcpDetails?: (delta: number) => void;
  backgroundForegroundTask?: () => Promise<string | undefined>;
  dashboardOpen?: boolean;
  onCloseDashboard?: () => void;
  onOpenDashboard?: () => void;
  /** Ctrl+O queue popup: while open it owns Esc and swallows other keys. */
  queuePopupOpen?: boolean;
  onToggleQueuePopup?: () => void;
  isActive?: boolean;
};

export function useKeyboardHandler(deps: UseKeyboardHandlerDeps): void {
  const {
    exit, abortRef, copyResolvedText, pasteImage, getPermissionManager, historyRef,
    adjustThinkingLevel, resolvePendingPermission, resolveModeRequest, resolveQuestion, dispatch, scrollBy, jumpToBottom, clearScreen,
    acMode, state, feedHeight, handleAutocompleteKey,
    customModelSetup, onMoveCustomModelChoice, startAddCustomModel, cancelAddCustomModel,
    modelSetup, onMoveModelProtocol,
    suppressInputEchoRef, pendingPermissionRef, bgPanelOpen, onCloseBgPanel,
    backgroundForegroundTask,
    tasksPaneOpen, onCloseTasksPane, mcpDetailsOpen, onCloseMcpDetails, scrollMcpDetails,
    dashboardOpen, onCloseDashboard, onOpenDashboard, queuePopupOpen, onToggleQueuePopup, isActive = true,
  } = deps;
  const requestScroll = scrollBy ?? ((delta: number) => dispatch({ type: "SCROLL_BY", delta }));
  // Ink re-registers the useInput listener in a passive effect, so a key that
  // arrives in the same tick as a wizard step transition would still run the
  // previous render's closure. Read the wizard state through a ref updated on
  // every render so ↑↓ always sees the field that is on screen.
  const wizardRef = useRef<{
    acMode: string | null;
    setup: CustomModelSetupState | undefined;
    move?: (delta: number) => void;
    cancel?: () => void;
    modelSetup?: ModelSetupState;
    moveProtocol?: (delta: number) => void;
  }>({
    acMode,
    setup: customModelSetup,
    move: onMoveCustomModelChoice,
    cancel: cancelAddCustomModel,
    modelSetup,
    moveProtocol: onMoveModelProtocol,
  });
  wizardRef.current = {
    acMode,
    setup: customModelSetup,
    move: onMoveCustomModelChoice,
    cancel: cancelAddCustomModel,
    modelSetup,
    moveProtocol: onMoveModelProtocol,
  };

  useInput((_ch: string, key: Key) => {
    // Ctrl+C: abort and exit
    if (key.ctrl && (_ch === "c" || _ch === "C")) {
      abortRef.current.abort();
      exit();
      return;
    }

    // Ctrl+O: toggle the queue popup. While open, only Ctrl+O/Esc act here; the
    // popup's own input handler takes ↑↓ and `d`.
    if (key.ctrl && (_ch === "o" || _ch === "O") || _ch === "\u000f") {
      suppressInputEchoRef.current = true;
      onToggleQueuePopup?.();
      return;
    }
    if (queuePopupOpen) {
      if (key.escape) onToggleQueuePopup?.();
      return;
    }

    // ESC: close the background live panel (it disables the prompt input)
    if (key.escape && bgPanelOpen) {
      onCloseBgPanel?.();
      return;
    }
    // ESC: close the per-session tasks pane (it disables the prompt input)
    if (key.escape && tasksPaneOpen) {
      onCloseTasksPane?.();
      return;
    }
    if (key.escape && dashboardOpen) {
      onCloseDashboard?.();
      return;
    }
    if (mcpDetailsOpen) {
      // The details panel is passive: it only claims Esc (close) and the page
      // keys (scroll). Everything else keeps flowing to the prompt so the user
      // can type the next command without dismissing the panel first.
      if (key.escape) {
        onCloseMcpDetails?.();
        return;
      }
      if (key.pageUp) {
        scrollMcpDetails?.(Math.max(1, feedHeight - 4));
        return;
      }
      if (key.pageDown) {
        scrollMcpDetails?.(-Math.max(1, feedHeight - 4));
        return;
      }
    }

    // Ctrl+\\: open the live agent dashboard.
    if (!dashboardOpen && !acMode && ((key.ctrl && _ch === "\\") || _ch === "\u001c")) {
      suppressInputEchoRef.current = true;
      onOpenDashboard?.();
      return;
    }

    // ESC: cancel current LLM generation
    if (key.escape && state.busy && !acMode) {
      abortRef.current.abort();
      abortRef.current = new AbortController();
      dispatch({ type: "CANCEL_GENERATION" });
      return;
    }

    // Ctrl+Y: copy resolved text
    if (!acMode && key.ctrl && (_ch === "y" || _ch === "Y" || _ch === "\u0019")) {
      suppressInputEchoRef.current = true;
      void copyResolvedText("auto");
      return;
    }

    // Ctrl+Shift+C: copy focused message to clipboard (iTerm2-compatible)
    if (!acMode && key.ctrl && key.shift && (_ch === "c" || _ch === "C" || _ch === "\u0003")) {
      suppressInputEchoRef.current = true;
      void copyResolvedText("auto");
      return;
    }

    // Ctrl+V: paste image from clipboard
    if (!acMode && key.ctrl && (_ch === "v" || _ch === "V" || _ch === "\u0016")) {
      suppressInputEchoRef.current = true;
      void pasteImage();
      return;
    }

    // Shift+Tab: cycle permission mode
    if (key.shift && key.tab) {
      suppressInputEchoRef.current = true;
      const permissionManager = getPermissionManager();
      const next = nextPermissionMode(permissionManager.getMode());
      switchPermissionMode(permissionManager, next);
      // Always sync React state so the StatusBar reflects the new mode.
      dispatch({ type: "SET_PERMISSION_MODE", mode: next });
      // An explicit manual switch answers any pending model request.
      dispatch({ type: "CLEAR_MODE_REQUEST" });
      if (historyRef?.current && historyRef.current.length > 0) {
        applyPermissionModePrompt(historyRef.current, next);
      }
      return;
    }

    // Pending permission handling
    if (state.pendingPermission) {
      pendingPermissionRef.current = true;
      const decision = resolvePendingPermissionDecision(_ch, key);
      if (decision) {
        resolvePendingPermission(decision);
        return;
      }
      return;
    }
    pendingPermissionRef.current = false;

    // Model-initiated permission-mode request: A switches, D/Enter/Esc keeps
    // the current mode. This sits before the plan-approval shortcuts so the
    // same "A" key cannot be mistaken for approving a plan.
    if (state.pendingModeRequest) {
      const decision = resolveModeRequestDecision(_ch, key);
      if (decision) {
        suppressInputEchoRef.current = true;
        resolveModeRequest?.(decision);
        return;
      }
      return;
    }

    // Model question: the pure `resolveQuestionKey` mapping decides whether the
    // key becomes a decision, is swallowed by the option list, or passes to
    // the prompt (free-form questions need normal typing to reach the input).
    if (state.pendingQuestion && !acMode) {
      const outcome = resolveQuestionKey(_ch, key, state.pendingQuestion);
      if (outcome.kind === "decision") {
        suppressInputEchoRef.current = true;
        resolveQuestion?.(outcome.decision);
        return;
      }
      if (outcome.kind === "swallow") {
        suppressInputEchoRef.current = true;
        return;
      }
    }

    // Plan approval shortcuts
    if (!acMode && !state.busy && state.phase === "review" && state.currentPlan && !mcpDetailsOpen) {
      if (_ch === "a" || _ch === "A") {
        suppressInputEchoRef.current = true;
        dispatch({ type: "APPROVE_PLAN", planId: state.currentPlan.id });
        return;
      }
      if (_ch === "r" || _ch === "R") {
        suppressInputEchoRef.current = true;
        dispatch({ type: "REJECT_PLAN", planId: state.currentPlan.id });
        return;
      }
    }

    // Codex-compatible effort shortcuts
    if (!acMode && !state.busy) {
      if (key.shift && key.upArrow) {
        suppressInputEchoRef.current = true;
        adjustThinkingLevel("increase");
        return;
      }
      if (key.shift && key.downArrow) {
        suppressInputEchoRef.current = true;
        adjustThinkingLevel("decrease");
        return;
      }
      if (key.meta && (_ch === "." || _ch === ",") && !key.ctrl) {
        suppressInputEchoRef.current = true;
        adjustThinkingLevel(_ch === "." ? "increase" : "decrease");
        return;
      }
      if (key.ctrl && (_ch === "r" || _ch === "R" || _ch === "\u0012")) {
        suppressInputEchoRef.current = true;
        adjustThinkingLevel("increase", true);
        return;
      }
    }

    // Ctrl+T: cycle thinking mode
    if (key.ctrl && (_ch === "t" || _ch === "T" || _ch === "\u0014")) {
      suppressInputEchoRef.current = true;
      dispatch({ type: "TOGGLE_THINKING_MODE" });
      return;
    }

    // Alt+T: toggle message thinking
    if (key.meta && (_ch === "t" || _ch === "T") && !key.ctrl) {
      suppressInputEchoRef.current = true;
      dispatch({ type: "TOGGLE_MESSAGE_THINKING" });
      return;
    }

    // Alt+↑/↓: move focus among reasoning messages
    if (!acMode && key.meta && key.upArrow) {
      dispatch({ type: "FOCUS_NEXT_REASONING", direction: -1 });
      return;
    }
    if (!acMode && key.meta && key.downArrow) {
      dispatch({ type: "FOCUS_NEXT_REASONING", direction: 1 });
      return;
    }

    // Scrolling
    if (!acMode && !dashboardOpen) {
      // Ctrl+L clears the visible screen like the released TUIs: the sealed
      // transcript stays reachable in the terminal's native scrollback and
      // the dynamic frame is repainted fresh. Raw terminals deliver the form
      // feed byte; Ink surfaces `ctrl` + letter for the rest.
      if ((key.ctrl && (_ch === "l" || _ch === "L")) || _ch === "\u000c") {
        suppressInputEchoRef.current = true;
        clearScreen?.();
        return;
      }
      if (key.pageUp) {
        requestScroll(Math.max(1, feedHeight - 2));
        return;
      }
      if (key.pageDown) {
        requestScroll(-Math.max(1, feedHeight - 2));
        return;
      }
      if (key.ctrl && key.upArrow) {
        requestScroll(1);
        return;
      }
      if (key.ctrl && key.downArrow) {
        requestScroll(-1);
        return;
      }
      if (key.ctrl && (_ch === "g" || _ch === "G")) {
        suppressInputEchoRef.current = true;
        if (state.busy && backgroundForegroundTask) {
          const scrollToBottom = () => {
            if (jumpToBottom) jumpToBottom();
            else dispatch({ type: "SCROLL_TO_BOTTOM" });
          };
          void backgroundForegroundTask().then((taskId) => {
            if (taskId) {
              dispatch({
                type: "ADD_NOTICE",
                title: "Background task",
                text: `Command moved to background: ${taskId}`,
              });
            } else {
              scrollToBottom();
            }
          }).catch(scrollToBottom);
          return;
        }
        if (jumpToBottom) jumpToBottom();
        else dispatch({ type: "SCROLL_TO_BOTTOM" });
        return;
      }
      // Kitty keyboard protocol terminals report function/modified keys as
      // `ESC [ <keycode>[;<mods>]u` (Ink delivers them ESC-stripped). Map the
      // scroll keys so PgUp/PgDn, Ctrl+Up/Down and Ctrl+G keep working there.
      // Kitty keycodes: Page up = 9, Page down = 10, Up = 12, Down = 14, 'g' = 103;
      // Kitty encodes modifiers as 1 + the bitmask (shift = 1, ctrl = 4).
      const action = kittyScrollAction(_ch, feedHeight);
      if (action) {
        if (action.type === "SCROLL_TO_BOTTOM") {
          suppressInputEchoRef.current = true;
          if (jumpToBottom) jumpToBottom();
          else dispatch(action);
        } else {
          requestScroll(action.delta);
        }
        return;
      }
    }

    // Custom-model wizard choice fields (protocol, reasoning, thinking
    // level) render a picker: ↑↓ move the highlight. Enter falls through to
    // the prompt submit path, which accepts the highlighted option when the
    // input is empty (or the typed free-form answer when it is not).
    const wizard = wizardRef.current;
    if (wizard.acMode === "custom-model-setup" && wizard.setup && key.escape && wizard.cancel) {
      suppressInputEchoRef.current = true;
      wizard.cancel();
      return;
    }
    if (
      (wizard.acMode === "model" || wizard.acMode === "model-picker")
      && key.ctrl
      && (_ch === "\u0001" || _ch.toLowerCase() === "a")
      && startAddCustomModel
    ) {
      suppressInputEchoRef.current = true;
      startAddCustomModel();
      return;
    }
    if (wizard.acMode === "custom-model-setup" && wizard.setup && (key.upArrow || key.downArrow)) {
      if (customModelChoiceOptions(wizard.setup).length > 0) {
        wizard.move?.(key.upArrow ? -1 : 1);
        return;
      }
    }
    if (wizard.acMode === "model-setup" && wizard.modelSetup?.field === "protocol" && (key.upArrow || key.downArrow)) {
      if (MODEL_PROTOCOL_CHOICES.length > 0) {
        wizard.moveProtocol?.(key.upArrow ? -1 : 1);
        return;
      }
    }

    if (handleAutocompleteKey({ ...key, ch: _ch })) return;
  }, { isActive });
}
