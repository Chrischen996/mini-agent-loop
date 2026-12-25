
import type { TuiAction } from "./state.ts";
import type { LlmConfig, ModelSwitchOverrides } from "../llm/index.ts";
import type { ModelRef } from "../models.ts";
import type { ModelSetupState } from "./types.ts";
import { modelProtocolChoiceIndex } from "./model-protocol-choices.ts";
import { activateProfile, saveProfile, listProfiles, loadProfileStore, loadProfileStoreSync, removeProfile } from "../profile-store.ts";
import type { CustomProviderProtocol } from "../profile-store.ts";
import { switchLlmModel, loadLlmConfigFromEnv } from "../llm/index.ts";
import { adaptHistoryForModel } from "../message-adapter.ts";
import { withThinkingLevel } from "../think-intensity.ts";
import type { ModelThinkingLevel } from "../pi-ai/types.ts";
import type { AgentMessage } from "../types.ts";

function savedProtocolForModelSetup(
  setup: ModelSetupState,
  config: LlmConfig,
): CustomProviderProtocol | undefined {
  if (config.piModel?.api === "anthropic-messages") return "anthropic-messages";
  if (config.piModel?.api === "openai-responses") return "openai-responses";
  if (setup.protocol === "openai-compatible") return "openai-completions";
  return undefined;
}

export type ProfileManagerDeps = {
  llm: LlmConfig;
  setLlm: (llm: LlmConfig) => void;
  setModelSetup: (setup: ModelSetupState | undefined) => void;
  setAcMode: (value: any) => void;
  setInput: (input: string) => void;
  setAcIndex: (index: number) => void;
  setProfileListState: (value: any) => void;
  dispatch: (action: TuiAction) => void;
  historyRef: { current: AgentMessage[] };
  /** Persist the adapted transcript immediately after a model switch. */
  persistSession?: (history: AgentMessage[], llm: LlmConfig) => Promise<void>;
  /** Bind a freshly configured model to a per-conversation subagent role. */
  onRoleConfigured?: (role: string, config: LlmConfig) => void;
  /** Resume a workflow that was waiting for its dedicated model. */
  submitSpecdev?: () => void;
};

export type ModelSetupOptions = {
  /**
   * Treat the setup form as a fresh credential entry rather than a confirmation
   * of what is already configured. The catalog side of the model picker uses
   * this: the API key field is left empty (never prefilled from env vars, the
   * current config, or saved profiles) and only an explicit `--api-key`
   * override is honored, and a blank submission is rejected instead of falling
   * back to a saved profile, the current config, or an environment variable.
   * Saving the form persists a new profile that then appears on the configured
   * side. Without it the form still opens, but prefills a resolvable key so the
   * user only has to confirm it.
   */
  forceSetup?: boolean;
  /** Run a follow-up workflow after the setup form commits. */
  onComplete?: ModelSetupState["onComplete"];
};

/**
 * Open the credential setup form for a model selection.
 *
 * Selecting a model always walks the Base URL → API key → level steps; a
 * resolved key (model config, provider env var, or the current session's)
 * only prefills the field, it never skips the form. `forceSetup` (the All
 * models side of the picker) additionally clears the prefill and rejects a
 * blank submission.
 */
export function startModelSetup(
  model: ModelRef,
  overrides: ModelSwitchOverrides,
  deps: ProfileManagerDeps,
  options: ModelSetupOptions = {},
): Promise<void> | void {
  const { llm, setModelSetup, setInput, setAcMode, setAcIndex } = deps;

  const providerKey = model.apiKeyEnv
    .map((name) => process.env[name])
    .find((value): value is string => Boolean(value));

  const canReuseCurrentKey = model.provider === llm.provider && model.baseUrl === llm.baseUrl;
  const forceSetup = options.forceSetup === true;

  setModelSetup({
    model,
    baseUrl: overrides.baseUrl || model.baseUrl,
    // Forced setup (All models section) must re-enter the key: leave the
    // field empty unless an explicit --api-key override was provided.
    apiKey: forceSetup
      ? (overrides.apiKey ?? "")
      : (overrides.apiKey ?? (canReuseCurrentKey ? llm.apiKey : providerKey ?? "")),
    field: "baseUrl",
    ...(forceSetup ? { requireExplicitApiKey: true } : {}),
    ...(overrides.protocol ? { protocol: overrides.protocol } : {}),
    protocolIndex: modelProtocolChoiceIndex(overrides.protocol),
    ...(options.onComplete ? { onComplete: options.onComplete } : {}),
  });
  // Keep the default in modelSetup as the fallback, but leave the field empty
  // so a pasted gateway URL replaces it instead of being appended to it.
  setInput("");
  setAcMode("model-setup");
  setAcIndex(0);
}

