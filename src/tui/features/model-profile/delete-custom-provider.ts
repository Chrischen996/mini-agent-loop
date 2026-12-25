import { useCallback } from "react";
import { loadLlmConfigFromEnv } from "../../../llm/index.ts";
import type { LlmConfig } from "../../../llm/index.ts";
import { adaptHistoryForModel } from "../../../message-adapter.ts";
import {
  loadProfileStore,
  loadProfileStoreSync,
  removeCustomProviderAndProfiles,
} from "../../../profile-store.ts";
import { useModelPickerDeleteConfigured } from "./index.ts";
import type { DeleteProfileState } from "./index.ts";

export type DeleteCustomProviderDeps = {
  activeProfile: () => string | null | undefined;
  /** Returns the number of profiles linked to the provider before removal. */
  profileCount: (provider: string) => Promise<number>;
  removeProvider: (provider: string) => Promise<unknown>;
  reloadLlm: () => LlmConfig;
  adaptHistory: DeleteProfileAdaptHistory;
  /** Reloaded LLM fallback when no remaining profile or env key exists. */
  fallbackLlm: (previous: LlmConfig) => LlmConfig;
};

export type DeleteProfileAdaptHistory = (
  messages: Parameters<typeof adaptHistoryForModel>[0],
  from: LlmConfig,
  to: LlmConfig,
) => Parameters<typeof adaptHistoryForModel>[0];

export async function deleteCustomProviderForPicker(
  provider: string,
  state: DeleteProfileState,
  deps?: Partial<DeleteCustomProviderDeps>,
): Promise<boolean> {
  const resolvedDeps: DeleteCustomProviderDeps = {
    activeProfile: () => {
      try {
        return loadProfileStoreSync()?.activeProfile;
      } catch {
        return undefined;
      }
    },
    profileCount: async (name) => {
      const store = await loadProfileStore();
      return Object.values(store.profiles).filter((p) => p.providerName?.toLowerCase() === name.toLowerCase()).length;
    },
    removeProvider: (name) => removeCustomProviderAndProfiles(name),
    reloadLlm: loadLlmConfigFromEnv,
    adaptHistory: (messages, from, to) =>
      adaptHistoryForModel(messages, {
        targetCapabilities: to.capabilities,
        sourceCapabilities: from.capabilities,
      }),
    fallbackLlm: (previous) => ({
      ...previous,
      apiKey: "",
      provider: "custom",
      model: "no-model-configured",
      displayName: undefined,
      piModel: undefined,
      reasoning: false,
      thinkingLevel: "off",
      keyless: true,
    }),
    ...deps,
  };
  const normalizedProvider = provider.trim().toLowerCase();
  const activeName = resolvedDeps.activeProfile();
  const previousLlm = state.llmRef.current;
  let wasActive = false;
  let profileCount = 0;
  try {
    profileCount = await resolvedDeps.profileCount(normalizedProvider);
    if (activeName) {
      const store = await loadProfileStore();
      const active = store.profiles[activeName];
      wasActive = active?.providerName?.toLowerCase() === normalizedProvider;
    }
    await resolvedDeps.removeProvider(normalizedProvider);
    if (wasActive) {
      let nextLlm: LlmConfig;
      try {
        nextLlm = resolvedDeps.reloadLlm();
      } catch {
        nextLlm = resolvedDeps.fallbackLlm(previousLlm);
      }
      state.llmRef.current = nextLlm;
      state.setLlm(nextLlm);
      state.dispatch({ type: "MODEL_CHANGED", modelName: `${nextLlm.provider}/${nextLlm.model}` });
      if (state.historyRef.current.length > 1) {
        state.historyRef.current = resolvedDeps.adaptHistory(state.historyRef.current, previousLlm, nextLlm);
      }
      await state.persistSession(state.historyRef.current, nextLlm);
    }
    state.dispatch({
      type: "ADD_NOTICE",
      title: "Custom provider deleted",
      text: `Removed provider "${normalizedProvider}" along with ${profileCount} profile(s) and its saved API key.`,
    });
    return true;
  } catch (error) {
    state.dispatch({
      type: "ADD_NOTICE",
      title: "Delete failed",
      text: `Could not delete custom provider "${normalizedProvider}": ${error instanceof Error ? error.message : String(error)}`,
    });
    return false;
  }
}

export function useModelPickerDeletion(
  state: DeleteProfileState,
): {
  onModelPickerDeleteConfigured: (name: string) => Promise<boolean>;
  onModelPickerDeleteCustomProvider: (provider: string, fallbackProfileName: string) => Promise<boolean>;
} {
  const onModelPickerDeleteConfigured = useModelPickerDeleteConfigured(state);
  const { llmRef, historyRef, setLlm, dispatch, persistSession } = state;
  const onModelPickerDeleteCustomProvider = useCallback(
    (provider: string) =>
      deleteCustomProviderForPicker(provider, { llmRef, historyRef, setLlm, dispatch, persistSession }),
    [dispatch, setLlm, llmRef, historyRef, persistSession],
  );
  return { onModelPickerDeleteConfigured, onModelPickerDeleteCustomProvider };
}
