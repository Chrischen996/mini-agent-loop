// `/spec` and `/spec-run` — requirement confirmation, execution and review.
//
// The pure decision logic lives in `src/requirement/` (prompt building,
// acceptance-criteria parsing, the coder→review round loop). This module only
// does the parts that need workspace I/O and session state:
//
//   - recognise the two slash commands (`parseRequirementCommand`),
//   - report a missing coder model instead of silently falling back to the
//     current model (`missingCoderModelNotice`),
//   - drive one `/spec-run` execution: coder under bypass permissions,
//     reviewer read-only, and the permission mode restored on every exit path
//     (`runSpecCommand`).
//
// Invariants (do not weaken):
//   - the coder never runs on the planning model by accident: without
//     `/model-role coder <profile>` the command stops and explains how to set it;
//   - the reviewer runs with plan (read-only) permissions and the `reviewer`
//     sub-agent profile, so it cannot modify the workspace;
//   - the previous permission mode is restored in a `finally`, on success,
//     failure and cancellation alike;
//   - the acceptance verdict is appended to the main session history, so the
//     next planning turn sees what passed and what did not.

import { contentAsString } from "../content.ts";
import type { LlmConfig } from "../llm/index.ts";
import type { AgentMessage } from "../types.ts";
import type { PermissionManager, PermissionMode } from "../permissions.ts";
import type { Dispatch, MutableRefObject } from "react";
import { loadPlanDocument } from "../plan/index.ts";
import { buildSpecExecutionPrompt, parseAcceptanceCriteria, SPEC_CLARIFY_SUFFIX } from "../requirement/spec.ts";
import { runRequirementLoop, type LoopResult } from "../requirement/session.ts";
import type { CriterionJudgement } from "../requirement/loop.ts";
import { loadProfileStore, resolveProfileStorePath } from "../profile-store.ts";
import type { TuiAction } from "./state.ts";

/**
 * A pending plan/spec capture for the turn that is about to run.
 *
 * `kind` decides what `finalizePlanCapture` does with the assistant answer: a
 * plain `plan` is always saved, a `spec` is only saved once the answer contains
 * acceptance criteria (a clarification-only answer must not create a plan).
 */
export type PlanCapture = { prompt: string; kind?: "plan" | "spec" };

export type RequirementCommand =
  | { kind: "spec"; task: string; prompt: string }
  | { kind: "run" }
  | { kind: "invalid"; text: string };

export const SPEC_USAGE = "Usage: /spec <requirement>";

/** Notice shown when `/spec <task>` produced a saved spec. */
export function specSavedNotice(): string {
  return [
    "Spec saved with its acceptance criteria.",
    "Next: /spec-run runs it with the coder model and reviews each criterion.",
  ].join("\n");
}

/** Notice shown when a spec turn only asked questions and saved nothing. */
export function specNotSavedNotice(): string {
  return [
    "No plan saved: the answer contained no ## 验收标准 (acceptance criteria).",
    "A specification needs at least one checkable criterion before it can be executed.",
    "Answer the questions above, then run /spec <requirement> again with the full requirement.",
  ].join("\n");
}

/** Notice shown when `/spec-run` has no coder model bound for this conversation. */
export function missingCoderModelNotice(profileNames: readonly string[]): string {
  const choices = profileNames.length > 0
    ? profileNames.map((name) => `  ${name}`).join("\n")
    : "  (no saved model profiles)";
  return [
    "No coder model is set for this conversation.",
    "The executor never falls back to the planning model.",
    "",
    "Set one with: /model-role coder <profile>",
    "",
    `Saved profiles (${resolveProfileStorePath()}):`,
    choices,
  ].join("\n");
}

/** Notice shown when `/spec-run` has no saved spec to execute. */
export function missingSpecNotice(): string {
  return "No saved spec. Run /spec <requirement> first.";
}

/** Notice shown when the saved plan has no acceptance criteria. */
export function specWithoutCriteriaNotice(): string {
  return [
    "The saved plan has no ## 验收标准 (acceptance criteria), so nothing can be judged.",
    "Re-run /spec <requirement> and make sure the answer lists checkable criteria.",
  ].join("\n");
}

