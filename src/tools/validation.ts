import { formatValidationReport, runValidation, type ValidationStepName, type ValidationTask } from "../validation.ts";
import type { Tool, ToolExecutionOptions } from "./types.ts";

export function createValidationTool(cwd: string): Tool {
  return {
    name: "validate_workspace",
    description: "Run test/typecheck/build scripts sequentially, or supply tasks with dependency ids and resourceGroup locks for bounded parallel checks. Failed dependencies skip their dependents.",
    source: { kind: "local" },
    annotations: { readOnlyHint: false, idempotentHint: false },
    capabilities: { executeProcess: true, requiresApproval: true },
    parameters: {
      type: "object",
      properties: {
        steps: { type: "array", items: { type: "string", enum: ["test", "typecheck", "build"] } },
        tasks: { type: "array", minItems: 1, maxItems: 50, items: {
          type: "object", properties: {
            id: { type: "string", minLength: 1, maxLength: 100 },
            step: { type: "string", enum: ["test", "typecheck", "build"] },
            dependsOn: { type: "array", items: { type: "string" } },
            resourceGroup: { type: "string", minLength: 1 },
          }, required: ["id", "step"], additionalProperties: false,
        } },
        concurrency: { type: "integer", minimum: 1, maximum: 8 },
        timeoutMs: { type: "integer", minimum: 1000, maximum: 600000 },
      },
      additionalProperties: false,
    },
    execute: async (args, signal, options?: ToolExecutionOptions) => {
      try {
        const input = args as { steps?: ValidationStepName[]; tasks?: ValidationTask[]; concurrency?: number; timeoutMs?: number };
        if (input.steps !== undefined && (!Array.isArray(input.steps) || input.steps.some(s => !["test", "typecheck", "build"].includes(s)))) throw new Error("Invalid validation steps");
        if (input.timeoutMs !== undefined && (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 1000 || input.timeoutMs > 600000)) throw new Error("timeoutMs must be an integer in 1000..600000");
        const report = await runValidation({ workspace: options?.cwd ?? cwd, steps: input.steps, tasks: input.tasks, concurrency: input.concurrency, timeoutMs: input.timeoutMs, signal });
        const summary = report.steps.map(step => ({ id: step.id ?? step.name, status: step.status ?? (step.ok ? "passed" : "failed") }));
        return {
          content: `${formatValidationReport(report)}${input.tasks ? `\n\nTask summary: ${JSON.stringify(summary)}` : ""}`,
          structuredContent: { ok: report.ok, tasks: summary }, isError: !report.ok,
        };
      } catch (error) {
        return { content: `Validation failed: ${error instanceof Error ? error.message : String(error)}`, isError: true };
      }
    },
  };
}
