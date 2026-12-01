import { useCallback } from "react";
import type { Dispatch } from "react";
import { loadLlmConfigFromEnv, type LlmConfig } from "../../../llm/index.ts";
import type { TuiAction } from "../../state.ts";
import { adaptHistoryForModel } from "../../../message-adapter.ts";
import { removeProfile, loadProfileStoreSync } from "../../../profile-store.ts";
import type { AgentMessage } from "../../../types.ts";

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
      state.dispatch({ type: "MODEL_CHANGED", modelName: nextLlm.model });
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
