import type { ContextManagerOptions } from "../context.ts";
import type { AgentRuntimeRef } from "../loop.ts";
import type { RuntimeExecutionContext } from "../runtime/policy-types.ts";
import type { ThinkingMode } from "../thinking-policy.ts";

/** Serializable parent runtime fields safe to carry into detached workers. */
export type SubagentParentRuntimeSnapshot = {
  agentPath?: string;
  skillNames?: string[];
  thinkingMode?: ThinkingMode;
  maxThinkingEscalations?: number;
  context?: ContextManagerOptions;
  executionContext?: Omit<RuntimeExecutionContext, "getPolicyRevision">;
};

const TASK_NAME_RE = /^[a-z0-9_]+$/;
const THINKING_MODES = new Set<ThinkingMode>(["fixed", "adaptive"]);
const SANDBOX_MODES = new Set(["required", "preferred", "disabled"]);
const SANDBOX_ISOLATIONS = new Set(["secure-sandbox", "process-isolation", "none"]);
const NETWORK_POLICIES = new Set(["none", "allowlist", "full"]);
const CONTEXT_NUMBER_FIELDS = [
  "reserveTokens",
  "keepRecentMessages",
  "maxCompactionRetries",
  "maxChars",
  "maxTokens",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isValidAgentPath(value: string): boolean {
  if (value === "/root") return true;
  if (!value.startsWith("/root/")) return false;
  return value.slice(6).split("/").every((segment) =>
    TASK_NAME_RE.test(segment) && segment !== "root",
  );
}

function pickStringArray(value: unknown, field: string, strict: boolean): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string" && entry.trim())) {
    if (strict) throw new Error(`Detached sub-agent parent runtime "${field}" must be an array of non-empty strings.`);
    return undefined;
  }
  return [...new Set(value.map((entry) => entry.trim()))];
}

function pickContext(value: unknown, strict: boolean): ContextManagerOptions | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    if (strict) throw new Error("Detached sub-agent parent runtime \"context\" must be an object.");
    return undefined;
  }
  const context: ContextManagerOptions = {};
  for (const field of CONTEXT_NUMBER_FIELDS) {
    const candidate = value[field];
    if (candidate === undefined) continue;
    if (!isFiniteNonNegativeNumber(candidate)) {
      if (strict) throw new Error(`Detached sub-agent parent runtime "context.${field}" must be a non-negative number.`);
      continue;
    }
    context[field] = candidate;
  }
  return Object.keys(context).length > 0 ? context : undefined;
}

function pickExecutionContext(value: unknown, strict: boolean): Omit<RuntimeExecutionContext, "getPolicyRevision"> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    if (strict) throw new Error("Detached sub-agent parent runtime \"executionContext\" must be an object.");
    return undefined;
  }
  const context: Omit<RuntimeExecutionContext, "getPolicyRevision"> = {};
  for (const field of ["sessionId", "workspaceId", "cwd"] as const) {
    const candidate = value[field];
    if (candidate === undefined) continue;
    if (typeof candidate !== "string" || !candidate.trim()) {
      if (strict) throw new Error(`Detached sub-agent parent runtime "executionContext.${field}" must be a non-empty string.`);
      continue;
    }
    context[field] = candidate;
  }
  if (value.policyRevision !== undefined) {
    if (isFiniteNonNegativeNumber(value.policyRevision)) context.policyRevision = value.policyRevision;
    else if (strict) throw new Error("Detached sub-agent parent runtime \"executionContext.policyRevision\" must be a non-negative number.");
  }
  for (const [field, allowed] of [
    ["sandboxMode", SANDBOX_MODES],
    ["sandboxIsolation", SANDBOX_ISOLATIONS],
    ["network", NETWORK_POLICIES],
  ] as const) {
    const candidate = value[field];
    if (candidate === undefined) continue;
    if (typeof candidate !== "string" || !allowed.has(candidate)) {
      if (strict) throw new Error(`Detached sub-agent parent runtime "executionContext.${field}" is invalid.`);
      continue;
    }
    (context as Record<string, unknown>)[field] = candidate;
  }
  for (const field of ["allowedHosts", "allowedTools"] as const) {
    const candidate = pickStringArray(value[field], `executionContext.${field}`, strict);
    if (candidate) context[field] = candidate;
  }
  return Object.keys(context).length > 0 ? context : undefined;
}

