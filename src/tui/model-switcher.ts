import type { ModelSwitchOverrides } from "../llm/index.ts";
import type { LlmGatewayProtocol, ModelRef } from "../models.ts";
import { findExactModelReferenceMatch, getAllModels, resolveModel } from "../models.ts";
import { loadProfileStoreSync } from "../profile-store.ts";
import { hasGatewayOverrides } from "./model-command.ts";
import type { ModelSetupState } from "./types.ts";

export type ModelSwitcherCallbacks = {
  openModelPicker: (reference?: string, matches?: ModelRef[]) => void;
  openProfileList: (profileNames?: string[]) => void;
  activateSavedProfile: (profileName: string) => void;
  commitModelSetup: (setup: ModelSetupState, apiKey: string) => Promise<void>;
  startModelSetup: (model: ModelRef, overrides: ModelSwitchOverrides, options?: ModelSelectOptions) => void | Promise<void>;
};

export type ModelSelectOptions = {
  /**
   * Skip saved-profile reuse: open the credential setup form even when a
   * saved profile or an environment key already matches the model. The model
   * picker's catalog ("All models") side uses this so selecting a model
   * re-enters its Base URL / API key / level with the API key field empty
   * for generic catalog models. Persisted custom-provider models are the
   * exception: their provider-level endpoint and key are selected directly.
   */
  forceSetup?: boolean;
  /** Run a follow-up workflow after the setup form commits. */
  onComplete?: { kind: "specdev-coder" } | { kind: "specdev-coder-clarification" };
};

function gatewayProtocolForModel(model: ModelRef): LlmGatewayProtocol | undefined {
  if (model.api === "openai-completions") return "openai-compatible";
  if (model.api === "openai-responses") return "openai-responses";
  if (model.api === "anthropic-messages") return "anthropic-messages";
  return undefined;
}

/**
 * Select a model by reference string, handling ambiguity and setup.
 */
export function selectModel(
  reference: string,
  overrides: ModelSwitchOverrides,
  callbacks: ModelSwitcherCallbacks,
  options: ModelSelectOptions = {},
): void {
  const { openModelPicker, openProfileList, activateSavedProfile, commitModelSetup, startModelSetup } = callbacks;
  const forceSetup = options.forceSetup === true;

  const applyModel = (model: ModelRef) => {
    const hasOverrides = Boolean(overrides.baseUrl || overrides.apiKey || overrides.protocol);
    if (!hasOverrides && !forceSetup) {
      const store = loadProfileStoreSync();
      const reference = `${model.provider}/${model.id}`.toLowerCase();
      const savedProfiles = Object.entries(store?.profiles ?? {})
        .filter(([, profile]) => profile.model.toLowerCase() === reference)
        .map(([name]) => name);
      const activeProfile = store?.activeProfile;

      if (activeProfile && savedProfiles.includes(activeProfile)) {
        activateSavedProfile(activeProfile);
        return;
      }
      if (savedProfiles.length === 1) {
        activateSavedProfile(savedProfiles[0]!);
        return;
      }
      if (savedProfiles.length > 1) {
        openProfileList(savedProfiles);
        return;
      }
    }

    // A persisted custom-provider model already carries its provider's key and
    // endpoint. Reusing that provider-level configuration is intentional even
    // from the All models section; only generic catalog models force re-entry.
    if (!hasOverrides && (model.apiKey || model.keyless)) {
      const protocol = gatewayProtocolForModel(model);
      void commitModelSetup({
        model,
        baseUrl: model.baseUrl,
        apiKey: model.apiKey ?? "",
        field: "apiKey",
        ...(protocol ? { protocol } : {}),
        ...(options.onComplete ? { onComplete: options.onComplete } : {}),
      }, model.apiKey ?? "");
      return;
    }

    if (hasGatewayOverrides(overrides) && !forceSetup) {
      void commitModelSetup(
        {
          model,
          baseUrl: overrides.baseUrl!,
          apiKey: overrides.apiKey!,
          field: "apiKey",
          ...(overrides.protocol ? { protocol: overrides.protocol } : {}),
          ...(options.onComplete ? { onComplete: options.onComplete } : {}),
        },
        overrides.apiKey!,
      );
      return;
    }
    const setupOptions = {
      ...(forceSetup ? { forceSetup: true } : {}),
      ...(options.onComplete ? { onComplete: options.onComplete } : {}),
    };
    startModelSetup(model, overrides, Object.keys(setupOptions).length > 0 ? setupOptions : undefined);
  };

  const match = findExactModelReferenceMatch(reference, getAllModels());

  if (!match) {
    // An unknown id is a valid custom OpenAI-compatible model
    applyModel(resolveModel(reference, overrides.baseUrl, overrides.protocol));
    return;
  }

  if (match.ambiguous || !match.model) {
    openModelPicker(reference, match.matches);
    return;
  }

  applyModel(match.model);
}
