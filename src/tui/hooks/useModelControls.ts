import { useCallback, useMemo, useState, type Dispatch, type MutableRefObject } from "react";
import {
  activateSavedModelProfile,
  commitModelSetup,
  openProfileList,
  startModelSetup,
} from "../profile-manager.ts";
import { selectModel, type ModelSelectOptions } from "../model-switcher.ts";
import {
  cycleThinkingLevel,
  getThinkingLevelChoices,
  getThinkingLevelChoicesForModel,
  thinkingLevelToDisplay,
  withThinkingLevel,
} from "../../think-intensity.ts";
import type { ModelThinkingLevel } from "../../pi-ai/types.ts";
import type { LlmConfig, ModelSwitchOverrides } from "../../llm/index.ts";
import type { AgentMessage } from "../../types.ts";
import type { TuiAction, TuiState } from "../state.ts";
import type { ModelSetupState, PendingProfileSetup, ProfileListState } from "../types.ts";
import type { AcMode } from "../input-utils.ts";

export type UseModelControlsOptions = {
  state: TuiState;
  llm: LlmConfig;
  llmRef: MutableRefObject<LlmConfig>;
  historyRef: MutableRefObject<AgentMessage[]>;
  dispatch: Dispatch<TuiAction>;
  setLlm: (config: LlmConfig) => void;
  setInput: (value: string) => void;
  setAcMode: (mode: AcMode) => void;
  setAcIndex: (index: number) => void;
  setModelSetup: (state: ModelSetupState | undefined) => void;
  setProfileListState: (state: ProfileListState | null) => void;
  localRoleLlmConfigsRef: MutableRefObject<Record<string, LlmConfig>>;
  submitRef: MutableRefObject<(text: string) => Promise<void>>;
  modelSetup: ModelSetupState | undefined;
  acMode: AcMode;
  openModelPicker: () => void;
  clearAc: () => void;
  persistSessionSnapshot: (messages: AgentMessage[], config?: LlmConfig) => Promise<void>;
};

/** The `ProfileSetupDeps`-shaped wiring every profile flow shares. */
type ProfileWiring = Parameters<typeof openProfileList>[0];

/**
 * Model selection, saved-profile setup, and reasoning-effort controls.
 *
 * The profile flows all take the same dependency bag; building it once per
 * render (memoized on the values that actually change) keeps the returned
 * callbacks identity-stable instead of churning on every keystroke.
 */
