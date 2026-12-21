// The prompt's Enter handler, wired once.
//
// `applyPromptSubmit` performs a decision; this hook supplies the live values
// and handlers it needs and returns a single stable callback for
// `PromptInput.onSubmit`. Keeping it out of the session component means the
// footer wiring stays a prop list instead of an inline closure with five
// branches.

import { useCallback, useRef } from "react";
import type { Dispatch } from "react";
import { applyPromptSubmit } from "../session/prompt-submit-effects.ts";
import { resolvePromptSubmit } from "../session/prompt-submit.ts";
import type { AcMode } from "../input-utils.ts";
import type { CommandDef } from "../slash-commands.ts";
import type { ModelPickerSection } from "../model-picker.ts";
import type { TuiAction } from "../state.ts";
import type { CustomModelSetupState, ProfileSummary } from "../types.ts";
import type { PersistedSessionMeta } from "../../session-store.ts";

export type UsePromptSubmitOptions = {
  dispatch: Dispatch<TuiAction>;
  cwd: string;
  setInput: (value: string) => void;
  setAcMode: (mode: AcMode) => void;
  acMode: AcMode;
  acIndex: number;
  modelPickerSection: ModelPickerSection;
  cmdCandidates: readonly CommandDef[];
  configuredModelCandidates: readonly ProfileSummary[];
  modelCandidates: readonly string[];
  sessionCandidates?: readonly PersistedSessionMeta[];
  sessionLoading?: boolean;
  /** Custom-model wizard state, when its wizard owns the prompt. */
  customModelSetup?: CustomModelSetupState;
  /** Live workspace diff list, read at submit time. */
  getDiffFiles: () => readonly string[];
  acceptCommand: (index: number) => void;
  acceptFile: (index: number) => void;
  acceptSession: (index: number) => void;
  activateConfiguredProfile: (name: string) => void;
  addCustomModel: () => void;
  selectModel: (reference: string) => void;
  recordHistory: (value: string) => void;
  submit: (value: string) => void;
};

export function usePromptSubmit(options: UsePromptSubmitOptions): (value: string) => void {
  const ref = useRef(options);
  ref.current = options;

  return useCallback((value: string) => {
    const o = ref.current;
    applyPromptSubmit(
      resolvePromptSubmit({
        value,
        acMode: o.acMode,
        acIndex: o.acIndex,
        modelPickerSection: o.modelPickerSection,
        cmdCandidates: o.cmdCandidates,
        configuredModelCandidates: o.configuredModelCandidates,
        modelCandidates: o.modelCandidates,
        sessionCandidates: o.sessionCandidates,
        sessionLoading: o.sessionLoading,
        diffFiles: o.getDiffFiles(),
        customModelSetup: o.customModelSetup,
      }),
      o.acIndex,
      {
        dispatch: o.dispatch,
        cwd: o.cwd,
        setInput: o.setInput,
        setAcMode: o.setAcMode,
        acceptCommand: o.acceptCommand,
        acceptFile: o.acceptFile,
        acceptSession: o.acceptSession,
        activateConfiguredProfile: o.activateConfiguredProfile,
        addCustomModel: o.addCustomModel,
        selectModel: o.selectModel,
        recordHistory: o.recordHistory,
        submit: o.submit,
      },
    );
  }, []);
}