function parseRuntimeRecord(value: Record<string, unknown>, strict: boolean): SubagentParentRuntimeSnapshot | undefined {
  const snapshot: SubagentParentRuntimeSnapshot = {};
  if (value.agentPath !== undefined) {
    if (typeof value.agentPath === "string" && isValidAgentPath(value.agentPath)) {
      snapshot.agentPath = value.agentPath;
    } else if (strict) {
      throw new Error("Detached sub-agent parent runtime \"agentPath\" must be a canonical /root path.");
    }
  }
  if (value.skillNames !== undefined) {
    const skillNames = pickStringArray(value.skillNames, "skillNames", strict);
    if (skillNames) snapshot.skillNames = skillNames;
  }
  if (value.thinkingMode !== undefined) {
    if (typeof value.thinkingMode === "string" && THINKING_MODES.has(value.thinkingMode as ThinkingMode)) {
      snapshot.thinkingMode = value.thinkingMode as ThinkingMode;
    } else if (strict) {
      throw new Error("Detached sub-agent parent runtime \"thinkingMode\" must be \"fixed\" or \"adaptive\".");
    }
  }
  if (value.maxThinkingEscalations !== undefined) {
    if (Number.isInteger(value.maxThinkingEscalations) && (value.maxThinkingEscalations as number) >= 0) {
      snapshot.maxThinkingEscalations = value.maxThinkingEscalations as number;
    } else if (strict) {
      throw new Error("Detached sub-agent parent runtime \"maxThinkingEscalations\" must be a non-negative integer.");
    }
  }
  const context = pickContext(value.context, strict);
  if (context) snapshot.context = context;
  const executionContext = pickExecutionContext(value.executionContext, strict);
  if (executionContext) snapshot.executionContext = executionContext;
  return Object.keys(snapshot).length > 0 ? snapshot : undefined;
}

/** Extract only serializable, non-credential runtime fields safe for worker handoff. */
export function snapshotSubagentParentRuntime(runtime: AgentRuntimeRef | undefined): SubagentParentRuntimeSnapshot | undefined {
  if (!runtime) return undefined;
  return parseRuntimeRecord({
    agentPath: runtime.agentPath,
    skillNames: runtime.skillNames,
    thinkingMode: runtime.thinkingMode,
    maxThinkingEscalations: runtime.maxThinkingEscalations,
    context: runtime.context,
    executionContext: runtime.executionContext
      ? {
          sessionId: runtime.executionContext.sessionId,
          workspaceId: runtime.executionContext.workspaceId,
          cwd: runtime.executionContext.cwd,
          policyRevision: runtime.executionContext.policyRevision,
          sandboxMode: runtime.executionContext.sandboxMode,
          sandboxIsolation: runtime.executionContext.sandboxIsolation,
          network: runtime.executionContext.network,
          allowedHosts: runtime.executionContext.allowedHosts,
          allowedTools: runtime.executionContext.allowedTools,
        }
      : undefined,
  }, false);
}

/** Validate and read the persisted parent runtime snapshot from worker options. */
export function restoreSubagentParentRuntime(workerOptions: unknown): SubagentParentRuntimeSnapshot | undefined {
  if (!isRecord(workerOptions) || !Object.hasOwn(workerOptions, "parentRuntime")) return undefined;
  const raw = workerOptions.parentRuntime;
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) throw new Error("Detached sub-agent parent runtime must be an object.");
  return parseRuntimeRecord(raw, true);
}

/** Restore a single-task detached worker's own canonical path from its task record. */
export function withWorkerRecordAgentPath(
  runtime: SubagentParentRuntimeSnapshot | undefined,
  agentPath: string | undefined,
): SubagentParentRuntimeSnapshot | undefined {
  if (!agentPath) return runtime;
  if (!isValidAgentPath(agentPath)) {
    throw new Error(`Detached sub-agent task agentPath "${agentPath}" must be a canonical /root path.`);
  }
  return { ...(runtime ?? {}), agentPath };
}

/** Add the current parent runtime snapshot when worker options do not already carry one. */
export function withSubagentParentRuntime(
  workerOptions: Record<string, unknown>,
  parentRuntime: AgentRuntimeRef | undefined,
): Record<string, unknown> {
  const existing = restoreSubagentParentRuntime(workerOptions);
  const snapshot = existing ?? snapshotSubagentParentRuntime(parentRuntime);
  return snapshot ? { ...workerOptions, parentRuntime: snapshot } : { ...workerOptions };
}