/**
 * Recognise `/spec` and `/spec-run`.
 *
 * `/spec-run` is spelled with a dash, so the `/spec` pattern stops at
 * whitespace and cannot swallow it.
 */
export function parseRequirementCommand(input: string): RequirementCommand | undefined {
  const trimmed = input.trim();
  const spec = trimmed.match(/^\/spec(?:\s+([\s\S]+))?$/i);
  if (spec) {
    const task = (spec[1] ?? "").trim();
    if (!task) return { kind: "invalid", text: SPEC_USAGE };
    return {
      kind: "spec",
      task,
      prompt: `${task}${SPEC_CLARIFY_SUFFIX}`,
    };
  }
  if (/^\/spec-run$/i.test(trimmed)) return { kind: "run" };
  return undefined;
}

export type SpecRunDeps = {
  cwd: string;
  dispatch: Dispatch<TuiAction>;
  setInput: (value: string) => void;
  historyRef: MutableRefObject<AgentMessage[]>;
  localRoleLlmConfigsRef: MutableRefObject<Record<string, LlmConfig>>;
  getPermissionManager: () => PermissionManager;
  runDirectToolRef: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  persistSessionSnapshot: (messages: AgentMessage[], config?: LlmConfig) => Promise<void>;
};

/** Extract the text (and error flag) of a direct `subagent` tool call. */
function readSubagentResult(value: unknown): { text: string; isError: boolean } {
  if (!value || typeof value !== "object") return { text: "", isError: true };
  const result = (value as { result?: unknown }).result;
  if (!result || typeof result !== "object") return { text: "", isError: true };
  const { content, isError } = result as { content?: unknown; isError?: unknown };
  const text = typeof content === "string" ? content : contentAsString(content as never);
  return { text, isError: isError === true };
}

/** One line per criterion, in the same shape the reviewer saw. */
function formatVerdict(criteria: string[], judgements: CriterionJudgement[] | undefined): string {
  return criteria
    .map((criterion, index) => {
      const verdict = judgements?.find((item) => item.criterion.trim() === criterion.trim());
      const mark = verdict?.passed ? "PASS" : "FAIL";
      const evidence = verdict?.evidence?.trim();
      return `${index + 1}. [${mark}] ${criterion}${evidence ? ` — ${evidence}` : ""}`;
    })
    .join("\n");
}

/** Result shape reported back into the session. */
function describeResult(result: LoopResult, criteria: string[]): {
  status: "completed" | "gaps" | "cancelled";
  title: string;
  summary: string;
  detail: string;
} {
  if (result.kind === "done") {
    return {
      status: "completed",
      title: "Spec complete",
      summary: `Every acceptance criterion passed after ${result.rounds} round(s).`,
      detail: formatVerdict(criteria, result.judgements),
    };
  }
  if (result.kind === "gap-report") {
    const gaps = result.gaps.filter((gap) => !gap.passed).length;
    return {
      status: "gaps",
      title: "Spec gaps",
      summary: `${gaps} acceptance criterion/criteria still fail after ${result.rounds} round(s).`,
      detail: formatVerdict(criteria, result.gaps.map((gap) => ({ ...gap, passed: false }))),
    };
  }
  return {
    status: "cancelled",
    title: "Spec cancelled",
    summary: `The spec run was cancelled after ${result.rounds} round(s); nothing was marked complete.`,
    detail: formatVerdict(criteria, undefined),
  };
}

/**
 * Append the acceptance verdict to the main session history.
 *
 * The conclusion is a model-visible session event, not a transcript-only
 * notice: the planning model must see which criteria passed before it reports
 * the requirement as met.
 */
function appendVerdictToHistory(
  deps: SpecRunDeps,
  requirement: string,
  criteria: string[],
  described: ReturnType<typeof describeResult>,
): void {
  const body = [
    "<system-reminder>",
    `Spec run for "${requirement.slice(0, 120)}" finished: ${described.status}.`,
    "Treat a PASS below as evidence checked by the read-only reviewer, and a FAIL as remaining work.",
    "</system-reminder>",
    described.summary,
    "",
    described.detail,
  ].join("\n");
  deps.historyRef.current = [...deps.historyRef.current, { role: "user", content: body }];
}

