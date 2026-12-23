import { useCallback, useState, type Dispatch } from "react";
import { loadLlmConfigFromEnv, type LlmConfig } from "../../../llm/index.ts";
import type { TuiAction } from "../../state.ts";
import { adaptHistoryForModel } from "../../../message-adapter.ts";
import {
  loadProfileStore,
  loadProfileStoreSync,
  normalizeUrl,
  removeProfile,
  saveProfile,
  type ModelProfile,
} from "../../../profile-store.ts";
import type { AgentMessage } from "../../../types.ts";
import type { CustomModelSetupState } from "../../types.ts";
import {
  INITIAL_CUSTOM_MODEL_SETUP,
  customModelChoiceOptions,
  defaultChoiceIndex,
  parseCustomProviderProtocol,
  defaultLevelFor,
  parseReasoningLevels,
  parseThinkingLevel,
  saveDiscoveredCustomProvider,
} from "./add-custom-model.ts";

function sameProfile(left: ModelProfile, right: ModelProfile): boolean {
  return left.model === right.model
    && normalizeUrl(left.baseUrl) === normalizeUrl(right.baseUrl)
    && left.apiKey === right.apiKey
    && left.protocol === right.protocol
    && left.thinkingLevel === right.thinkingLevel
    && left.timeoutMs === right.timeoutMs
    && left.firstResponseTimeoutMs === right.firstResponseTimeoutMs
    && left.streamIdleTimeoutMs === right.streamIdleTimeoutMs;
}

/** Pick a safe name for the profile created by the custom-model wizard. */
export async function resolveAutoProfileName(
  preferredName: string,
  candidate: ModelProfile,
): Promise<string> {
  const store = await loadProfileStore();
  const existing = store.profiles[preferredName];
  if (!existing || sameProfile(existing, candidate)) return preferredName;
  const base = `${preferredName} (${candidate.model})`;
  let selectedName = base;
  let suffix = 2;
  while (store.profiles[selectedName]) selectedName = `${base} ${suffix++}`;
  return selectedName;
}

/** Side effects the delete flow performs; injected so the flow is testable. */
export type DeleteProfileDeps = {
  /** Active profile name, or null/undefined when the store is unreadable. */
  activeProfile: () => string | null | undefined;
  /** Removes the profile; any resolved value is ignored. */
  remove: (name: string) => Promise<unknown>;
  /** Reload the in-memory LLM config after the active profile changed. */
  reloadLlm: () => LlmConfig;
  adaptHistory: (messages: AgentMessage[], from: LlmConfig, to: LlmConfig) => AgentMessage[];
};

export type DeleteProfileState = {
  llmRef: { current: LlmConfig };
  historyRef: { current: AgentMessage[] };
  setLlm: (llm: LlmConfig) => void;
  dispatch: Dispatch<TuiAction>;
  persistSession: (messages: AgentMessage[], llm: LlmConfig) => Promise<void>;
};

/** Production wiring for {@link deleteConfiguredProfile}. */
export function defaultDeleteProfileDeps(): DeleteProfileDeps {
  return {
    activeProfile: () => {
      try {
        return loadProfileStoreSync()?.activeProfile;
      } catch {
        return undefined;
      }
    },
    remove: removeProfile,
    reloadLlm: loadLlmConfigFromEnv,
    adaptHistory: (messages, from, to) =>
      adaptHistoryForModel(messages, {
        targetCapabilities: to.capabilities,
        sourceCapabilities: from.capabilities,
      }),
  };
}

/**
 * Remove a saved model profile.
 *
 * When the deleted profile was active, the live model follows the store: the
 * config is reloaded, history is adapted to the new model's capabilities, and
 * the session snapshot is persisted. Returns whether the picker should refresh
 * in place (true) or stay open (false).
 */
