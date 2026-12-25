import { contentAsString } from "../content.ts";
import type { LlmConfig } from "../llm/index.ts";
import { resolveToolCapabilities } from "../runtime/tool-types.ts";
import type { ThinkingMode } from "../thinking-policy.ts";
import type { AgentMessage, AssistantMessage, ToolResultMessage } from "../types.ts";
import { findToolForCall, resolveToolProvider, type Tool, type ToolProvider } from "../tools/types.ts";
import type { StopReason } from "../loop/stall-policy.ts";
import type {
  SubagentBatchTask,
  SubagentErrorKind,
  SubagentRuntimeInfo,
} from "./types.ts";

export const DEFAULT_MAX_DEPTH = 3;
export const SPAWN_AGENT_TOOL_NAME = "spawn_agent";
/** Legacy model-facing name retained as an alias for existing callers. */
export const SUBAGENT_TOOL_NAME = "subagent";
export const SUBAGENT_TOOL_NAMES = new Set([
  SPAWN_AGENT_TOOL_NAME,
  SUBAGENT_TOOL_NAME,
  "subagent_batch",
  "subagent_tasks",
  "subagent_output",
  "subagent_wait",
  "subagent_kill",
  "subagent_merge",
]);

export function findSpawnAgentTool(tools: readonly Tool[]): Tool | undefined {
  return findToolForCall(tools, SPAWN_AGENT_TOOL_NAME)
    ?? findToolForCall(tools, SUBAGENT_TOOL_NAME);
}

export const REVIEW_SUBAGENT_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "batch_search",
  "quick_outline",
  "codebase_read",
  "codebase_explain",
] as const;

export const DEFAULT_SUBAGENT_SYSTEM_PROMPT = [
  "You are a focused sub-agent. Complete the given task precisely and return a clear, concise result.",
  "Do not ask follow-up questions — work with the information provided.",
  "When you have finished the task, respond with your final answer as plain text.",
  "Important: always end with a non-empty text answer. Tool calls alone are not enough.",
].join("\n");

const DEFAULT_SUBAGENT_AWAIT_BUDGET_MS = 10 * 60_000;
const MAX_SUBAGENT_AWAIT_BUDGET_MS = 2_147_483_647;
const MAX_PARTIAL_TOOL_SNIPPETS = 4;
const MAX_PARTIAL_TOOL_CHARS = 400;
const TASK_NAME_PATTERN = /^[a-z0-9_]+$/;
const RESERVED_TASK_NAMES = new Set(["root", ".", ".."]);
const SESSION_ONLY_TOOL_NAMES = new Set(["request_permission_mode"]);

export function modelReferenceMatchesConfig(reference: string, config: LlmConfig): boolean {
  const normalizedReference = reference.trim().toLowerCase();
  const normalizedModelId = config.model.trim().toLowerCase();
  if (!normalizedReference || !normalizedModelId) return false;
  const normalizedProvider = config.provider.trim().toLowerCase();
  return normalizedReference === normalizedModelId
    || normalizedReference === `${normalizedProvider}/${normalizedModelId}`;
}

export function resolveSubagentAwaitBudgetMs(configured?: number): number {
  if (configured !== undefined) {
    return Math.min(MAX_SUBAGENT_AWAIT_BUDGET_MS, Math.max(0, configured));
  }
  const configuredValue = process.env.MINI_AGENT_SUBAGENT_AWAIT_BUDGET_MS?.trim();
  if (configuredValue === "0") return 0;
  const environmentValue = Number(configuredValue);
  return Number.isSafeInteger(environmentValue) && environmentValue > 0
    ? Math.min(MAX_SUBAGENT_AWAIT_BUDGET_MS, environmentValue)
    : DEFAULT_SUBAGENT_AWAIT_BUDGET_MS;
}

