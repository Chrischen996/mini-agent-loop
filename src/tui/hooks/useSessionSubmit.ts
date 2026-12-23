// The session's submit pipeline: one prompt in, one turn (or a local command).
//
// This is the router that used to be a 285-line `useCallback` in the session
// component. The order below is load-bearing and preserved exactly:
//
//   1. `/now` steering (must win over the busy branch, or the literal text is
//      queued for the model),
//   2. busy + empty input → "send immediately" drain of the queue,
//   3. empty input guard (an empty API-key form step and pending images are the
//      only legitimate empty submissions),
//   4. `/dashboard`,
//   5. `/goal` (may return a kickoff prompt),
//   6. busy → queue (a goal kickoff queues with its own notice),
//   7. `/model` profile + setup form steps,
//   8. goal kickoff re-entry,
//   9. slash-command cascade,
//  10. `runSessionTurn`.
//
// Every value is read through the ref bundle, so the returned callback keeps a
// stable identity for the queue and startup effects that depend on it.

import { useCallback, useRef } from "react";
import type { Dispatch, MutableRefObject } from "react";
import { parseGoalCommand } from "../../goal/index.ts";
import { runCommandCascade, type CommandCascadeContext } from "../session/command-cascade.ts";
import { runSessionTurn, type TurnExecutionContext } from "../session/turn-execution.ts";
import { handleGoalSubmit } from "../session/goal-submit.ts";
import { handleProfileSubmit } from "../session/profile-submit.ts";
import type { AgentMessage } from "../../types.ts";
import type { PromptQueue } from "../prompt-queue.ts";
import type { AcMode } from "../input-utils.ts";
import type { TuiAction, TuiState } from "../state.ts";
import type { ModelSetupState, PendingProfileSetup, ProfileListState } from "../types.ts";

export type UseSessionSubmitOptions = {
  getState: () => TuiState;
  dispatch: Dispatch<TuiAction>;
  setInput: (value: string) => void;
  queue: PromptQueue;
  /** Re-enters this pipeline for goal kickoff and `/now` rewrites. */
  submitRef: MutableRefObject<(text: string) => Promise<void>>;
  jumpToBottom: () => void;
  onOpenDashboard: () => void;
  sendNowWhileBusy: (text?: string) => boolean;
  /** Foreground command is blocked on a user/sendable wait. */
  foregroundCommandWaiting: boolean;
  sendableWaitWaiting: boolean;
  sendNowPendingRef: MutableRefObject<boolean>;

  steering: {
    submitSteerCommand: (text: string) => { kind: "not-steer" } | { kind: "handled" } | { kind: "start-turn"; text: string };
    takeSteeringMessages: () => string[];
  };

  acMode: AcMode;
  acModeRef: MutableRefObject<AcMode>;
  modelSetupRef: MutableRefObject<ModelSetupState | undefined>;
  pendingProfileSetup: PendingProfileSetup | null;
  profileListState: ProfileListState | null;
  setAcMode: (mode: AcMode) => void;
  setModelSetup: (state: ModelSetupState | undefined) => void;
  setPendingProfileSetup: (state: PendingProfileSetup | null) => void;
  clearAc: () => void;
  submitCustomModel: (value: string) => Promise<boolean>;

  goalConfig: TurnExecutionContext["goalConfig"];
  getGoalSession: TurnExecutionContext["getGoalSession"];
  projectCwd: string;
  conversationId: () => string;
  registry: TurnExecutionContext["subagentTaskRegistry"];

  commandCascadeContextRef: MutableRefObject<CommandCascadeContext>;

  /** The turn context minus the per-submission fields set below. */
  turnContext: Omit<TurnExecutionContext, "trimmed" | "planTurnOverride" | "takeSteeringMessages">;
  pendingImagesRef: MutableRefObject<readonly unknown[]>;
};

