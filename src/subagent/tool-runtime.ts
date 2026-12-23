import type { GlobalBudgetState } from "../loop.ts";
import type { SubagentToolOptions } from "./types.ts";

/**
 * Resolve one shared token/call budget for the parent and all sibling tasks.
 * Kept outside both tool factories so batch execution and single-task
 * execution mutate the same counters without importing either factory.
 */
export function resolveSharedGlobalBudgetState(
  options: SubagentToolOptions,
): GlobalBudgetState | undefined {
  const existing = options.globalBudgetState ?? options.parentRuntime?.globalBudgetState;
  if (existing) {
    if (options.parentRuntime && !options.parentRuntime.globalBudgetState) {
      options.parentRuntime.globalBudgetState = existing;
    }
    if (existing.callsLimit === undefined && options.agentBudgetCalls !== undefined) {
      existing.callsLimit = options.agentBudgetCalls;
      existing.callsUsed = existing.callsUsed ?? 0;
    }
    return existing;
  }
  if (options.globalTokenBudget === undefined && options.agentBudgetCalls === undefined) {
    return undefined;
  }
  const created: GlobalBudgetState = { used: 0 };
  if (options.globalTokenBudget !== undefined) created.limit = options.globalTokenBudget;
  if (options.agentBudgetCalls !== undefined) {
    created.callsUsed = 0;
    created.callsLimit = options.agentBudgetCalls;
  }
  if (options.parentRuntime) options.parentRuntime.globalBudgetState = created;
  return created;
}
