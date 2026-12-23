// Profile and model-setup form submission for the TUI session view.
//
// These are the prompt-driven form steps of `/model`: the saved-profile name
// step, the profile list's Enter-to-activate, and the Base URL → API key →
// Effort setup flow (including its delete-confirmation sub-state). They all
// consume the submitted text as form input rather than as a prompt, so they
// live together and run before the slash-command cascade.
//
// Contract: `handleProfileSubmit` returns `{ handled: true }` when the text was
// consumed by a form step. `handled: false` means "not in a form" and the
// caller continues with command routing.

import type { Dispatch, MutableRefObject } from "react";
import { adaptHistoryForModel } from "../../message-adapter.ts";
import { activateProfile, saveProfile } from "../../profile-store.ts";
import { loadLlmConfigFromEnv, type LlmConfig } from "../../llm/index.ts";
import type { AgentMessage } from "../../types.ts";
import { deleteConfiguredModelProfile, resolveModelDeleteConfirmation } from "../profile-manager.ts";
import type { TuiAction } from "../state.ts";
import type { AcMode } from "../input-utils.ts";
import type { ModelSetupState, PendingProfileSetup, ProfileListState } from "../types.ts";
import { MODEL_PROTOCOL_CHOICES, parseModelProtocol } from "../model-protocol-choices.ts";

export type ProfileSubmitDeps = {
  trimmed: string;
  /** Read at submit time; `handleSubmit` omits acMode from its deps. */
  acMode: AcMode;
  acModeRef: MutableRefObject<AcMode>;
  modelSetupRef: MutableRefObject<ModelSetupState | undefined>;
  pendingProfileSetup: PendingProfileSetup | null;
  profileListState: ProfileListState | null;
  llm: LlmConfig;
  llmRef: MutableRefObject<LlmConfig>;
  historyRef: MutableRefObject<AgentMessage[]>;
  dispatch: Dispatch<TuiAction>;
  setLlm: (config: LlmConfig) => void;
  setInput: (value: string) => void;
  setAcMode: (mode: AcMode) => void;
  setModelSetup: (state: ModelSetupState | undefined) => void;
  setPendingProfileSetup: (state: PendingProfileSetup | null) => void;
  clearAc: () => void;
  persistSessionSnapshot: (messages: AgentMessage[], config?: LlmConfig) => Promise<void>;
};

export type ProfileSubmitResult = { handled: true } | { handled: false };

