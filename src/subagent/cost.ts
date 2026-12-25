import { resolveModel } from "../models.ts";
import type { LlmConfig } from "../llm/index.ts";
import type { SubagentCost, SubagentTokenBreakdown } from "./types.ts";

/**
 * Estimate monetary cost (in USD) for a subagent token breakdown based on model pricing.
 */
export function calculateSubagentCost(
  llm: LlmConfig,
  breakdown: SubagentTokenBreakdown,
): SubagentCost | undefined {
  try {
    const modelRef = resolveModel(llm.model, llm.baseUrl);
    const costRates = modelRef.cost ?? modelRef.piModel?.cost;

    if (!costRates) {
      return undefined;
    }

    const inputTokens = breakdown.inputTokens || (breakdown.promptTokens - (breakdown.cacheReadTokens ?? 0) - (breakdown.cacheWriteTokens ?? 0));
    const uncachedInput = Math.max(0, inputTokens);
    const outputTokens = Math.max(0, breakdown.completionTokens);
    const cacheReadTokens = Math.max(0, breakdown.cacheReadTokens ?? 0);
    const cacheWriteTokens = Math.max(0, breakdown.cacheWriteTokens ?? 0);

    const inputCost = (costRates.input / 1_000_000) * uncachedInput;
    const outputCost = (costRates.output / 1_000_000) * outputTokens;
    const cacheReadCost = ((costRates.cacheRead ?? costRates.input) / 1_000_000) * cacheReadTokens;
    const cacheWriteCost = ((costRates.cacheWrite ?? costRates.input) / 1_000_000) * cacheWriteTokens;
    const totalCost = inputCost + outputCost + cacheReadCost + cacheWriteCost;

    return {
      input: Number(inputCost.toFixed(6)),
      output: Number(outputCost.toFixed(6)),
      cacheRead: Number(cacheReadCost.toFixed(6)),
      cacheWrite: Number(cacheWriteCost.toFixed(6)),
      total: Number(totalCost.toFixed(6)),
    };
  } catch {
    return undefined;
  }
}

/** Accumulates token usage and cost for one sub-agent run and emits 80/90/100% budget warnings once. */
export function createSubagentTokenTracker(input: {
  llm: LlmConfig;
  budgetLimit?: number;
  onWarning?: (percentage: 80 | 90 | 100, used: number, limit: number) => void;
}) {
  let totalTokens = 0;
  let promptTokens = 0;
  let inputTokens = 0;
  let completionTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  const emitted = new Set<80 | 90 | 100>();
  return {
    get totalTokens() {
      return totalTokens;
    },
    record(usage: {
      totalTokens: number;
      promptTokens?: number;
      inputTokens?: number;
      completionTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
    }): void {
      totalTokens += usage.totalTokens;
      promptTokens += usage.promptTokens ?? 0;
      inputTokens += usage.inputTokens ?? 0;
      completionTokens += usage.completionTokens ?? 0;
      cacheReadTokens += usage.cacheReadTokens ?? 0;
      cacheWriteTokens += usage.cacheWriteTokens ?? 0;
      const limit = input.budgetLimit;
      if (!limit || limit <= 0) return;
      const pct = Math.floor((totalTokens / limit) * 100);
      for (const threshold of [80, 90, 100] as const) {
        if (pct >= threshold && !emitted.has(threshold)) {
          emitted.add(threshold);
          input.onWarning?.(threshold, totalTokens, limit);
        }
      }
    },
    summary(): { tokenBreakdown?: SubagentTokenBreakdown; estimatedCost?: SubagentCost } {
      if (totalTokens <= 0) return {};
      const tokenBreakdown: SubagentTokenBreakdown = {
        promptTokens,
        inputTokens,
        completionTokens,
        totalTokens,
        ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      };
      const estimatedCost = calculateSubagentCost(input.llm, tokenBreakdown);
      return { tokenBreakdown, ...(estimatedCost ? { estimatedCost } : {}) };
    },
  };
}
