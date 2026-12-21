// `/goal` submission branch, lifted out of `AgentSessionApp`'s submit handler.
//
// The goal command is the only slash command that both mutates durable state
// (the goal store) and then re-enters the normal submission path with the
// objective as a plain prompt. Keeping that here means `handleSubmit` stays a
// thin router: it asks this module what to do and only acts on the answer.
//
// Contract: the caller has already matched `parseGoalCommand`, so this module
// owns every outcome from that point — notice-and-stop, detached background
// launch, or "run this prompt as a turn".

import type { Dispatch } from "react";
import {
  backgroundGoalNotice,
  goalNotice,
  launchBackgroundGoal,
  parseGoalCommand,
  type GoalCommand,
  type GoalFeatureConfig,
  type GoalSessionContext,
} from "../../goal/index.ts";
import { expandAtRefsText } from "../../at-refs.ts";
import { loadGlobalGoalWorkerLimitFromEnv } from "../../runtime/limits.ts";
import type { SubagentTaskRegistry } from "../../subagent/task-registry.ts";
import type { TuiAction } from "../state.ts";

export type GoalSubmitOutcome =
  /** The command was fully consumed (notice, launch, or rejection). */
  | { kind: "handled" }
  /** `/goal <objective>` registered the goal; run this prompt as a turn. */
  | { kind: "kickoff"; prompt: string };

export type GoalSubmitDeps = {
  dispatch: Dispatch<TuiAction>;
  /** Cleared up front so the command never lingers in the prompt. */
  setInput: (value: string) => void;
  goalConfig: GoalFeatureConfig;
  getGoalSession: () => GoalSessionContext | null;
  /** Live checkout the detached worker branches from. */
  projectCwd: string;
  /** Owner session for the detached worker's goal store. */
  conversationId: () => string;
  registry: SubagentTaskRegistry;
};

function notice(deps: GoalSubmitDeps, title: string, text: string): void {
  deps.dispatch({ type: "ADD_NOTICE", title, text });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Re-enter the submission path with the objective as a plain user prompt.
 *
 * Guard against self-reference: an objective like "goal fix the bug" would
 * parse as another `/goal` command and recurse forever. The bare word "goal"
 * only counts as a command at the start, so prefixing "Work on:" neutralizes
 * it while keeping the objective text intact for the model.
 */
function kickoffPromptFor(command: Extract<GoalCommand, { kind: "set" }>): string {
  return parseGoalCommand(command.objective)
    ? `Work on: ${command.objective}`
    : command.objective;
}

export async function handleGoalSubmit(
  command: GoalCommand,
  deps: GoalSubmitDeps,
): Promise<GoalSubmitOutcome> {
  const { dispatch, goalConfig, getGoalSession } = deps;
  deps.setInput("");

  if (!goalConfig.enabled) {
    notice(deps, "Goals", "Goals are disabled by MINI_AGENT_GOALS=0. Remove that override to enable them.");
    return { kind: "handled" };
  }
  const goalSession = getGoalSession();
  if (!goalSession) return { kind: "handled" };
  if (command.kind === "invalid") {
    notice(deps, "Goal", command.message);
    return { kind: "handled" };
  }

  try {
    if (command.kind === "status") {
      const current = await goalSession.manager.get();
      notice(deps, "Goal", goalNotice(current?.raw));
      return { kind: "handled" };
    }

    // A new goal objective is user-typed text: expand @file/@folder
    // references once, at set-time. The objective is persisted and re-injected
    // into every turn through goal steering, so expanding it here keeps the
    // stored goal model-ready (the expansion is idempotent, so later
    // prompt boundaries see no @refs left to resolve).
    const setCommand = command.kind === "set"
      ? { ...command, objective: await expandAtRefsText(command.objective, deps.projectCwd) }
      : command;
    const updated = setCommand.kind === "clear"
      ? await goalSession.manager.setFromUser({ clear: true })
      : setCommand.kind === "set"
        ? await goalSession.manager.setFromUser({
            objective: setCommand.objective,
            ...(setCommand.tokenBudget !== undefined ? { tokenBudget: setCommand.tokenBudget } : {}),
            ...(setCommand.completionCriteria !== undefined ? { completionCriteria: setCommand.completionCriteria } : {}),
          })
        : await goalSession.manager.setFromUser({ status: setCommand.status });
    notice(deps, "Goal", goalNotice(updated));

    // `--bg`: hand the goal to a detached worker in an isolated worktree
    // (bypass permissions). The foreground stays free; the session mutex keeps
    // this loop from double-steering the same goal.
    if (setCommand.kind === "set" && setCommand.background && updated) {
      try {
        const launch = await launchBackgroundGoal({
          cwd: deps.projectCwd,
          ownerSessionId: deps.conversationId(),
          objective: setCommand.objective,
          registry: deps.registry,
          store: goalSession.store,
          concurrencyLimit: loadGlobalGoalWorkerLimitFromEnv(),
        });
        notice(deps, "Goal", backgroundGoalNotice(launch));
      } catch (error) {
        notice(deps, "Goal", errorText(error));
      }
      return { kind: "handled" };
    }

    // Kick off execution right away: `setFromUser` has already armed the
    // "created"/"edited" steering intent, so the first model call sees the
    // goal context and goalRuntime drives automatic continuations.
    if (setCommand.kind === "set" && updated) {
      return { kind: "kickoff", prompt: kickoffPromptFor(setCommand) };
    }
  } catch (error) {
    notice(deps, "Goal", errorText(error));
  }

  // A failed `setFromUser` already reported its error; nothing to run.
  void dispatch;
  return { kind: "handled" };
}