/** Saved-profile name produced when Configure model commits this model. */
export function savedModelProfileName(model: { provider: string; id: string }): string {
  return `${model.provider}-${model.id}`
    .replace(/[^a-zA-Z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 40);
}

export type ModelDeleteConfirmation =
  | { action: "confirm" }
  | { action: "cancel" }
  | { action: "delete"; profileName: string }
  | { action: "missing" }
  | { action: "continue" };

/**
 * Decide what a Configure model submission does with the delete option.
 * Typing `delete` (or `d`) only asks for confirmation; `y` deletes the saved
 * profile and anything else leaves the form unchanged.
 */
export function resolveModelDeleteConfirmation(
  setup: ModelSetupState,
  input: string,
): ModelDeleteConfirmation {
  const answer = input.trim().toLowerCase();
  if (setup.field === "deleteConfirm") {
    if (answer === "y" || answer === "yes") return { action: "delete", profileName: savedModelProfileName(setup.model) };
    if (answer === "n" || answer === "no") return { action: "cancel" };
    return { action: "continue" };
  }
  if (answer === "delete" || answer === "d") return { action: "confirm" };
  return { action: "continue" };
}

/** Remove the saved profile for the model being configured. */
export async function deleteConfiguredModelProfile(
  setup: ModelSetupState,
): Promise<{ profileName: string }> {
  const profileName = savedModelProfileName(setup.model);
  await removeProfile(profileName);
  return { profileName };
}

/**
 * Complete the model setup by applying the configuration and adapting history.
 */
export async function commitModelSetup(
  setup: ModelSetupState,
  apiKey: string,
  deps: ProfileManagerDeps,
  options: { thinkingLevel?: ModelThinkingLevel } = {},
): Promise<void> {
  const { llm, setLlm, setModelSetup, setAcMode, setInput, dispatch, historyRef } = deps;

  try {
    const typedApiKey = apiKey.trim();
    const keyless = setup.model.keyless === true;
    if (setup.requireExplicitApiKey && !typedApiKey && !keyless) {
      setModelSetup({
        ...setup,
        apiKey: "",
        field: "apiKey",
        error: "Enter an API key. All models does not reuse a saved API key.",
      });
      setInput("");
      setAcMode("model-setup");
      return;
    }
    const effectiveApiKey = typedApiKey || setup.apiKey.trim();
    const switched = switchLlmModel(llm, setup.model, {
      baseUrl: setup.baseUrl,
      apiKey: keyless ? "" : effectiveApiKey,
      ...(keyless ? { keyless: true } : {}),
      ...(setup.protocol ? { protocol: setup.protocol } : {}),
      ...(setup.requireExplicitApiKey && !keyless ? { disallowApiKeyFallback: true } : {}),
    });
    // When the setup flow ends with an Effort-slider pick, bake the chosen
    // reasoning level into the freshly switched config (and the saved profile).
    const newLlmConfig = options.thinkingLevel !== undefined
      ? withThinkingLevel(switched, options.thinkingLevel)
      : switched;
    const bindsSpecdevCoder = setup.onComplete?.kind === "specdev-coder"
      || setup.onComplete?.kind === "specdev-coder-clarification";
    if (!bindsSpecdevCoder) {
      setLlm(newLlmConfig);
      // Qualified `provider/id` reference: the picker, /context, and the
      // status bar all key on the same string the model list shows.
      dispatch({ type: "MODEL_CHANGED", modelName: `${setup.model.provider}/${setup.model.id}` });

      // Adapt existing conversation history for the new model's capabilities
      if (historyRef.current.length > 1) {
        historyRef.current = adaptHistoryForModel(historyRef.current, {
          targetCapabilities: newLlmConfig.capabilities,
          sourceCapabilities: llm.capabilities,
        });
      }
      await deps.persistSession?.(historyRef.current, newLlmConfig);
    }

    setModelSetup(undefined);
    setAcMode(null);
    setInput("");
    // Auto-save as a named profile (fire-and-forget, non-fatal) so the next
    // selection of this model can be activated from the configured side.
    const defaultName = savedModelProfileName(setup.model);
    try {
      const savedProtocol = savedProtocolForModelSetup(setup, newLlmConfig);
      const persistedStore = loadProfileStoreSync();
      const providerName = setup.model.provider && persistedStore?.customProviders?.[setup.model.provider]
        ? setup.model.provider
        : undefined;
      await saveProfile(defaultName, {
        model: `${setup.model.provider}/${setup.model.id}`,
        baseUrl: newLlmConfig.baseUrl,
        apiKey: newLlmConfig.apiKey,
        ...(providerName ? { providerName } : {}),
        ...(keyless || newLlmConfig.keyless ? { keyless: true } : {}),
        ...(savedProtocol ? { protocol: savedProtocol } : {}),
        thinkingLevel: newLlmConfig.thinkingLevel,
        ...(newLlmConfig.timeoutMs !== undefined ? { timeoutMs: newLlmConfig.timeoutMs } : {}),
        ...(newLlmConfig.firstResponseTimeoutMs !== undefined
          ? { firstResponseTimeoutMs: newLlmConfig.firstResponseTimeoutMs }
          : {}),
        ...(newLlmConfig.streamIdleTimeoutMs !== undefined
          ? { streamIdleTimeoutMs: newLlmConfig.streamIdleTimeoutMs }
          : {}),
      });
    } catch {
      // non-fatal: model is already switched in memory
    }
    if (bindsSpecdevCoder) {
      deps.onRoleConfigured?.("coder", newLlmConfig);
      await deps.persistSession?.(historyRef.current, llm);
      const resumesExecution = setup.onComplete?.kind === "specdev-coder";
      dispatch({
        type: "ADD_NOTICE",
        title: "Spec coder model",
        text: resumesExecution
          ? `Bound ${newLlmConfig.provider}/${newLlmConfig.model} to the coder role; resuming /specdev.`
          : `Bound ${newLlmConfig.provider}/${newLlmConfig.model} to the coder role; the pending clarification is ready to answer.`,
      });
      if (resumesExecution) deps.submitSpecdev?.();
    }
  } catch (error) {
    setModelSetup({ ...setup, apiKey: apiKey.trim(), error: error instanceof Error ? error.message : String(error) });
    setInput(apiKey);
  }
}

/** Activate a saved model profile and adapt the current session to it. */
export async function activateSavedModelProfile(
  profileName: string,
  deps: ProfileManagerDeps,
  afterActivation?: () => void,
): Promise<void> {
  const { llm, setLlm, setModelSetup, setAcMode, setInput, dispatch, historyRef } = deps;

  await activateProfile(profileName);
  const newLlm = loadLlmConfigFromEnv();
  setLlm(newLlm);
  dispatch({ type: "MODEL_CHANGED", modelName: `${newLlm.provider}/${newLlm.model}` });
  dispatch({
    type: "ADD_NOTICE",
    title: "Model",
    text: `Activated saved profile "${profileName}" (${newLlm.baseUrl}); ${newLlm.keyless ? "no API key required." : "using its saved API key."}`,
  });
  if (historyRef.current.length > 1) {
    historyRef.current = adaptHistoryForModel(historyRef.current, {
      targetCapabilities: newLlm.capabilities,
      sourceCapabilities: llm.capabilities,
    });
  }
  setModelSetup(undefined);
  setAcMode(null);
  setInput("");
  afterActivation?.();
  await deps.persistSession?.(historyRef.current, newLlm);
}

/** Open all profiles or a filtered set in the profile picker. */
export async function openProfileList(
  deps: ProfileManagerDeps,
  profileNames?: string[],
): Promise<void> {
  const { setProfileListState, setAcMode, setInput } = deps;

  try {
    const store = await loadProfileStore();
    const allowedNames = profileNames ? new Set(profileNames) : undefined;
    const profiles = listProfiles(store).filter((profile) => !allowedNames || allowedNames.has(profile.name));
    if (profiles.length === 0) return;
    setProfileListState({ profiles, selectedIndex: 0 });
    setAcMode("profile-list");
    setInput("");
  } catch {
    // ignore
  }
}