export function useSessionSubmit(options: UseSessionSubmitOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  return useCallback(async (text: string) => {
    const o = optionsRef.current;
    const trimmed = text.trim();
    const goalCommand = parseGoalCommand(trimmed);
    // `/goal <objective>` registers the goal AND immediately starts a real
    // agent turn with the objective as the prompt (previously it only set
    // state and waited for the next message). Pure management subcommands
    // (status/clear/pause/resume/complete) keep their notice-only behavior.
    let goalKickoffPrompt: string | undefined;
    const customModelSetupActive = o.acModeRef.current === "custom-model-setup";
    if (customModelSetupActive && await o.submitCustomModel(trimmed)) {
      return;
    }
    const allowEmptyModelSetupSubmit =
      o.acModeRef.current === "model-setup" &&
      (o.modelSetupRef.current?.field === "apiKey" || o.modelSetupRef.current?.field === "protocol");
    const hasPendingImages = o.pendingImagesRef.current.length > 0;

    // `/now <message>` is the text entry point for mid-turn steering, so the
    // capability survives terminals that cannot tell Ctrl+Enter from Enter.
    // Resolved before the busy branch below, which returns early and would
    // otherwise enqueue the literal "/now ..." text for the model.
    const steerSubmit = o.steering.submitSteerCommand(trimmed);
    if (steerSubmit.kind === "handled") return;
    if (steerSubmit.kind === "start-turn") {
      // Idle: the prefix is only a hint, so run it as an ordinary turn. The
      // payload shrinks each pass, so repeated `/now` prefixes terminate.
      return o.submitRef.current(steerSubmit.text);
    }

    if (o.getState().busy && !trimmed && !o.queue.isEmpty) {
      o.sendNowWhileBusy();
      return;
    }
    if (!trimmed && !allowEmptyModelSetupSubmit && !hasPendingImages) return;

    o.jumpToBottom();

    if (trimmed === "/dashboard") {
      o.onOpenDashboard();
      o.setAcMode(null);
      o.setInput("");
      return;
    }

    if (goalCommand) {
      const outcome = await handleGoalSubmit(goalCommand, {
        dispatch: o.dispatch,
        setInput: o.setInput,
        goalConfig: o.goalConfig,
        getGoalSession: o.getGoalSession,
        projectCwd: o.projectCwd,
        conversationId: o.conversationId,
        registry: o.registry,
      });
      if (outcome.kind === "handled") return;
      goalKickoffPrompt = outcome.prompt;
    }

    if (o.getState().busy) {
      // Busy + explicit `/goal <objective>`: the goal is already registered
      // (the branch above ran setFromUser). Queue the objective as a normal
      // prompt so it executes when the current turn ends, with goal steering
      // attached, instead of aborting or overlapping the in-flight turn.
      if (goalKickoffPrompt !== undefined) {
        o.queue.push(goalKickoffPrompt);
        o.dispatch({
          type: "ADD_NOTICE",
          title: "Goal",
          text: "A turn is already running; the goal objective was queued and will start when it finishes.",
        });
        o.setInput("");
        return;
      }
      if (trimmed) {
        const sendableWait = o.foregroundCommandWaiting || o.sendableWaitWaiting;
        if (sendableWait && o.queue.isEmpty && !o.sendNowPendingRef.current) {
          o.sendNowWhileBusy(trimmed);
          return;
        }
        o.queue.push(trimmed);
        o.setInput("");
      }
      return;
    }

    const profileOutcome = await handleProfileSubmit({
      trimmed,
      acMode: o.acMode,
      acModeRef: o.acModeRef,
      modelSetupRef: o.modelSetupRef,
      pendingProfileSetup: o.pendingProfileSetup,
      profileListState: o.profileListState,
      llm: o.turnContext.llm,
      llmRef: o.turnContext.llmRef,
      historyRef: o.turnContext.historyRef as MutableRefObject<AgentMessage[]>,
      dispatch: o.dispatch,
      setLlm: o.turnContext.setLlm,
      setInput: o.setInput,
      setAcMode: o.setAcMode,
      setModelSetup: o.setModelSetup,
      setPendingProfileSetup: o.setPendingProfileSetup,
      clearAc: o.clearAc,
      persistSessionSnapshot: o.turnContext.persistSessionSnapshot,
    });
    if (profileOutcome.handled) return;

    o.clearAc();

    // Goal kickoff: re-enter the normal submission path with the objective as
    // a plain prompt. The goal is already registered and its "created"
    // steering intent armed, so this turn injects goal context and the
    // goalRuntime drives automatic continuations. Recursion terminates: the
    // objective is plain text, so parseGoalCommand returns undefined.
    if (goalKickoffPrompt !== undefined) {
      return o.submitRef.current(goalKickoffPrompt);
    }

    const cascade = await runCommandCascade(o.commandCascadeContextRef.current, trimmed);
    if (cascade.handled) return;
    if ("ownsForegroundCommand" in cascade && cascade.ownsForegroundCommand) {
      // The cascade already ran the local command to completion and any
      // concurrent submissions were queued by the command layer itself.
      return;
    }
    const planTurnOverride = cascade.planTurnOverride;

    const pendingImgs = planTurnOverride ? [] : [...o.pendingImagesRef.current];
    if (!planTurnOverride && !trimmed && pendingImgs.length === 0) {
      o.setInput("");
      return;
    }

    await runSessionTurn({
      ...o.turnContext,
      trimmed,
      planTurnOverride,
      takeSteeringMessages: o.steering.takeSteeringMessages,
    });
  }, []);
}
