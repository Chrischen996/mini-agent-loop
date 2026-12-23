// Enter-key routing for the prompt: decision → side effects.
//
// `session/prompt-submit.ts` decides what Enter means given the active
// autocomplete overlay; this module performs it. Together they replace the
// branch ladder that used to be inline in the session component's `onSubmit`
// prop, which was untestable and mixed routing with I/O.
//
// Ordering is load-bearing: the overlay branches return before the prompt is
// submitted, and the diff branch clears the prompt *before* the async read so a
// slow git call cannot leave the typed text in the box.

import type { Dispatch } from "react";
import { GitWorkflow } from "../../git/workflow.ts";
import {
  resolvePromptSubmit,
  type PromptSubmitDecision,
  type PromptSubmitState,
} from "./prompt-submit.ts";
import type { TuiAction } from "../state.ts";

export type PromptSubmitHandlers = {
  dispatch: Dispatch<TuiAction>;
  /** Live workspace root for `git diff`. */
  cwd: string;
  setInput: (value: string) => void;
  setAcMode: (mode: PromptSubmitState["acMode"]) => void;
  acceptCommand: (index: number) => void;
  acceptFile: (index: number) => void;
  acceptSession: (index: number) => void;
  activateConfiguredProfile: (name: string) => void;
  addCustomModel: () => void;
  selectModel: (reference: string) => void;
  /** Records submitted text in the prompt history. */
  recordHistory: (value: string) => void;
  /** Runs the submitted prompt as a turn. */
  submit: (value: string) => void;
};

/** Applies one Enter decision. Returns true when the key was consumed. */
export function applyPromptSubmit(
  decision: PromptSubmitDecision,
  acIndex: number,
  handlers: PromptSubmitHandlers,
): boolean {
  switch (decision.kind) {
    case "ignore":
      return false;
    case "open-diff": {
      handlers.setAcMode(null);
      handlers.setInput("");
      if (!decision.path) return true;
      const path = decision.path;
      void new GitWorkflow(handlers.cwd).diffPath(path).then((diff) => {
        handlers.dispatch({ type: "ADD_NOTICE", title: `Git diff: ${path}`, text: diff });
      }).catch((error) => {
        handlers.dispatch({
          type: "ADD_NOTICE",
          title: "Git diff",
          text: error instanceof Error ? error.message : String(error),
        });
      });
      return true;
    }
    case "accept-command":
      handlers.acceptCommand(acIndex);
      return true;
    case "accept-file":
      handlers.acceptFile(acIndex);
      return true;
    case "accept-session":
      handlers.acceptSession(decision.index);
      return true;
    case "activate-profile":
      handlers.activateConfiguredProfile(decision.name);
      return true;
    case "add-custom-model":
      handlers.addCustomModel();
      return true;
    case "select-model":
      // Enter on the catalog side selects the model and forces the credential
      // form (Base URL → API key → model level). Tab stays the completion-only
      // path in useAutocomplete.
      handlers.selectModel(decision.reference);
      return true;
    case "submit":
      if (decision.recordHistory) handlers.recordHistory(decision.value);
      handlers.submit(decision.value);
      return true;
  }
}

/** One-shot helper for callers that hold the state and the handlers together. */
export function submitFromPrompt(
  state: PromptSubmitState,
  handlers: PromptSubmitHandlers,
): boolean {
  return applyPromptSubmit(resolvePromptSubmit(state), state.acIndex, handlers);
}
