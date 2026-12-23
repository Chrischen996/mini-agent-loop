import type { LlmConfig } from "../../llm/index.ts";
import type { AgentRuntimeRef } from "../../loop.ts";
import type { PermissionMode } from "../../permissions.ts";

/**
 * Worker turns require a serializable LLM config and must not lose any
 * main-thread-only behavior. Everything else (goals, vision, auto-checkpoint,
 * broker/audit, cross-process budget ledgers) falls back to the in-process
 * loop rather than silently changing semantics.
 */
export function shouldUseLoopWorker(input: {
  envValue?: string;
  goalSession: boolean;
  vision: boolean;
  autoCheckpoint: boolean;
  permissionMode?: PermissionMode;
  llm: Pick<LlmConfig, "getApiKey">;
  runtimeRef: AgentRuntimeRef;
}): boolean {
  return input.envValue === "1"
    && !input.goalSession
    && !input.vision
    && !input.autoCheckpoint
    && input.permissionMode !== "ask"
    && input.llm.getApiKey === undefined
    && input.runtimeRef.toolExecutionBroker === undefined
    && input.runtimeRef.onToolExecutionAudit === undefined
    && input.runtimeRef.globalBudgetState === undefined;
}