export function validateTaskName(name: unknown): string | undefined {
  if (typeof name !== "string" || !name) {
    return "task_name is required (lowercase letters, digits, underscores only; 'root' is reserved).";
  }
  if (!TASK_NAME_PATTERN.test(name) || RESERVED_TASK_NAMES.has(name)) {
    return `Invalid task_name "${name}": use lowercase letters, digits, and underscores only; 'root', '.', and '..' are reserved.`;
  }
  return undefined;
}

export function resolveAgentPath(parentAgentPath: string | undefined, taskName: string): string {
  const parent = parentAgentPath?.replace(/\/+$/, "") || "/root";
  return `${parent}/${taskName}`;
}

/**
 * Drop unclosed or unpaired tool-call turns before forking parent history.
 * A tool-calling assistant message is kept only when immediately followed by
 * exactly one tool result for each call it issued.
 */
export function sanitizeForkHistory(history: AgentMessage[]): AgentMessage[] {
  const sanitized: AgentMessage[] = [];
  let index = 0;
  while (index < history.length) {
    const message = history[index]!;
    if (message.role === "tool") {
      index += 1;
      continue;
    }
    if (message.role !== "assistant" || !message.toolCalls?.length) {
      sanitized.push(message);
      index += 1;
      continue;
    }
    let next = index + 1;
    const toolResults: ToolResultMessage[] = [];
    while (next < history.length && history[next]!.role === "tool") {
      toolResults.push(history[next] as ToolResultMessage);
      next += 1;
    }
    const callIds = message.toolCalls.map((call) => call.id);
    const expectedIds = new Set(callIds);
    const uniqueCalls = callIds.every((id) => typeof id === "string" && id.length > 0)
      && expectedIds.size === callIds.length;
    const matched = uniqueCalls
      && toolResults.length === callIds.length
      && new Set(toolResults.map((result) => result.toolCallId)).size === toolResults.length
      && toolResults.every((result) => expectedIds.has(result.toolCallId));
    if (matched) sanitized.push(message, ...toolResults);
    index = next;
  }
  return sanitized;
}

/** Normalize a host-side label (task id, batch label) into a valid task_name. */
export function sanitizeTaskName(input: string, fallback = "task"): string {
  const normalized = input.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return !normalized || normalized === "root" || normalized === "." || normalized === ".."
    ? fallback
    : normalized;
}

type LegacyBatchTask = SubagentBatchTask & { profile?: unknown };

/** Promote legacy batch profile names to agent_type and remove the old field. */
export function normalizeSubagentBatchTask(task: SubagentBatchTask): SubagentBatchTask {
  const { profile: legacyProfile, ...rest } = task as LegacyBatchTask;
  const explicitType = typeof rest.agent_type === "string" ? rest.agent_type.trim() : "";
  const legacyType = typeof legacyProfile === "string" ? legacyProfile.trim() : "";
  return {
    ...rest,
    ...(explicitType || legacyType ? { agent_type: explicitType || legacyType } : {}),
  };
}

export function normalizeSubagentBatchTasks(tasks: SubagentBatchTask[]): SubagentBatchTask[] {
  return tasks.map(normalizeSubagentBatchTask);
}

export function resolveBatchTaskName(task: Pick<SubagentBatchTask, "label" | "task_name">): string {
  return typeof task.task_name === "string" ? task.task_name : sanitizeTaskName(task.label);
}

/** Validate batch labels, effective task names, and fork_turns before launch. */
export function validateBatchTasks(tasks: SubagentBatchTask[]): string | undefined {
  if (!tasks.length) return "No tasks provided for batch execution.";
  const labels = new Set<string>();
  const taskNames = new Map<string, string>();
  for (const task of tasks) {
    if (typeof task.label !== "string" || !task.label.trim() || labels.has(task.label)) {
      return `Task labels must be non-empty and unique: ${task.label}`;
    }
    labels.add(task.label);
    if (task.task_name !== undefined && typeof task.task_name !== "string") {
      return `Task "${task.label}": task_name must be a string.`;
    }
    const taskName = resolveBatchTaskName(task);
    const nameError = validateTaskName(taskName);
    if (nameError) return `Task "${task.label}": ${nameError}`;
    const duplicateLabel = taskNames.get(taskName);
    if (duplicateLabel) {
      return `Duplicate task_name "${taskName}" after normalization: tasks "${duplicateLabel}" and "${task.label}" must use unique names.`;
    }
    taskNames.set(taskName, task.label);
    if (task.fork_turns !== undefined && task.fork_turns !== "all" && task.fork_turns !== "none") {
      return `Invalid fork_turns "${String(task.fork_turns)}" for task "${task.label}": use "all" or "none".`;
    }
  }
  return undefined;
}

