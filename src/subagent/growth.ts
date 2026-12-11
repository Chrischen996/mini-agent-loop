import type { SubagentBatchTask } from "./types.ts";

export const MAX_GROWTH_WAVES = 5;
export const MAX_GROWTH_TOTAL_CHILDREN = 10;

export type GrowthPlanOptions = {
  rootTask: string;
  growthFactor: number;
  maxWaves: number;
  maxTotalChildren: number;
  isolation?: "none" | "worktree";
};

export type GrowthPlan = {
  tasks: SubagentBatchTask[];
  waves: string[][];
  truncated: boolean;
};

export function validateGrowthRequest(input: Pick<GrowthPlanOptions, "rootTask" | "growthFactor" | "maxWaves" | "maxTotalChildren">): string | undefined {
  if (typeof input.rootTask !== "string" || input.rootTask.trim().length === 0) {
    return "rootTask must be a non-empty string.";
  }
  if (!Number.isInteger(input.growthFactor) || input.growthFactor < 2 || input.growthFactor > 10) {
    return "growthFactor must be an integer between 2 and 10.";
  }
  if (!Number.isInteger(input.maxWaves) || input.maxWaves < 1 || input.maxWaves > MAX_GROWTH_WAVES) {
    return `maxWaves must be an integer between 1 and ${MAX_GROWTH_WAVES}.`;
  }
  if (!Number.isInteger(input.maxTotalChildren) || input.maxTotalChildren < 1 || input.maxTotalChildren > MAX_GROWTH_TOTAL_CHILDREN) {
    return `maxTotalChildren must be an integer between 1 and ${MAX_GROWTH_TOTAL_CHILDREN}.`;
  }
  return undefined;
}

export function planGrowthWaves(options: GrowthPlanOptions): GrowthPlan {
  const validationError = validateGrowthRequest(options);
  if (validationError) throw new Error(validationError);

  const rootLabel = "growth-root";
  const tasks: SubagentBatchTask[] = [{
    label: rootLabel,
    task: options.rootTask,
    dependsOn: [],
    sharedContext: `Growth wave 1 of ${options.maxWaves}.`,
    ...(options.isolation ? { isolation: options.isolation } : {}),
  }];
  const waves: string[][] = [[rootLabel]];
  let leaves = [rootLabel];

  for (let wave = 2; wave <= options.maxWaves && tasks.length < options.maxTotalChildren; wave++) {
    const available = options.maxTotalChildren - tasks.length;
    const childCount = Math.min(leaves.length * options.growthFactor, available);
    const labels: string[] = [];

    for (let index = 0; index < childCount; index++) {
      const parent = leaves[Math.floor(index / options.growthFactor)]!;
      const label = `growth-w${wave}-n${index + 1}`;
      labels.push(label);
      tasks.push({
        label,
        task: `${options.rootTask}\n\nParent finding from ${parent}:\n<${parent} result>`,
        dependsOn: [parent],
        sharedContext: `Growth wave ${wave} of ${options.maxWaves}.`,
        ...(options.isolation ? { isolation: options.isolation } : {}),
      });
    }

    waves.push(labels);
    leaves = labels;
  }

  return {
    tasks,
    waves,
    truncated: tasks.length === options.maxTotalChildren && options.maxTotalChildren < options.growthFactor ** (options.maxWaves - 1),
  };
}
