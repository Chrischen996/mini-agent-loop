import { useCallback } from "react";
import type { Dispatch } from "react";
import { loadLlmConfigFromEnv, type LlmConfig } from "../../../llm/index.ts";
import type { TuiAction } from "../../state.ts";
import { adaptHistoryForModel } from "../../../message-adapter.ts";
import { removeProfile, loadProfileStoreSync } from "../../../profile-store.ts";
import type { AgentMessage } from "../../../types.ts";

type DeleteCtx = {
  llmRef: { current: LlmConfig };
  historyRef: { current: AgentMessage[] };
  setLlm: (llm: LlmConfig) => void;
  dispatch: Dispatch<TuiAction>;
  persistSession: (messages: AgentMessage[], llm: LlmConfig) => Promise<void>;
};

/**
 * Ctrl+D on the model picker's Configured models section removes a saved
 * profile. When the deleted profile was active, the in-memory LLM config is
 * reloaded so the live model follows the store. Returns whether the picker
 * should refresh its list in place.
 */
export function useModelPickerDeleteConfigured({
  llmRef,
  historyRef,
  setLlm,
  dispatch,
  persistSession,
}: DeleteCtx): (name: string) => Promise<boolean> {
  return useCallback(
    async (name: string): Promise<boolean> => {
      // Decide BEFORE removeProfile: the store operation already re-points
      // activeProfile at the first remaining profile (or null), so testing
      // the store AFTER deletion never matches the deleted name.
      const wasActive = (() => {
        try {
          return loadProfileStoreSync()?.activeProfile === name;
        } catch {
          return false;
        }
      })();
      const previousLlm = llmRef.current;
      try {
        await removeProfile(name);
        if (wasActive) {
          const nextLlm = loadLlmConfigFromEnv();
          llmRef.current = nextLlm;
          setLlm(nextLlm);
          dispatch({ type: "MODEL_CHANGED", modelName: nextLlm.model });
          if (historyRef.current.length > 1) {
            historyRef.current = adaptHistoryForModel(historyRef.current, {
              targetCapabilities: nextLlm.capabilities,
              sourceCapabilities: previousLlm.capabilities,
            });
          }
          await persistSession(historyRef.current, nextLlm);
        }
        dispatch({
          type: "ADD_NOTICE",
          title: "Model",
          text: `Profile "${name}" deleted from Configured models.`,
        });
        return true;
      } catch (error) {
        dispatch({
          type: "ADD_NOTICE",
          title: "Model profile deletion failed",
          text: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    },
    [dispatch, setLlm, llmRef, historyRef, persistSession],
  );
}