export type SubagentStopOutcome = {
  kind: SubagentErrorKind;
  status: "failed" | "cancelled";
  label: string;
};

/**
 * Map a loop stop to a failed/cancelled terminal state. A sub-agent cannot
 * wait for interactive user input, so waiting_user is a failed autonomous run.
 */
export function classifySubagentStopReason(stopReason: StopReason): SubagentStopOutcome {
  switch (stopReason) {
    case "budget_exhausted":
      return { kind: "budget", status: "failed", label: "budget exhausted" };
    case "stalled":
      return { kind: "stalled", status: "failed", label: "stalled" };
    case "context_exhausted":
      return { kind: "compaction", status: "failed", label: "context exhausted" };
    case "cancelled":
      return { kind: "abort", status: "cancelled", label: "cancelled" };
    case "waiting_user":
      return { kind: "abort", status: "failed", label: "waiting for user input" };
    case "hook_stopped":
      return { kind: "abort", status: "failed", label: "stopped by hook" };
    case "failed":
      return { kind: "api", status: "failed", label: "failed" };
    default:
      return { kind: "api", status: "failed", label: stopReason };
  }
}

export function buildChildTools(
  parentTools: ToolProvider,
  allowedNames: string[] | undefined,
  allowRecursion: boolean,
  readOnly = false,
): Tool[] {
  const all = resolveToolProvider(parentTools);
  let filtered = all;

  // Explicit empty allowlists disable every inherited tool; only `undefined`
  // means "inherit the parent tool set".
  if (allowedNames !== undefined) {
    const nameSet = new Set(allowedNames);
    filtered = all.filter((t) => nameSet.has(t.name) || t.aliases?.some((alias) => nameSet.has(alias)));
  }

  if (!allowRecursion) {
    filtered = filtered.filter((tool) =>
      !SUBAGENT_TOOL_NAMES.has(tool.name)
      && !tool.aliases?.some((alias) => SUBAGENT_TOOL_NAMES.has(alias)));
  }

  filtered = filtered.filter((t) => !SESSION_ONLY_TOOL_NAMES.has(t.name));

  if (readOnly) {
    const blockedNames = new Set([
      "bash", "write", "edit", "patch", "mkdir", "copy", "move", "delete",
      "document_edit", "apply_edits", "git_checkpoint", "git_undo", "git_branch_isolate",
    ]);
    filtered = filtered.filter((tool) => {
      if (blockedNames.has(tool.name)) return false;
      if (tool.source?.kind === "mcp" && tool.capabilities?.writeWorkspace !== false) return false;
      const capabilities = resolveToolCapabilities(tool);
      return !capabilities.writeWorkspace
        && !capabilities.destructive
        && !capabilities.executeProcess
        && !capabilities.network
        && !capabilities.externalData
        && capabilities.readWorkspace;
    });
  }

  return filtered;
}

export type ExtractedAnswer = {
  text: string;
  partial: boolean;
  source: "assistant" | "tool_results" | "none";
};

