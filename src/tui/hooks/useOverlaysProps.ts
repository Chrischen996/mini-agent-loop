// View model for the autocomplete/picker overlays.
//
// `Overlays` takes ~30 flat props, most of which are direct pass-throughs from
// `useAutocomplete` plus the effort slider state. Assembling them inline made
// the session component's return statement carry a block that is purely
// mechanical mapping.
//
// Two details are load-bearing and preserved here:
//   - `fileCandidates` switches to the workspace-diff list while that picker
//     owns the prompt, so the diff picker reuses the file autocomplete view;
//   - the effort slider's selected index follows the *previewed* level while
//     the user moves it, falling back to the committed level.

import { useMemo } from "react";
import type { Overlays } from "../components/Overlays.tsx";
import type { AcMode } from "../input-utils.ts";
import type { InputStore } from "../input-store.ts";
import type { CommandDef } from "../slash-commands.ts";
import type { ModelPickerSection } from "../model-picker.ts";
import type { ModelThinkingLevel } from "../../pi-ai/types.ts";
import type { PersistedSessionMeta } from "../../session-store.ts";
import type { CustomModelSetupState, ModelSetupState, PendingProfileSetup, ProfileListState, ProfileSummary } from "../types.ts";
import type { ResumeMessageCandidate } from "../session-serialization.ts";

type OverlaysProps = React.ComponentProps<typeof Overlays>;

export type UseOverlaysPropsOptions = {
  acMode: AcMode;
  inputStore: InputStore;
  acIndex: number;
  cmdCandidates: CommandDef[];
  fileCandidates: string[];
  diffFileCandidates: string[];
  fileFragment: string;
  modelCandidates: string[];
  configuredModelCandidates: ProfileSummary[];
  modelPickerSection: ModelPickerSection;
  sessionCandidates: PersistedSessionMeta[];
  sessionCommand: OverlaysProps["sessionCommand"];
  sessionLoading: boolean;
  resumeMessageCandidates?: ResumeMessageCandidate[];
  modelContextWindows: Record<string, number>;
  modelQuery: string;
  currentModel: string;
  modelSetup: ModelSetupState | undefined;
  customModelSetup: CustomModelSetupState | undefined;
  pendingProfileSetup: PendingProfileSetup | null;
  profileListState: ProfileListState | null;
  pickerItemRows: number;
  termWidth: number;
  effortLevels: readonly ModelThinkingLevel[];
  effortLabels: OverlaysProps["effortLabels"];
  effortPreviewLevel: ModelThinkingLevel | undefined;
  effortSelectedIndex: number;
  onEffortPreview: (level: ModelThinkingLevel) => void;
  onEffortConfirm: (level: ModelThinkingLevel) => void;
  onEffortCancel: () => void;
};

export function useOverlaysProps(o: UseOverlaysPropsOptions): OverlaysProps {
  const {
    acMode, inputStore, acIndex, cmdCandidates, fileCandidates, diffFileCandidates,
    fileFragment, modelCandidates, configuredModelCandidates, modelPickerSection,
    sessionCandidates, sessionCommand, sessionLoading, resumeMessageCandidates,
    modelContextWindows, modelQuery, currentModel, modelSetup, customModelSetup, pendingProfileSetup,
    profileListState, pickerItemRows, termWidth, effortLevels, effortLabels,
    effortPreviewLevel, effortSelectedIndex, onEffortPreview, onEffortConfirm,
    onEffortCancel,
  } = o;

  return useMemo<OverlaysProps>(() => ({
    acMode,
    inputStore,
    acIndex,
    cmdCandidates,
    // The workspace-diff picker reuses the file autocomplete view.
    fileCandidates: acMode === "workspace-diff-files" ? diffFileCandidates : fileCandidates,
    fileFragment,
    modelCandidates,
    configuredModelCandidates,
    modelPickerSection,
    sessionCandidates,
    ...(sessionCommand ? { sessionCommand } : {}),
    sessionLoading,
    ...(resumeMessageCandidates ? { resumeMessageCandidates } : {}),
    modelContextWindows,
    modelQuery,
    currentModel,
    ...(modelSetup ? { modelSetup } : {}),
    ...(customModelSetup ? { customModelSetup } : {}),
    pendingProfileSetup,
    profileListState,
    pickerItemRows,
    width: termWidth,
    effortLevels,
    effortLabels,
    // Follow the previewed level while the slider moves; fall back to the
    // committed level when nothing is being previewed.
    effortSelectedIndex: effortPreviewLevel !== undefined
      ? Math.max(0, effortLevels.indexOf(effortPreviewLevel))
      : effortSelectedIndex,
    termWidth,
    onEffortPreview,
    onEffortConfirm,
    onEffortCancel,
  }), [
    acMode, inputStore, acIndex, cmdCandidates, fileCandidates, diffFileCandidates,
    fileFragment, modelCandidates, configuredModelCandidates, modelPickerSection,
    sessionCandidates, sessionCommand, sessionLoading, resumeMessageCandidates,
    modelContextWindows, modelQuery, currentModel, modelSetup, customModelSetup, pendingProfileSetup,
    profileListState, pickerItemRows, termWidth, effortLevels, effortLabels,
    effortPreviewLevel, effortSelectedIndex, onEffortPreview, onEffortConfirm,
    onEffortCancel,
  ]);
}
