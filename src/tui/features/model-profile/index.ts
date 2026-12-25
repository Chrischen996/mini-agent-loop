import { useCallback, useRef, useState, type Dispatch } from "react";
import { loadLlmConfigFromEnv, type LlmConfig } from "../../../llm/index.ts";
import type { TuiAction } from "../../state.ts";
import { adaptHistoryForModel } from "../../../message-adapter.ts";
import {
  isValidCustomProviderId,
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
  DEFAULT_REASONING_LEVELS,
  afterCapabilitiesField,
  customModelChoiceOptions,
  defaultChoiceIndex,
  isKeylessApiKeyInput,
  parseCustomProviderProtocol,
  parseCustomModelCapabilities,
  defaultLevelFor,
  parseReasoningLevels,
  parseReasoningEffortSupport,
  parseTargetModelChoice,
  parseThinkingLevel,
  parseThinkingFormat,
  discoverCustomProviderModelDefs,
  saveDiscoveredCustomProvider,
  validateCustomProviderBaseUrl,
} from "./add-custom-model.ts";
import { resolveManualModelId } from "./manual-model-check.ts";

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
  const setupRef = useRef<CustomModelSetupState | undefined>(undefined);
  const saveRunRef = useRef(0);
  const saveInFlightRef = useRef(false);
  const saveAbortRef = useRef<AbortController | null>(null);
  const { setAcMode, setInput, dispatch, onSaved, onCancelled } = state;

  const applySetup = useCallback((next: CustomModelSetupState | undefined) => {
    setupRef.current = next;
    setCustomModelSetup(next);
  }, []);

  const resetSave = useCallback(() => {
    saveAbortRef.current?.abort();
    saveAbortRef.current = null;
    saveRunRef.current += 1;
    saveInFlightRef.current = false;
  }, []);

  const startAddCustomModel = useCallback(() => {
    resetSave();
    applySetup({ ...INITIAL_CUSTOM_MODEL_SETUP });
    setInput("");
    setAcMode("custom-model-setup");
  }, [applySetup, resetSave, setAcMode, setInput]);

  const cancelAddCustomModel = useCallback(() => {
    resetSave();
    applySetup(undefined);
    setInput("");
    setAcMode(null);
    onCancelled?.();
  }, [applySetup, onCancelled, resetSave, setAcMode, setInput]);

  const moveCustomModelChoice = useCallback((delta: number) => {
    const current = setupRef.current;
    if (!current) return;
    const options = customModelChoiceOptions(current);
    if (options.length === 0) return;
    const index = Math.min(Math.max((current.choiceIndex ?? 0) + delta, 0), options.length - 1);
    if (index === current.choiceIndex) return;
    applySetup({ ...current, choiceIndex: index });
  }, [applySetup]);

  const submitCustomModel = useCallback(async (value: string): Promise<boolean> => {
    const setup = setupRef.current ?? customModelSetup;
    if (!setup) return false;
    if (saveInFlightRef.current) return true;
    const trimmed = value.trim();
    // Moving to the next field highlights the row matching its current value.
    const enterField = (next: CustomModelSetupState): CustomModelSetupState => ({
      ...next,
      choiceIndex: defaultChoiceIndex(next),
      error: undefined,
    });

    const runWithSaving = async (
      next: CustomModelSetupState,
      run: (signal: AbortSignal, isCancelled: () => boolean) => Promise<void>,
    ): Promise<void> => {
      saveInFlightRef.current = true;
      const runId = ++saveRunRef.current;
      const controller = new AbortController();
      saveAbortRef.current = controller;
      const isCancelled = () => controller.signal.aborted || runId !== saveRunRef.current;
      applySetup({ ...next, saving: true, error: undefined });
      setInput("");
      try {
        await run(controller.signal, isCancelled);
      } catch (error) {
        if (isCancelled()) return;
        applySetup({
          ...next,
          saving: false,
          error: error instanceof Error ? error.message : String(error),
        });
        setInput(next.field === "displayName" ? next.displayName : next.field === "modelId" ? next.modelId : "");
        setAcMode("custom-model-setup");
      } finally {
        if (runId === saveRunRef.current) {
          saveInFlightRef.current = false;
          saveAbortRef.current = null;
        }
      }
    };

    const complete = async (next: CustomModelSetupState, selectedModelIds?: string[]): Promise<void> => {
      await runWithSaving(next, async (signal, isCancelled) => {
        const isAutoDiscovery = !next.modelId.trim();
        // First pass of auto-discovery: discover model definitions in memory
        // only, then let the user pick a target when /models returned more
        // than one model. Nothing touches disk until the final atomic save.
        if (isAutoDiscovery && selectedModelIds === undefined && !next.discoveredModelDefs) {
          const discoveredResult = await discoverCustomProviderModelDefs(next, signal);
          if (isCancelled()) return;
          if (discoveredResult.models.length > 1) {
            const targetState: CustomModelSetupState = {
              ...next,
              saving: false,
              error: undefined,
              discoveredModels: discoveredResult.models,
              discoveredModelDefs: discoveredResult.modelDefs,
              targetModel: discoveredResult.models[0],
              field: "targetModel",
              choiceIndex: 0,
            };
            applySetup(targetState);
            setInput("");
            setAcMode("custom-model-setup");
            return;
          }
          next = {
            ...next,
            discoveredModels: discoveredResult.models,
            discoveredModelDefs: discoveredResult.modelDefs,
          };
        }

        const result = await saveDiscoveredCustomProvider(next, {
          signal,
          ...(selectedModelIds !== undefined ? { selectedModelIds } : {}),
          persistProfiles: true,
        });
        if (isCancelled()) return;
        let profileName = result.profileNames?.[0];
        if (!profileName) {
          const firstModel = result.models[0];
          if (!firstModel) throw new Error("No model profile was saved.");
          const candidateProfile: ModelProfile = {
            model: firstModel,
            baseUrl: next.baseUrl,
            apiKey: next.keyless ? "" : next.apiKey.trim(),
            protocol: next.protocol,
            providerName: result.provider,
            ...(next.keyless ? { keyless: true } : {}),
            thinkingLevel: next.thinkingLevel,
          };
          profileName = await resolveAutoProfileName(result.displayName, candidateProfile);
          if (isCancelled()) return;
          await saveProfile(profileName, candidateProfile, false);
          if (isCancelled()) return;
        }
        const shownModels = result.selectedModels ?? result.models;
        const hint = next.reasoning
          ? `\nThinking level: /effort or Ctrl+R (off, ${result.levels.join(", ")}).`
          : "";
        const source = result.verification === "discovered"
          ? "discovered"
          : result.verification === "gateway"
            ? "verified against /models"
            : "saved without /models verification";
        const resolvedNote = result.resolvedModelId
          ? `\nModel id resolved via /models: ${result.resolvedModelId.to} (entered as "${result.resolvedModelId.from}").`
          : result.verification === "manual-fallback" && result.fallbackReason
            ? `\nNote: model id was not checked against /models (${result.fallbackReason}).`
            : "";
        dispatch({
          type: "ADD_NOTICE",
          title: "Custom model provider saved",
          text: `${result.displayName}: ${shownModels.length} model(s) ${source}.${resolvedNote}\n${shownModels.join("\n")}${hint}\nConfigured profile: ${profileName}`,
        });
        applySetup(undefined);
        setInput("");
        setAcMode(null);
        await onSaved?.(profileName);
      });
    };

    if (setup.field === "provider") {
      if (!trimmed) return true;
      const provider = trimmed.toLowerCase();
      if (!isValidCustomProviderId(provider)) {
        applySetup({
          ...setup,
          error: "Provider id must start with a letter and contain only lowercase letters, numbers, or '-'.",
        });
        setInput("");
        return true;
      }
      applySetup(enterField({
        ...setup,
        provider,
        baseUrl: "",
        field: "baseUrl",
      }));
      setInput("");
      return true;
    }
    if (setup.field === "baseUrl") {
      const validated = validateCustomProviderBaseUrl(trimmed);
      if (!validated.ok) {
        applySetup({ ...setup, error: validated.error });
        setInput("");
        return true;
      }
      applySetup(enterField({
        ...setup,
        baseUrl: validated.baseUrl,
        apiKey: "",
        keyless: false,
        field: "apiKey",
      }));
      setInput("");
      return true;
    }
    if (setup.field === "apiKey") {
      if (!trimmed) {
        applySetup({
          ...setup,
          error: "API key is required (or type 'none' for a local gateway without authentication).",
        });
        setInput("");
        return true;
      }
      if (isKeylessApiKeyInput(trimmed)) {
        applySetup(enterField({
          ...setup,
          apiKey: "",
          keyless: true,
          protocol: "openai-completions",
          field: "protocol",
        }));
        setInput("");
        return true;
      }
      applySetup(enterField({
        ...setup,
        apiKey: trimmed,
        keyless: false,
        protocol: "openai-completions",
        field: "protocol",
      }));
      setInput("");
      return true;
    }
    if (setup.field === "protocol") {
      const protocol = parseCustomProviderProtocol(trimmed);
      if (!protocol) {
        applySetup({ ...setup, error: "Choose Chat Completions, Responses, or Messages." });
        setInput("");
        return true;
      }
      applySetup(enterField({ ...setup, protocol, modelId: "", field: "modelId" }));
      setInput("");
      return true;
    }
    if (setup.field === "modelId") {
      const next: CustomModelSetupState = {
        ...setup,
        modelId: trimmed,
        manualModelInput: undefined,
        manualModelDef: undefined,
        manualModelSource: undefined,
        manualModelResolvedFrom: undefined,
        manualModelFallbackReason: undefined,
        discoveredModels: undefined,
        discoveredModelDefs: undefined,
        error: undefined,
      };
      if (!trimmed) {
        applySetup(enterField({ ...next, field: "reasoning" }));
        setInput("");
        return true;
      }
      if (/\s/.test(trimmed)) {
        applySetup({ ...next, error: "Model id must not contain whitespace." });
        setInput(trimmed);
        return true;
      }
      await runWithSaving(next, async (signal, isCancelled) => {
        const resolved = await resolveManualModelId({
          provider: setup.provider.trim().toLowerCase(),
          baseUrl: setup.baseUrl,
          protocol: setup.protocol,
          apiKey: setup.apiKey,
          ...(setup.keyless ? { keyless: true } : {}),
          modelId: trimmed,
        }, signal);
        if (isCancelled()) return;
        if (!resolved.ok) {
          applySetup({ ...next, saving: false, error: resolved.error });
          setInput(trimmed);
          setAcMode("custom-model-setup");
          return;
        }
        const inferredReasoning = resolved.model.reasoning === true;
        applySetup(enterField({
          ...next,
          modelId: resolved.model.id,
          manualModelInput: trimmed,
          manualModelDef: resolved.model,
          manualModelSource: resolved.source,
          manualModelResolvedFrom: resolved.resolvedFrom,
          manualModelFallbackReason: resolved.fallbackReason,
          ...(inferredReasoning
            ? {
                reasoning: true,
                reasoningLevels: setup.reasoningLevels.length > 0
                  ? setup.reasoningLevels
                  : [...DEFAULT_REASONING_LEVELS],
                thinkingLevel: setup.reasoningLevels.length > 0
                  ? setup.thinkingLevel
                  : defaultLevelFor(DEFAULT_REASONING_LEVELS),
              }
            : {}),
          field: "reasoning",
          saving: false,
          error: undefined,
        }));
        setInput("");
      });
      return true;
    }
    if (setup.field === "reasoning") {
      const choice = parseReasoningLevels(trimmed);
      if (choice === null) {
        applySetup({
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
        : { ...setup, reasoning: false, reasoningLevels: [], thinkingLevel: "off" as const, field: "capabilities" as const, error: undefined };
      applySetup(enterField(next));
      setInput("");
      // Reasoning off skips the thinking-level picker straight to capabilities;
      // reasoning on collects the default level first.
      return true;
    }
    if (setup.field === "capabilities") {
      const parsed = parseCustomModelCapabilities(trimmed);
      if (!parsed.ok) {
        applySetup({ ...setup, error: parsed.error });
        setInput("");
        return true;
      }
      const next: CustomModelSetupState = {
        ...setup,
        contextWindow: parsed.value.contextWindow,
        maxTokens: parsed.value.maxTokens,
        imageInput: parsed.value.imageInput,
        field: afterCapabilitiesField(setup),
        error: undefined,
      };
      applySetup(enterField(next));
      setInput("");
      return true;
    }
    if (setup.field === "thinkingFormat") {
      const thinkingFormat = parseThinkingFormat(trimmed);
      if (thinkingFormat === null) {
        applySetup({
          ...setup,
          error: "Choose default or one of: openai, deepseek, openrouter, qwen, qwen-chat-template, zai, together, string-thinking, ant-ling.",
        });
        setInput("");
        return true;
      }
      const next: CustomModelSetupState = {
        ...setup,
        thinkingFormat,
        field: "reasoningEffortSupport",
        error: undefined,
      };
      applySetup(enterField(next));
      setInput("");
      return true;
    }
    if (setup.field === "reasoningEffortSupport") {
      const reasoningEffortSupport = parseReasoningEffortSupport(trimmed);
      if (!reasoningEffortSupport) {
        applySetup({ ...setup, error: "Choose auto (Auto-detect), yes (send reasoning_effort), or no (thinking on/off only)." });
        setInput("");
        return true;
      }
      applySetup(enterField({ ...setup, reasoningEffortSupport, field: "displayName", error: undefined }));
      setInput("");
      return true;
    }
    if (setup.field === "targetModel") {
      const parsed = parseTargetModelChoice(setup, trimmed);
      if ("error" in parsed) {
        applySetup({ ...setup, error: parsed.error });
        setInput("");
        return true;
      }
      await complete({ ...setup, targetModel: parsed.selectedModelIds[0] }, parsed.selectedModelIds);
      return true;
    }
    if (setup.field === "displayName") {
      const next = { ...setup, displayName: trimmed };
      await complete(next);
      return true;
    }
    const thinkingLevel = parseThinkingLevel(trimmed, setup.reasoningLevels);
    if (!thinkingLevel) {
      applySetup({ ...setup, error: `Choose off or one of: ${setup.reasoningLevels.join(", ")}.` });
      setInput("");
      return true;
    }
    applySetup(enterField({ ...setup, thinkingLevel, field: "capabilities" as const }));
    setInput("");
    return true;
  }, [applySetup, customModelSetup, dispatch, onSaved, setAcMode, setInput]);

  return {
    customModelSetup,
    startAddCustomModel,
    submitCustomModel,
    moveCustomModelChoice,
    cancelAddCustomModel,
  };
}