export async function deleteConfiguredProfile(
  name: string,
  state: DeleteProfileState,
  deps: DeleteProfileDeps,
): Promise<boolean> {
  // Decide BEFORE removal: the store already re-points activeProfile at the
  // first remaining profile (or null), so testing AFTER never matches.
  const wasActive = deps.activeProfile() === name;
  const previousLlm = state.llmRef.current;
  try {
    await deps.remove(name);
    if (wasActive) {
      const nextLlm = deps.reloadLlm();
      state.llmRef.current = nextLlm;
      state.setLlm(nextLlm);
      state.dispatch({ type: "MODEL_CHANGED", modelName: `${nextLlm.provider}/${nextLlm.model}` });
      if (state.historyRef.current.length > 1) {
        state.historyRef.current = deps.adaptHistory(state.historyRef.current, previousLlm, nextLlm);
      }
      await state.persistSession(state.historyRef.current, nextLlm);
    }
    state.dispatch({
      type: "ADD_NOTICE",
      title: "Model",
      text: `Profile "${name}" deleted from Configured models.`,
    });
    return true;
  } catch (error) {
    state.dispatch({
      type: "ADD_NOTICE",
      title: "Model profile deletion failed",
      text: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Ctrl+D on the model picker's Configured models section removes a saved
 * profile. When the deleted profile was active, the in-memory LLM config is
 * reloaded so the live model follows the store.
 */
export function useModelPickerDeleteConfigured(
  state: DeleteProfileState,
): (name: string) => Promise<boolean> {
  const { llmRef, historyRef, setLlm, dispatch, persistSession } = state;
  return useCallback(
    (name: string) =>
      deleteConfiguredProfile(
        name,
        { llmRef, historyRef, setLlm, dispatch, persistSession },
        defaultDeleteProfileDeps(),
      ),
    [dispatch, setLlm, llmRef, historyRef, persistSession],
  );
}

export type AddCustomModelState = {
  setAcMode: (mode: "custom-model-setup" | null) => void;
  setInput: (value: string) => void;
  dispatch: Dispatch<TuiAction>;
  onSaved?: (profileName: string) => void | Promise<void>;
  onCancelled?: () => void;
};

/** `/model` → Add custom model wizard state and submit handler. */
export function useAddCustomModel(state: AddCustomModelState): {
  customModelSetup: CustomModelSetupState | undefined;
  startAddCustomModel: () => void;
  submitCustomModel: (value: string) => Promise<boolean>;
  /** Move the highlighted row of the current choice field's picker. */
  moveCustomModelChoice: (delta: number) => void;
  cancelAddCustomModel: () => void;
} {
  const [customModelSetup, setCustomModelSetup] = useState<CustomModelSetupState | undefined>();
  const { setAcMode, setInput, dispatch, onSaved, onCancelled } = state;

  const startAddCustomModel = useCallback(() => {
    setCustomModelSetup({ ...INITIAL_CUSTOM_MODEL_SETUP });
    setInput("");
    setAcMode("custom-model-setup");
  }, [setAcMode, setInput]);

  const cancelAddCustomModel = useCallback(() => {
    setCustomModelSetup(undefined);
    setInput("");
    setAcMode(null);
    onCancelled?.();
  }, [onCancelled, setAcMode, setInput]);

  const moveCustomModelChoice = useCallback((delta: number) => {
    setCustomModelSetup((current) => {
      if (!current) return current;
      const options = customModelChoiceOptions(current);
      if (options.length === 0) return current;
      const index = Math.min(Math.max((current.choiceIndex ?? 0) + delta, 0), options.length - 1);
      if (index === current.choiceIndex) return current;
      return { ...current, choiceIndex: index };
    });
  }, []);

  const submitCustomModel = useCallback(async (value: string): Promise<boolean> => {
    const setup = customModelSetup;
    if (!setup) return false;
    const trimmed = value.trim();
    // Moving to the next field highlights the row matching its current value.
    const enterField = (next: CustomModelSetupState): CustomModelSetupState => ({
      ...next,
      choiceIndex: defaultChoiceIndex(next),
    });

    const complete = async (next: CustomModelSetupState): Promise<void> => {
      try {
        const result = await saveDiscoveredCustomProvider(next);
        // Also save a profile named after the display name the user entered so
        // the model appears under "Configured models" with that name.
        const firstModel = result.models[0];
        let profileName = result.displayName;
        if (firstModel) {
          const candidateProfile: ModelProfile = {
            model: firstModel,
            baseUrl: next.baseUrl.trim().replace(/\/$/, ""),
            apiKey: next.apiKey.trim(),
            ...(next.protocol ? { protocol: next.protocol } : {}),
            thinkingLevel: next.thinkingLevel,
          };
          profileName = await resolveAutoProfileName(
            result.displayName,
            candidateProfile,
          );
          await saveProfile(profileName, candidateProfile, false);
        }
        const hint = next.reasoning
          ? `\nThinking level: /effort or Ctrl+R (off, ${result.levels.join(", ")}).`
          : "";
        const source = next.modelId.trim() ? "saved manually" : "discovered";
        dispatch({
          type: "ADD_NOTICE",
          title: "Custom model provider saved",
          text: `${result.displayName}: ${result.models.length} model(s) ${source}.\n${result.models.join("\n")}${hint}\nConfigured profile: ${profileName}`,
        });
        setCustomModelSetup(undefined);
        setAcMode(null);
        await onSaved?.(profileName);
      } catch (error) {
        setCustomModelSetup({ ...next, error: error instanceof Error ? error.message : String(error) });
        setAcMode("custom-model-setup");
      }
    };

    if (setup.field === "provider") {
      if (!trimmed) return true;
      setCustomModelSetup(enterField({ ...setup, provider: trimmed, baseUrl: "", field: "baseUrl" }));
      setInput("");
      return true;
    }
    if (setup.field === "baseUrl") {
      if (!trimmed) {
        setCustomModelSetup({ ...setup, error: "Base URL is required." });
        setInput("");
        return true;
      }
      setCustomModelSetup(enterField({ ...setup, baseUrl: trimmed.replace(/\/$/, ""), apiKey: "", field: "apiKey" }));
      setInput("");
      return true;
    }
    if (setup.field === "apiKey") {
      setCustomModelSetup(enterField({ ...setup, apiKey: trimmed, protocol: "openai-completions", field: "protocol" }));
      setInput("");
      return true;
    }
    if (setup.field === "protocol") {
      const protocol = parseCustomProviderProtocol(trimmed);
      if (!protocol) {
        setCustomModelSetup({ ...setup, error: "Choose Chat Completions, Responses, or Messages." });
        setInput("");
        return true;
      }
      setCustomModelSetup(enterField({ ...setup, protocol, modelId: "", field: "modelId" }));
      setInput("");
      return true;
    }
    if (setup.field === "modelId") {
      // A blank model id keeps the discovery path; a non-empty value lets
      // gateways without /models expose a manually configured model.
      if (trimmed && /\s/.test(trimmed)) {
        setCustomModelSetup({ ...setup, error: "Model id must not contain whitespace." });
        setInput("");
        return true;
      }
      setCustomModelSetup(enterField({ ...setup, modelId: trimmed, field: "reasoning", error: undefined }));
      setInput("");
      return true;
    }
    if (setup.field === "reasoning") {
      const choice = parseReasoningLevels(trimmed);
      if (choice === null) {
        setCustomModelSetup({
          ...setup,
          error: "Reasoning? no (no thinking levels), yes (minimal, low, medium, high), all, or a custom list (e.g. low,high,xhigh).",
        });
        setInput("");
        return true;
      }
      const next = choice.reasoning
        ? {
            ...setup,
            reasoning: true,
            reasoningLevels: choice.levels,
            thinkingLevel: defaultLevelFor(choice.levels),
            field: "thinkingLevel" as const,
            error: undefined,
          }
        : { ...setup, reasoning: false, reasoningLevels: [], thinkingLevel: "off" as const, field: "displayName" as const, error: undefined };
      setCustomModelSetup(enterField(next));
      setInput("");
      // The reasoning answer is consumed here either way: off routes to the
      // display-name step, on routes to the thinking-level step. A fallthrough
      // would re-parse this input as a thinking level, so always stop.
      return true;
    }
    if (setup.field === "displayName") {
      const next = { ...setup, displayName: trimmed };
      setCustomModelSetup(next);
      setInput("");
      await complete(next);
      return true;
    }
    const thinkingLevel = parseThinkingLevel(trimmed, setup.reasoningLevels);
    if (!thinkingLevel) {
      setCustomModelSetup({ ...setup, error: `Choose off or one of: ${setup.reasoningLevels.join(", ")}.` });
      setInput("");
      return true;
    }
    setCustomModelSetup(enterField({ ...setup, thinkingLevel, field: "displayName" as const }));
    setInput("");
    return true;
  }, [customModelSetup, dispatch, onSaved, setAcMode, setInput]);

  return {
    customModelSetup,
    startAddCustomModel,
    submitCustomModel,
    moveCustomModelChoice,
    cancelAddCustomModel,
  };
}
