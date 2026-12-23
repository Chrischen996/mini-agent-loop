import type { LlmConfig } from "../llm/index.ts";
import type { Tool } from "../tools/types.ts";
import type { ToolProvider } from "../tools/types.ts";
import type { AgentRuntimeRef } from "../loop.ts";
import { createSubagentTool, createSubagentBatchTool, createSubagentTaskTools, defaultProfiles } from "../subagent/index.ts";
import type { SubagentTaskRegistry } from "../subagent/task-registry.ts";
import type { SubagentEvent } from "../subagent/types.ts";
import type { SubagentArgs } from "../subagent/types.ts";
import type { MessagePreprocessor } from "../preprocessors/types.ts";
import type { PermissionTurnContext } from "../permissions.ts";
import { createSearchOrchestrationTool } from "../orchestration/search-orchestrator.ts";
import type { SearchOrchestrationEvent } from "../orchestration/search-orchestrator.ts";

export type SubagentToolsFactoryDeps = {
  parentLlm: LlmConfig;
  parentTools: ToolProvider;
  visionPreprocessors: MessagePreprocessor[];
  onSubagentEvent: (event: SubagentEvent) => void;
  getPermissionTurn: () => PermissionTurnContext | undefined;
  getBackgroundPermissionTurn?: () => PermissionTurnContext;
  taskRegistry?: SubagentTaskRegistry;
  parentRuntime: AgentRuntimeRef;
  globalTokenBudget?: number;
  globalConcurrencyLimit?: number;
  /** Per-session subagent concurrency cap (Grok Build coordinator admission, session scope). */
  sessionConcurrencyLimit?: number;
  roleLlmConfigs?: Record<string, import("../llm/index.ts").LlmConfig>;
  sessionRoleLlmConfigs?: Record<string, import("../llm/index.ts").LlmConfig>;
  /** Enable the `search_orchestrate` tool. Default: false. */
  searchOrchestrationEnabled?: boolean;
  /**
   * Models the search orchestrator may assign to tasks. Typically the same
   * catalog (plus persisted custom providers) the host advertises.
   */
  orchestratorModels?: () => Array<{ id: string; provider: string; name?: string }>;
  /** Map a complexity hint to a concrete model id for orchestrated tasks. */
  orchestratorModelMapping?: Partial<Record<"light" | "standard" | "flagship", string>>;
  /** Structured progress callback for the search orchestrator. */
  onSearchOrchestrationEvent?: (event: SearchOrchestrationEvent) => void;
  /** Stable project root that `isolation: "worktree"` subagents source their git worktrees from. */
  worktreeSourceCwd?: string;
  /**
   * Cap the sub-agent nesting depth of the tools this factory builds.
   *
   * Unset, the normal-agent default (3) applies. The SpecDev execution path
   * sets this to 1: its coder/reviewer children already run at depth 1, so
   * they cannot spawn further sub-agents, while the ordinary agent loop keeps
   * its original nested delegation. It is compared by value in
   * `dependenciesChanged`, so a factory configured for 1 never shares a
   * rebuild with the default factory (they are separate instances anyway).
   */
  maxDepth?: number;
};

/**
 * Fields of an `LlmConfig` that change how a sub-agent actually talks to the
 * model. Two configs with the same `model` but a different provider, endpoint,
 * protocol or thinking level are *not* interchangeable, so the factory must
 * rebuild when any of them differ.
 *
 * The API key is deliberately excluded: it rotates through `getApiKey` and
 * `switchLlmModel`, and comparing secrets to decide a cache hit would leak
 * key material into debug output for no benefit.
 */
function llmIdentity(config: LlmConfig): string {
  return JSON.stringify({
    provider: config.provider,
    baseUrl: config.baseUrl,
    model: config.model,
    contextWindow: config.contextWindow,
    maxTokens: config.maxTokens,
    reasoning: config.reasoning,
    thinkingLevel: config.thinkingLevel ?? null,
    defaultThinkingLevel: config.defaultThinkingLevel ?? null,
    toolCallFormat: config.toolCallFormat,
    compat: config.compat ?? null,
  });
}

function roleConfigsIdentity(configs: Record<string, LlmConfig> | undefined): string {
  if (!configs) return "";
  return JSON.stringify(
    Object.keys(configs).sort().map((key) => [key, llmIdentity(configs[key]!)]),
  );
}

/**
 * Factory that creates or reuses subagent tool instances.
 */
export class SubagentToolsFactory {
  private tools: Tool[] | null = null;
  private lastDeps: SubagentToolsFactoryDeps | null = null;