/**
 * Execute the saved spec: coder rounds under `bypass`, read-only review rounds,
 * then the verdict written back into the session.
 *
 * Permission mode is switched per call and always restored in `finally`, so a
 * failed, aborted or partially-completed run cannot leave the session elevated.
 */
export async function runSpecCommand(deps: SpecRunDeps): Promise<void> {
  const { dispatch, cwd } = deps;
  const notify = (title: string, text: string): void => {
    dispatch({ type: "ADD_NOTICE", title, text });
  };

  const coderConfig = deps.localRoleLlmConfigsRef.current.coder;
  if (!coderConfig) {
    deps.setInput("");
    let profileNames: string[] = [];
    try {
      const store = await loadProfileStore();
      profileNames = Object.keys(store.profiles);
    } catch {
      profileNames = [];
    }
    notify("Spec", missingCoderModelNotice(profileNames));
    return;
  }

  let document;
  try {
    document = await loadPlanDocument(cwd);
  } catch (error) {
    deps.setInput("");
    notify("Spec error", error instanceof Error ? error.message : String(error));
    return;
  }
  if (!document) {
    deps.setInput("");
    notify("Spec", missingSpecNotice());
    return;
  }
  const criteria = parseAcceptanceCriteria(document.rawMarkdown);
  if (criteria.length === 0) {
    deps.setInput("");
    notify("Spec", specWithoutCriteriaNotice());
    return;
  }

  deps.setInput("");
  const requirement = document.prompt;
  const permissionManager = deps.getPermissionManager();
  const previousMode: PermissionMode = permissionManager.getMode();

  const useMode = (mode: PermissionMode): void => {
    if (permissionManager.getMode() === mode) return;
    permissionManager.setMode(mode);
    dispatch({ type: "SET_PERMISSION_MODE", mode });
  };

  const callSubagent = async (profile: "coder" | "reviewer", task: string): Promise<string> => {
    const raw = await deps.runDirectToolRef("subagent", {
      profile,
      task,
      runInBackground: false,
    });
    const { text, isError } = readSubagentResult(raw);
    if (isError) throw new Error(text || `${profile} sub-agent failed`);
    return text;
  };

  notify(
    "Spec run",
    `Running ${criteria.length} acceptance criterion/criteria with the coder model ${coderConfig.model}.`,
  );

  try {
    // Round 1 hands the coder the requirement together with every criterion,
    // so it knows what will be judged. Later rounds receive the gap-retry
    // prompt, which already names only the unmet criteria.
    let coderRound = 0;
    const result = await runRequirementLoop({
      task: requirement,
      criteria,
      runCoder: async (prompt) => {
        // The executor needs write permissions; the plan-mode default would
        // reject every edit.
        useMode("bypass");
        coderRound += 1;
        return callSubagent(
          "coder",
          coderRound === 1 ? buildSpecExecutionPrompt(requirement, criteria) : prompt,
        );
      },
      runReview: async (prompt) => {
        // The reviewer must never be able to modify the workspace, even though
        // its profile is already read-only.
        useMode("plan");
        return callSubagent("reviewer", prompt);
      },
    });
    const described = describeResult(result, criteria);
    appendVerdictToHistory(deps, requirement, criteria, described);
    notify(described.title, `${described.summary}\n\n${described.detail}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const described = {
      status: "cancelled" as const,
      title: "Spec failed",
      summary: `The spec run stopped with an error: ${message}`,
      detail: formatVerdict(criteria, undefined),
    };
    // A crash is not a verdict: record it as not-passing, never as success.
    appendVerdictToHistory(deps, requirement, criteria, described);
    notify(described.title, `${described.summary}\n\n${described.detail}`);
  } finally {
    // Restore on every exit path: success, failure, cancellation.
    if (permissionManager.getMode() !== previousMode) {
      permissionManager.setMode(previousMode);
      dispatch({ type: "SET_PERMISSION_MODE", mode: previousMode });
    }
    try {
      await deps.persistSessionSnapshot(deps.historyRef.current);
    } catch {
      // Persistence is best-effort; the verdict is already in memory.
    }
  }
}