const HANDLED: ProfileSubmitResult = { handled: true };
const NOT_A_FORM: ProfileSubmitResult = { handled: false };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function handleProfileSubmit(deps: ProfileSubmitDeps): Promise<ProfileSubmitResult> {
  const {
    trimmed, acMode, acModeRef, modelSetupRef, pendingProfileSetup, profileListState,
    llm, llmRef, historyRef, dispatch, setLlm, setInput, setAcMode, setModelSetup,
    setPendingProfileSetup, clearAc, persistSessionSnapshot,
  } = deps;

  // Profile name step: save the new/updated profile.
  if (acMode === "profile-name" && pendingProfileSetup) {
    const profileName = trimmed || "default";
    try {
      await saveProfile(profileName, {
        model: `${pendingProfileSetup.model.provider}/${pendingProfileSetup.model.id}`,
        baseUrl: pendingProfileSetup.baseUrl,
        apiKey: pendingProfileSetup.apiKey,
        thinkingLevel: llm.thinkingLevel,
      });
    } catch { /* non-fatal */ }
    setPendingProfileSetup(null);
    setInput("");
    setAcMode(null);
    return HANDLED;
  }

  // Profile list: activate the selected profile on Enter.
  if (acMode === "profile-list" && profileListState) {
    const selected = profileListState.profiles[profileListState.selectedIndex];
    if (selected) {
      try {
        await activateProfile(selected.name);
        const previousLlm = llmRef.current;
        const newLlm = loadLlmConfigFromEnv();
        llmRef.current = newLlm;
        setLlm(newLlm);
        dispatch({ type: "MODEL_CHANGED", modelName: `${newLlm.provider}/${newLlm.model}` });
        // Adapt existing conversation history for the new model's capabilities.
        if (historyRef.current.length > 1) {
          historyRef.current = adaptHistoryForModel(historyRef.current, {
            targetCapabilities: newLlm.capabilities,
            sourceCapabilities: previousLlm.capabilities,
          });
        }
        await persistSessionSnapshot(historyRef.current, newLlm);
      } catch { /* non-fatal */ }
    }
    setInput("");
    clearAc();
    return HANDLED;
  }

  if (acModeRef.current !== "model-setup" || !modelSetupRef.current) return NOT_A_FORM;

  const setup = modelSetupRef.current;
  const deletion = resolveModelDeleteConfirmation(setup, trimmed);

  if (deletion.action === "confirm") {
    const resumeField = setup.field === "apiKey" ? "apiKey" : "baseUrl";
    setModelSetup({ ...setup, field: "deleteConfirm", resumeField, error: undefined });
    setInput("");
    return HANDLED;
  }
  if (deletion.action === "cancel") {
    const resumeField = setup.resumeField ?? "baseUrl";
    setModelSetup({ ...setup, field: resumeField, error: undefined });
    setInput(resumeField === "apiKey" ? setup.apiKey : "");
    return HANDLED;
  }
  if (deletion.action === "delete") {
    try {
      const { profileName } = await deleteConfiguredModelProfile(setup);
      const wasActive =
        `${llmRef.current.provider}/${llmRef.current.model}` ===
        `${setup.model.provider}/${setup.model.id}`;
      if (wasActive) {
        const nextLlm = loadLlmConfigFromEnv();
        llmRef.current = nextLlm;
        setLlm(nextLlm);
        dispatch({ type: "MODEL_CHANGED", modelName: `${nextLlm.provider}/${nextLlm.model}` });
        await persistSessionSnapshot(historyRef.current, nextLlm);
      }
      dispatch({ type: "ADD_NOTICE", title: "Model", text: `Profile "${profileName}" deleted.` });
      setModelSetup(undefined);
      setInput("");
      setAcMode(null);
    } catch (error) {
      const message = errorMessage(error);
      const missing = /does not exist/i.test(message);
      setModelSetup({
        ...setup,
        field: missing ? (setup.resumeField ?? "baseUrl") : "deleteConfirm",
        error: missing ? "No saved profile to delete." : message,
      });
      setInput("");
    }
    return HANDLED;
  }

  if (setup.field === "deleteConfirm") return HANDLED;
  if (setup.field === "baseUrl") {
    setModelSetup({ ...setup, baseUrl: trimmed.replace(/\/$/, ""), field: "apiKey", error: undefined });
    setInput(setup.apiKey);
  } else if (setup.field === "apiKey") {
    // API key captured: move to the Antigravity-style Effort step so the user
    // chooses a wire protocol before the thinking-level picker.
    setModelSetup({ ...setup, apiKey: trimmed, field: "protocol", protocolIndex: setup.protocolIndex ?? 0, error: undefined });
    setInput("");
  } else if (setup.field === "protocol") {
    const choice = trimmed
      ? parseModelProtocol(trimmed)
      : MODEL_PROTOCOL_CHOICES[setup.protocolIndex ?? 0] ?? null;
    if (!choice) {
      setModelSetup({ ...setup, error: "Choose Model default, Chat Completions, Responses, or Messages." });
      setInput("");
      return HANDLED;
    }
    // Enter on the effort slider commits with the chosen level; Esc commits unchanged.
    setModelSetup({ ...setup, protocol: choice.value, field: "effort", error: undefined });
    setInput("");
    setAcMode("effort-picker");
  } else {
    // Effort and delete-confirm submits are consumed by their own overlay.
    return NOT_A_FORM;
  }
  return HANDLED;
}