  /**
   * True when any dependency captured by the created tools changed.
   *
   * The deps object is rebuilt on every call, so reference equality is never
   * useful. Each comparison below names an input the tools actually read; a
   * field that is not listed here must not influence tool behaviour.
   */
  private dependenciesChanged(deps: SubagentToolsFactoryDeps): boolean {
    const previous = this.lastDeps;
    if (previous === null) return true;
    if (llmIdentity(previous.parentLlm) !== llmIdentity(deps.parentLlm)) return true;
    if (previous.parentTools !== deps.parentTools) return true;
    if (previous.taskRegistry !== deps.taskRegistry) return true;
    if (previous.parentRuntime !== deps.parentRuntime) return true;
    if (previous.onSubagentEvent !== deps.onSubagentEvent) return true;
    if (previous.getPermissionTurn !== deps.getPermissionTurn) return true;
    if (previous.getBackgroundPermissionTurn !== deps.getBackgroundPermissionTurn) return true;
    if (previous.visionPreprocessors !== deps.visionPreprocessors) return true;
    if (previous.globalTokenBudget !== deps.globalTokenBudget) return true;
    if (previous.globalConcurrencyLimit !== deps.globalConcurrencyLimit) return true;
    if (previous.sessionConcurrencyLimit !== deps.sessionConcurrencyLimit) return true;
    if (previous.worktreeSourceCwd !== deps.worktreeSourceCwd) return true;
    if (previous.maxDepth !== deps.maxDepth) return true;
    if (roleConfigsIdentity(previous.roleLlmConfigs) !== roleConfigsIdentity(deps.roleLlmConfigs)) return true;
    if (roleConfigsIdentity(previous.sessionRoleLlmConfigs) !== roleConfigsIdentity(deps.sessionRoleLlmConfigs)) return true;
    if (Boolean(previous.searchOrchestrationEnabled) !== Boolean(deps.searchOrchestrationEnabled)) return true;
    if (JSON.stringify(previous.orchestratorModelMapping ?? {}) !== JSON.stringify(deps.orchestratorModelMapping ?? {})) return true;
    if (previous.onSearchOrchestrationEvent !== deps.onSearchOrchestrationEvent) return true;
    return false;
  }

  getTools(deps: SubagentToolsFactoryDeps): Tool[] {
    if (this.dependenciesChanged(deps)) {
      const sharedOptions = {
        parentLlm: deps.parentLlm,
        parentTools: deps.parentTools,
        taskRegistry: deps.taskRegistry,
        profiles: defaultProfiles,
        preprocessors: deps.visionPreprocessors,
        onSubagentEvent: deps.onSubagentEvent,
        getPermissionTurn: deps.getPermissionTurn,
        getBackgroundPermissionTurn: deps.getBackgroundPermissionTurn,
        parentRuntime: deps.parentRuntime,
        globalTokenBudget: deps.globalTokenBudget,
        globalConcurrencyLimit: deps.globalConcurrencyLimit,
        ...(deps.sessionConcurrencyLimit ? { sessionConcurrencyLimit: deps.sessionConcurrencyLimit } : {}),
        // Depth cap only when configured: omitting it keeps the default of 3,
        // so a factory without `maxDepth` behaves exactly as before.
        ...(deps.maxDepth !== undefined ? { maxDepth: deps.maxDepth } : {}),
        roleLlmConfigs: deps.roleLlmConfigs,
        sessionRoleLlmConfigs: deps.sessionRoleLlmConfigs,
        ...(deps.worktreeSourceCwd ? { worktreeSourceCwd: deps.worktreeSourceCwd } : {}),
      };
      const subagent = createSubagentTool(sharedOptions) as Tool<SubagentArgs>;
      const tools: Tool[] = [
        subagent as Tool,
        createSubagentBatchTool(sharedOptions) as Tool,
        ...(deps.taskRegistry ? createSubagentTaskTools(deps.taskRegistry) : []),
      ];
      if (deps.searchOrchestrationEnabled) {
        // Route orchestrated subagent calls through the tool built above so
        // they inherit the host's permissions, budgets and role bindings.
        // Progress is reported through `onSearchOrchestrationEvent` when the
        // host supplies it; individual subagent calls still surface their own
        // subagent events through `onSubagentEvent`.
        tools.push(createSearchOrchestrationTool({
          subagent,
          models: deps.orchestratorModels?.() ?? [],
          ...(deps.orchestratorModelMapping ? { modelMapping: deps.orchestratorModelMapping } : {}),
          ...(deps.onSearchOrchestrationEvent
            ? { onEvent: deps.onSearchOrchestrationEvent }
            : {}),
        }));
      }
      this.tools = tools;
      this.lastDeps = deps;
    }
    return this.tools!;
  }
}
