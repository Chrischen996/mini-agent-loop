// Prompt submit routing.
//
// The Enter key does one of several things depending on which autocomplete
// overlay owns the prompt: accept a command, accept a file, activate a saved
// profile, switch the model, open a diff, or just submit the text. That branch
// ladder used to live inline in `AgentSessionApp`'s `onSubmit` prop, where it
// was unreachable from tests. It is pure here: the component maps the decision
// to side effects, and the ordering rules can be unit-tested directly.

import { isExactSlashCommand } from "../autocomplete.ts";
import { shouldAcceptAutocompleteOnEnter, type AcMode } from "../input-utils.ts";
import { modelCommandFromPickerInput, shouldSubmitTypedModelCommand } from "../model-command.ts";
import { isAddCustomModelRow, type ModelPickerSection } from "../model-picker.ts";
import type { CommandDef } from "../slash-commands.ts";
import type { CustomModelSetupState, ProfileSummary } from "../types.ts";
import { customModelChoiceOptions } from "../features/model-profile/add-custom-model.ts";

export type PromptSubmitState = {
  value: string;
  acMode: AcMode;
  acIndex: number;
  modelPickerSection: ModelPickerSection;
  cmdCandidates: readonly CommandDef[];
  configuredModelCandidates: readonly ProfileSummary[];
  modelCandidates: readonly string[];
  diffFiles: readonly string[];
  sessionCandidates?: readonly { id: string }[];
  sessionLoading?: boolean;
  /** Custom-model wizard state, when its wizard owns the prompt. */
  customModelSetup?: CustomModelSetupState;
};

export type PromptSubmitDecision =
  /** The overlay owns the screen; Enter is a no-op (e.g. the model setup forms). */
  | { kind: "ignore" }
  /** Open the highlighted workspace diff instead of submitting text. */
  | { kind: "open-diff"; path: string | undefined }
  /** Complete the highlighted command into the prompt. */
  | { kind: "accept-command" }
  /** Complete the highlighted file reference into the prompt. */
  | { kind: "accept-file" }
  /** Resume the highlighted saved session from the session-list picker. */
  | { kind: "accept-session"; index: number }
  /** Activate a saved profile from the picker's Configured models section. */
  | { kind: "activate-profile"; name: string }
  /** Start the Add custom model wizard from the catalog picker. */
  | { kind: "add-custom-model" }
  /** Select the highlighted catalog model (forces its credential form). */
  | { kind: "select-model"; reference: string }
  /** Submit this text as a prompt turn. */
  | { kind: "submit"; value: string; recordHistory: boolean };

/**
 * Decide what Enter means for the current overlay state.
 *
 * Order matters and mirrors the shipped behavior: the diff picker opens a
 * diff, the session picker resumes the highlighted session, then the
 * autocomplete overlays complete or submit, and plain text always falls
 * through to a normal turn.
 */
export function resolvePromptSubmit(state: PromptSubmitState): PromptSubmitDecision {
  const { value, acMode, acIndex, modelPickerSection } = state;

  // The custom-model wizard owns Enter for every form field. Its previous
  // model-picker candidates can still be present while React switches modes,
  // so never let those stale rows turn a form submission into a model select.
  if (acMode === "custom-model-setup") {
    // Choice fields (protocol, reasoning, thinkingLevel, thinkingFormat,
    // reasoningEffortSupport, targetModel) show a picker: an empty Enter
    // accepts the highlighted row, while typed text still wins so free-form
    // answers (level lists, model ids, numbers, or "all") keep working.
    const setup = state.customModelSetup;
    if (setup && !value.trim()) {
      const option = customModelChoiceOptions(setup)[setup.choiceIndex ?? 0];
      if (option) return { kind: "submit", value: option.value, recordHistory: false };
    }
    return { kind: "submit", value, recordHistory: false };
  }

  if (acMode === "session-list") {
    // Enter resumes the highlighted saved session (same target as Tab). While
    // the list is still loading — or empty — Enter is a no-op so a stale
    // index cannot point at nothing.
    if (state.sessionLoading || !state.sessionCandidates?.length) return { kind: "ignore" };
    return { kind: "accept-session", index: acIndex };
  }

  if (acMode === "workspace-diff-files") {
    return { kind: "open-diff", path: state.diffFiles[acIndex] };
  }

  if (shouldAcceptAutocompleteOnEnter(acMode)) {
    if (acMode === "command") {
      const selected = state.cmdCandidates[acIndex];
      if (selected && isExactSlashCommand(value, selected.name)) {
        return { kind: "submit", value, recordHistory: true };
      }
      return { kind: "accept-command" };
    }
    if (acMode === "file") return { kind: "accept-file" };

    if (acMode === "model-picker" && modelPickerSection === "configured") {
      const profile = state.configuredModelCandidates[acIndex];
      if (profile) return { kind: "activate-profile", name: profile.name };
      // Empty query on the configured side: stay in the picker.
      if (!value.trim()) return { kind: "ignore" };
    }
    // Treat the qualified sentinel as a wizard command before exact-model
    // routing. This prevents `custom/add-custom-model` from opening the
    // generic Configure model form when it arrives through a completed or
    // persisted picker value.
    const typedModelReference = value.trim().replace(/^\/model\s*/i, "");
    if ((acMode === "model" || acMode === "model-picker") && isAddCustomModelRow(typedModelReference)) {
      return { kind: "add-custom-model" };
    }
    if ((acMode === "model" || acMode === "model-picker") && shouldSubmitTypedModelCommand(value)) {
      // The picker holds the bare query; restore the command so Enter switches
      // the model instead of sending the reference as a prompt.
      return { kind: "submit", value: modelCommandFromPickerInput(value), recordHistory: true };
    }
    if (acMode === "model" || acMode === "model-picker") {
      const chosen = state.modelCandidates[acIndex];
      if (chosen && isAddCustomModelRow(chosen)) return { kind: "add-custom-model" };
    }
    if (acMode === "model-picker" && modelPickerSection === "configured") {
      return { kind: "ignore" };
    }
    const chosen = state.modelCandidates[acIndex];
    if (chosen) return { kind: "select-model", reference: chosen };
  }

  const recordHistory =
    acMode === null || acMode === "command" || acMode === "model" || acMode === "model-picker";
  return { kind: "submit", value, recordHistory };
}
