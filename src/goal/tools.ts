import type { Tool, ToolResult } from "../tools/types.ts";
import type { GoalManager } from "./manager.ts";
import type { GoalBackgroundLauncher } from "./config.ts";
import { goalSnapshot, type GoalSnapshot } from "./types.ts";

export const GET_GOAL_TOOL_NAME = "get_goal";
export const CREATE_GOAL_TOOL_NAME = "create_goal";
export const UPDATE_GOAL_TOOL_NAME = "update_goal";
export const VERIFY_GOAL_TOOL_NAME = "verify_goal";

function result(value: unknown, isError = false): ToolResult {
  return { content: JSON.stringify(value), ...(isError ? { isError: true } : {}) };
}

function failure(message: string): ToolResult {
  return result({ error: message }, true);
}

function snapshotResponse(goal: GoalSnapshot | undefined, completionBudgetReport?: string) {
  return {
    goal: goal ?? null,
    remainingTokens: goal?.remainingTokens ?? null,
    ...(completionBudgetReport ? { completionBudgetReport } : {}),
  };
}

/** Session-scoped goal tools. All failures become isError tool results, never loop crashes. */
export function createGoalTools(
  manager: GoalManager,
  options: { launchBackground?: GoalBackgroundLauncher } = {},
): Tool[] {
  const getTool: Tool = {
    name: GET_GOAL_TOOL_NAME,
    description: "Get the current goal for this thread, including status, budgets, token and elapsed-time usage, and remaining token budget.",
    source: { kind: "local" },
    annotations: { readOnlyHint: true, idempotentHint: true },
    capabilities: {
      readWorkspace: false, writeWorkspace: false, executeProcess: false,
      network: false, externalData: false, destructive: false, requiresApproval: false,
    },
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(): Promise<ToolResult> {
      try {
        const goal = await manager.get();
        return result(snapshotResponse(goal ? goalSnapshot(goal.raw) : undefined));
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const createTool: Tool = {
    name: CREATE_GOAL_TOOL_NAME,
    description: "Create a goal only when explicitly requested by the user or system/developer instructions; do not infer goals from ordinary tasks.\nSet token_budget only when an explicit token budget is requested. Fails if an unfinished goal exists; use update_goal only for status.\nSet background=true to hand the goal to a detached background worker when the user asked for background/parallel execution, or when the objective is a long autonomous job that should not block this conversation. The worker runs fully autonomous (bypass permissions) inside an isolated git worktree on its own branch; this conversation stays free and the result reports the branch to merge. Requires a clean git repository. Omit background (foreground) for interactive or short work.",
    source: { kind: "local" },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    capabilities: {
      readWorkspace: false, writeWorkspace: false, executeProcess: false,
      network: false, externalData: false, destructive: false, requiresApproval: false,
    },
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        objective: {
          type: "string",
          description: "Required. The concrete objective to start pursuing. This starts a new active goal when no goal exists or replaces the current goal when it is complete.",
        },
        token_budget: {
          type: "integer",
          minimum: 1,
          description: "Positive token budget for the new goal. Omit unless explicitly requested.",
        },
        completion_criteria: {
          type: "array",
          description: "Concrete, independently checkable conditions that must all pass before the goal can be completed. Defaults to the objective as one criterion.",
          items: { type: "string", minLength: 1, maxLength: 500 },
          minItems: 1,
          maxItems: 20,
        },
        background: {
          type: "boolean",
          description: "Run the goal as a detached background worker in an isolated git worktree with bypass permissions. Use when the user asked for background execution or the objective is a long autonomous job; the conversation stays free. Requires a clean git repository.",
        },
      },
      required: ["objective"],
    },
    async execute(args): Promise<ToolResult> {
      try {
        const objective = args.objective as string;
        const tokenBudget = args.token_budget as number | undefined;
        const completionCriteria = args.completion_criteria as string[] | undefined;
        const goal = await manager.createFromModel(objective, tokenBudget, completionCriteria);
        // Model-initiated background handoff: the goal is registered first
        // (so the worker binds to it), then the host launcher forks the
        // detached worktree worker. On launch failure the goal is marked
        // blocked so the foreground mutex never strands.
        if (args.background === true) {
          if (!options.launchBackground) {
            await manager.updateFromModel("blocked").catch(() => undefined);
            return failure("Background goals are not available in this host (no detached runner). The goal was created but marked blocked; continue in the foreground or ask the user to run /goal with --bg.");
          }
          try {
            const launch = await options.launchBackground({
              objective,
              ...(tokenBudget !== undefined ? { tokenBudget } : {}),
            });
            return result({
              ...snapshotResponse(goalSnapshot(goal)),
              background: {
                taskId: launch.taskId,
                worktreeDir: launch.worktreeDir,
                branch: launch.branch,
              },
              note: "Goal handed to a detached background worker in an isolated worktree (bypass permissions). Do not keep working on this objective in this conversation; the worker owns it. Inspect with subagent_output/subagent_wait; the completion report names the branch to merge.",
            });
          } catch (error) {
            await manager.updateFromModel("blocked").catch(() => undefined);
            return failure(`Background launch failed: ${error instanceof Error ? error.message : String(error)}. The goal was marked blocked; retry without background or ask the user to commit/stash first.`);
          }
        }
        return result(snapshotResponse(goalSnapshot(goal)));
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const updateTool: Tool = {
    name: UPDATE_GOAL_TOOL_NAME,
    description: "Update the existing goal. A goal can be marked complete only after verify_goal passes every stored completion criterion with concrete evidence. Set status to `paused` only at the user's explicit request. Set status to `blocked` only after the same blocker recurs for at least three consecutive goal turns and prevents meaningful progress. Do not use blocked for difficulty or uncertainty. Budget limits take precedence. Report final usage when completing a budgeted goal.",
    source: { kind: "local" },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    capabilities: {
      readWorkspace: false, writeWorkspace: false, executeProcess: false,
      network: false, externalData: false, destructive: false, requiresApproval: false,
    },
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        status: {
          type: "string",
          enum: ["complete", "blocked", "paused"],
          description: "Required. `paused` requires an explicit user request. Set to `complete` only when the objective is achieved and no required work remains. Set to `blocked` only after the same blocking condition has recurred for at least three consecutive goal turns and the agent is at an impasse. After a previously blocked goal is resumed, the resumed run starts a fresh blocked audit.",
        },
      },
      required: ["status"],
    },
    async execute(args): Promise<ToolResult> {
      try {
        const outcome = await manager.updateFromModel(args.status as string);
        if (outcome.rejected) return failure(outcome.message);
        const report = outcome.goal?.status === "complete" && outcome.goal.tokenBudget !== undefined
          ? "Goal achieved. Report final usage from this tool result's structured goal fields: tokensUsed and tokenBudget."
          : undefined;
        return result(snapshotResponse(outcome.goal ? goalSnapshot(outcome.goal) : undefined, report));
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    },
  };

  const verifyTool: Tool = {
    name: VERIFY_GOAL_TOOL_NAME,
    description: "Audit the current goal against every completion criterion returned by get_goal. Submit each exact criterion, whether it passed, and concrete evidence from current files, command output, tests, or observed behavior. Missing criteria or empty evidence fail. A failed audit leaves the goal active so you can continue work. Call this before update_goal(status=complete).",
    source: { kind: "local" },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    capabilities: {
      readWorkspace: false, writeWorkspace: false, executeProcess: false,
      network: false, externalData: false, destructive: false, requiresApproval: false,
    },
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        criteria: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              criterion: { type: "string" },
              passed: { type: "boolean" },
              evidence: { type: "string" },
            },
            required: ["criterion", "passed", "evidence"],
          },
        },
      },
      required: ["criteria"],
    },
    async execute(args): Promise<ToolResult> {
      try {
        const outcome = await manager.verifyCompletion(args.criteria);
        return result({
          passed: outcome.passed,
          message: outcome.message,
          goal: outcome.goal ? goalSnapshot(outcome.goal) : null,
        });
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    },
  };

  return [getTool, createTool, updateTool, verifyTool];
}