export function useModelControls(options: UseModelControlsOptions) {
  const {
    state, llm, llmRef, historyRef, dispatch, setLlm, setInput, setAcMode,
    setAcIndex, setModelSetup, setProfileListState, modelSetup, acMode,
    openModelPicker, clearAc, persistSessionSnapshot, localRoleLlmConfigsRef, submitRef,
  } = options;

  const wiring = useMemo<ProfileWiring>(() => ({
    llm,
    setLlm,
    setModelSetup,
    setAcMode,
    setInput,
    setAcIndex,
    setProfileListState,
    dispatch,
    historyRef,
    onRoleConfigured: (role, config) => {
      localRoleLlmConfigsRef.current = { ...localRoleLlmConfigsRef.current, [role]: config };
    },
    submitSpecdev: () => {
      void submitRef.current("/specdev-confirm model").catch(() => undefined);
    },
    persistSession: persistSessionSnapshot,
  }), [
    llm, setLlm, setModelSetup, setAcMode, setInput, setAcIndex,
    setProfileListState, dispatch, historyRef, persistSessionSnapshot,
    localRoleLlmConfigsRef, submitRef,
  ]);

  const reportActivationFailure = useCallback((error: unknown) => {
    dispatch({
      type: "ADD_NOTICE",
      title: "Model profile activation failed",
      text: error instanceof Error ? error.message : String(error),
    });
  }, [dispatch]);

  const selectModelRef = useCallback((reference: string, overrides: ModelSwitchOverrides = {}, selectOptions?: ModelSelectOptions) => {
    return selectModel(reference, overrides, {
      openModelPicker,
      openProfileList: (profileNames) => {
        void openProfileList(wiring, profileNames);
      },
      activateSavedProfile: (profileName) => {
        void activateSavedModelProfile(profileName, wiring).catch(reportActivationFailure);
      },
      commitModelSetup: (setup, apiKey) => commitModelSetup(setup, apiKey, wiring),
      startModelSetup: (model, modelOverrides, formOptions) =>
        startModelSetup(model, modelOverrides, wiring, formOptions),
    }, selectOptions);
  }, [wiring, openModelPicker, reportActivationFailure]);

  const openProfileListRef = useCallback(async (profileNames?: string[]) => {
    return openProfileList(wiring, profileNames);
  }, [wiring]);

  // Awaitable so callers (e.g. the add-custom-model save chain) can reopen
  // the picker in the Configured models section only after activation has
  // finished clearing the overlay state.
  const activateConfiguredProfileRef = useCallback(async (
    profileName: string,
    afterActivation?: () => void,
  ) => {
    await activateSavedModelProfile(profileName, wiring, afterActivation).catch(reportActivationFailure);
  }, [wiring, reportActivationFailure]);

  // Match Codex's direct effort controls: the active model stays fixed and
  // only the next supported reasoning level is applied for subsequent turns.
  const adjustThinkingLevel = useCallback((direction: "increase" | "decrease", wrap = false) => {
    if (state.busy || state.pendingPermission) return;
    const current = llmRef.current;
    const nextLevel = cycleThinkingLevel(current, direction, { wrap });
    const next = withThinkingLevel(current, nextLevel);
    llmRef.current = next;
    setLlm(next);
    dispatch({ type: "SET_STATUS", status: `Thinking level: ${thinkingLevelToDisplay(nextLevel)}` });
  }, [state.busy, state.pendingPermission, llmRef, setLlm, dispatch]);

  // ── Antigravity-style Effort slider (/effort) ────────────────────────────
  // Levels reflect the model being configured during /model setup; otherwise
  // the active model. An empty choices list falls back to ["medium"] upstream.
  const effortLevels = useMemo(() => {
    if (acMode === "effort-picker" && modelSetup?.field === "effort") {
      return getThinkingLevelChoicesForModel(modelSetup.model);
    }
    return getThinkingLevelChoices(llmRef.current);
  }, [acMode, modelSetup, llmRef]);

  const [effortPreviewLevel, setEffortPreviewLevel] = useState<ModelThinkingLevel | undefined>(undefined);
  const effortSelectedIndex = useMemo(() => {
    const current = llmRef.current.thinkingLevel ?? (llmRef.current.reasoning ? "medium" : "off");
    const idx = effortLevels.indexOf(current);
    return idx >= 0 ? idx : Math.max(0, effortLevels.length - 1);
  }, [effortLevels, llmRef]);

  const openEffortPicker = useCallback(() => {
    setEffortPreviewLevel(undefined);
    clearAc();
    setAcMode("effort-picker");
  }, [clearAc, setAcMode]);

  const handleEffortPreview = useCallback((level: ModelThinkingLevel) => {
    setEffortPreviewLevel(level);
  }, []);

  const handleEffortConfirm = useCallback((level: ModelThinkingLevel) => {
    // Inside the /model setup flow: apply the chosen level, then finish the
    // pending Base URL / API key setup with that level baked into the profile.
    if (modelSetup?.field === "effort") {
      setEffortPreviewLevel(undefined);
      setAcMode("model-setup");
      void commitModelSetup(modelSetup, modelSetup.apiKey, wiring, { thinkingLevel: level });
      return;
    }
    const next = withThinkingLevel(llmRef.current, level);
    llmRef.current = next;
    setLlm(next);
    dispatch({ type: "SET_STATUS", status: `Thinking level: ${thinkingLevelToDisplay(level)}` });
    setEffortPreviewLevel(undefined);
    setAcMode(null);
  }, [modelSetup, wiring, llmRef, setLlm, dispatch, setAcMode]);

  const handleEffortCancel = useCallback(() => {
    // Inside the /model setup flow: Esc skips level selection and finishes the
    // setup unchanged (model default thinking level applies).
    if (modelSetup?.field === "effort") {
      setEffortPreviewLevel(undefined);
      setAcMode("model-setup");
      void commitModelSetup(modelSetup, modelSetup.apiKey, wiring);
      return;
    }
    setEffortPreviewLevel(undefined);
    setAcMode(null);
  }, [modelSetup, wiring, setAcMode]);

  return {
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
  };
}

/** Re-exported so callers keep importing the profile state types from here. */
export type { ModelSetupState, PendingProfileSetup, ProfileListState };
