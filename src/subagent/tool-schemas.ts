/**
 * JSON parameter schemas for the dynamic `spawn_agent` and `subagent_batch` tools.
 * The parent model supplies `task_name` + `message` in one call; there are no
 * pre-defined specialist profiles or turn-count caps.
 */

import type { JsonSchema } from "../tools/types.ts";

/** Parameter schema for the single `spawn_agent` tool. */
export function buildSubagentParameters(): JsonSchema {
  return {
    type: "object",
    properties: {
      task_name: {
        type: "string",
        pattern: "^[a-z0-9_]+$",
        description:
          "Dynamic name for this child agent (lowercase letters, digits, underscores only; 'root' is reserved). The child's canonical path is derived from the parent path plus /task_name.",
      },
      message: {
        type: "string",
        description: "The task prompt / message for the child agent.",
      },
      agent_type: {
        type: "string",
        description: "Optional agent type config layer. Omit unless explicitly asked.",
      },
      fork_turns: {
        type: "string",
        enum: ["all", "none"],
        description: "Whether the child inherits the parent turn history. Defaults to 'all'.",
      },
      runInBackground: {
        type: "boolean",
        description: "Return immediately with a task ID. Defaults to true when background task management is available.",
      },
      resumeFrom: {
        type: "string",
        description: "Continue a completed sub-agent transcript. The task prompt is appended to its prior conversation and the same task ID is retained.",
      },
      systemPrompt: {
        type: "string",
        description:
          "Optional system prompt override for the sub-agent.",
      },
      tools: {
        type: "array",
        items: { type: "string" },
        description:
          "List of tool names the sub-agent may use. Omit to inherit parent workspace tools plus nested delegation tools (spawn_agent, subagent_batch, scoped task tools). An explicit list also governs delegation tools (include spawn_agent/subagent_batch to allow nesting; legacy subagent is accepted).",
      },
      model: {
        type: "string",
        description:
          "Model identifier for this sub-agent (e.g. 'openai/gpt-4o-mini'). Overrides parent model.",
      },
      sharedContext: {
        type: "string",
        description:
          "Background context from the parent agent. Prepended to the sub-agent's system prompt.",
      },
      thinkingMode: {
        type: "string",
        enum: ["fixed", "adaptive"],
        description:
          "Thinking mode for the sub-agent loop. 'adaptive' enables explainable effort escalation after tool failures.",
      },
      maxThinkingEscalations: {
        type: "integer",
        minimum: 0,
        description:
          "Maximum adaptive effort increases after tool or validation failures. Default: 2.",
      },
      contextPolicy: {
        type: "object",
        description:
          "Optional context compaction policy (same shape as parent loop's context option).",
      },
      skillNames: {
        type: "array",
        items: { type: "string" },
        description:
          "Skill names to activate for this sub-agent loop.",
      },
      tokenBudget: {
        type: "integer",
        minimum: 1,
        description: "Maximum token budget for this sub-agent loop.",
      },
      isolation: {
        type: "string",
        enum: ["none", "worktree"],
        description:
          "Filesystem isolation for this sub-agent. \"none\" (default) shares the parent workspace; \"worktree\" runs the sub-agent in a dedicated git worktree so its edits do not touch the parent workspace until the branch is merged. Ignored when resuming a task that had no worktree; creation failures fall back to the shared workspace.",
      },
    },
    required: ["task_name", "message"],
    additionalProperties: false,
  };
}

/** Parameter schema for the `subagent_batch` tool. */
export function buildSubagentBatchParameters(): JsonSchema {
  return {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["sync", "async"], description: "Use async to submit a background DAG job and return immediately; sync waits for results." },
      action: { type: "string", enum: ["submit", "status", "result", "wait"], description: "Async job action. Defaults to submit in async mode." },
      jobId: { type: "string", description: "Existing async job identifier for status/result/wait." },
      waitTimeoutMs: { type: "integer", minimum: 0, description: "Maximum time to wait for completion; defaults to 30000ms." },
      growth: {
        type: "object",
        description: "Compile a bounded parent-planned growth DAG instead of supplying tasks manually. Children depend on their parent's result; waves are limited and truncated by maxTotalChildren.",
        properties: {
          rootTask: { type: "string", minLength: 1, description: "Root task given to the first growth sub-agent." },
          growthFactor: { type: "integer", minimum: 2, maximum: 10, description: "Children spawned per parent in each wave." },
          maxWaves: { type: "integer", minimum: 1, maximum: 5, description: "Maximum number of growth waves, including the root." },
          maxTotalChildren: { type: "integer", minimum: 1, maximum: 10, description: "Hard cap on the total number of sub-agents in the DAG." },
          isolation: { type: "string", enum: ["none", "worktree"], description: "Filesystem isolation applied to every generated sub-agent." },
        },
        required: ["rootTask", "growthFactor", "maxWaves", "maxTotalChildren"],
        additionalProperties: false,
      },
      tasks: {
        type: "array",
        items: {
          type: "object",
          properties: {
            label: { type: "string", description: "Unique label for this task." },
            task_name: { type: "string", pattern: "^[a-z0-9_]+$", description: "Dynamic child agent name (lowercase letters, digits, underscores only; 'root' is reserved). Defaults to label." },
            agent_type: { type: "string", description: "Optional agent type config layer." },
            fork_turns: { type: "string", enum: ["all", "none"], description: "Whether the child inherits parent turn history. Defaults to 'all'." },
            dependsOn: { type: "array", items: { type: "string" }, description: "Task labels that must succeed before this task starts." },
            task: { type: "string", description: "Task prompt for the sub-agent." },
            model: { type: "string", description: "Optional model override." },
            tools: { type: "array", items: { type: "string" }, description: "Tool names this task may use (also governs nested delegation tools)." },
            systemPrompt: { type: "string", description: "System prompt override for this task." },
            sharedContext: { type: "string", description: "Shared context for this task." },
            thinkingMode: {
              type: "string",
              enum: ["fixed", "adaptive"],
              description: "Thinking mode override.",
            },
            maxThinkingEscalations: {
              type: "integer",
              minimum: 0,
              description: "Max adaptive escalations override.",
            },
            contextPolicy: {
              type: "object",
              description: "Context compaction policy override.",
            },
            skillNames: {
              type: "array",
              items: { type: "string" },
              description: "Skill names override.",
            },
            isolation: {
              type: "string",
              enum: ["none", "worktree"],
              description: "Filesystem isolation for this task. \"worktree\" runs it in a dedicated git worktree; defaults to the shared workspace.",
            },
            tokenBudget: {
              type: "integer",
              minimum: 1,
              description: "Token budget limit for this task.",
            },
          },
          required: ["label", "task"],
        },
        description: "Array of tasks to run in parallel.",
        minItems: 1,
        maxItems: 10,
      },
      maxConcurrency: {
        type: "integer",
        minimum: 0,
        description: "Maximum concurrent sub-agents. 0 or omitted means all run concurrently.",
      },
      budgetAllocation: {
        type: "object",
        description:
          "Optional strategy for allocating the remaining global token budget across batch tasks.",
        properties: {
          strategy: {
            type: "string",
            enum: ["equal", "priority", "dynamic"],
            description:
              "Allocation strategy. equal/dynamic split remaining budget evenly; priority reserves explicit task.tokenBudget first.",
          },
          perTaskLimit: {
            type: "integer",
            minimum: 1,
            description: "Hard ceiling applied to each task after strategy allocation.",
          },
        },
        required: ["strategy"],
        additionalProperties: false,
      },
    },
    required: [],
    additionalProperties: false,
  };
}