export function extractBestAnswer(messages: AgentMessage[]): ExtractedAnswer {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role !== "assistant") continue;
    const text = contentAsString(msg.content).trim();
    if (text.length > 0) {
      return { text, partial: false, source: "assistant" };
    }
  }

  const toolSnippets: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role !== "tool") continue;
    const toolMsg = msg as ToolResultMessage;
    const body = contentAsString(toolMsg.content).trim();
    if (!body) continue;
    const clipped =
      body.length > MAX_PARTIAL_TOOL_CHARS
        ? `${body.slice(0, MAX_PARTIAL_TOOL_CHARS)}…`
        : body;
    const flag = toolMsg.isError ? "error" : "ok";
    toolSnippets.push(`- ${toolMsg.name} [${flag}]: ${clipped}`);
    if (toolSnippets.length >= MAX_PARTIAL_TOOL_SNIPPETS) break;
  }

  if (toolSnippets.length > 0) {
    return {
      text: [
        "No final assistant summary was produced. Recovered recent tool output:",
        ...toolSnippets.reverse(),
      ].join("\n"),
      partial: true,
      source: "tool_results",
    };
  }

  const toolOnlyTurns = messages.filter(
    (msg): msg is AssistantMessage =>
      msg.role === "assistant" && Boolean(msg.toolCalls?.length),
  ).length;
  if (toolOnlyTurns > 0) {
    return {
      text: `Sub-agent made ${toolOnlyTurns} tool-calling turn(s) but produced no textual answer or tool output to recover.`,
      partial: true,
      source: "none",
    };
  }

  return { text: "", partial: true, source: "none" };
}

export function countTurns(messages: AgentMessage[]): number {
  return messages.filter((message) => message.role === "assistant").length;
}

export function classifySubagentError(error: unknown): SubagentErrorKind {
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : "";
  if (name === "AbortError" || /\babort(?:ed)?\b/i.test(message)) return "abort";
  if (name === "LlmTimeoutError" || /timed out|timeout/i.test(message)) return "timeout";
  if (/permission denied|plan mode|authorization|policy revision|sandbox policy/i.test(message)) return "permission";
  if (/context (?:window|length)|too many tokens|prompt is too long|token limit/i.test(message)) return "compaction";
  if (/budget|tokens? exhausted|cost budget/i.test(message)) return "budget";
  const numericStatus = (error as { status?: unknown })?.status;
  const numericCode = (error as { code?: unknown })?.code;
  if (numericStatus === 429 || numericCode === 429) return "rate_limit";
  if (/\b429\b|rate.?limit|too many requests|overloaded|quota exceeded/i.test(message)) {
    return "rate_limit";
  }
  if (/model .*not found|invalid model|thinking cannot be disabled|reasoning without a final answer/i.test(message)) return "model";
  return "api";
}

export function partialMessagesFromError(error: unknown): AgentMessage[] | undefined {
  if (!error || typeof error !== "object") return undefined;
  const messages = (error as { messages?: unknown }).messages;
  return Array.isArray(messages) ? messages as AgentMessage[] : undefined;
}

export function partialTextFromError(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const content = (error as { partialContent?: unknown }).partialContent;
  return typeof content === "string" && content.trim() ? content.trim() : undefined;
}

export function buildRuntimeInfo(
  llm: LlmConfig,
  requestedModel: string | undefined,
  switchSucceeded: boolean,
  thinkingMode: ThinkingMode,
): SubagentRuntimeInfo {
  return {
    model: llm.model,
    provider: llm.provider,
    baseUrl: llm.baseUrl,
    thinkingMode,
    thinkingLevel: llm.thinkingLevel,
    modelSwitchSucceeded: switchSucceeded,
    requestedModel,
  };
}

export function mergeAbortSignals(
  ...signals: (AbortSignal | undefined)[]
): { signal: AbortSignal; cleanup: () => void } {
  const active = [...new Set(
    signals.filter((signal): signal is AbortSignal => Boolean(signal)),
  )];
  if (active.length === 0) {
    return { signal: new AbortController().signal, cleanup: () => {} };
  }
  if (active.length === 1) return { signal: active[0]!, cleanup: () => {} };
  return { signal: AbortSignal.any(active), cleanup: () => {} };
}
