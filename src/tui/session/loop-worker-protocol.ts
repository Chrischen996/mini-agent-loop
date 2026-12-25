import type { AgentMessage, MessageContent } from "../../types.ts";
import type { LlmConfig } from "../../llm/index.ts";
import type { LoopEvent } from "../../loop.ts";
import type { PermissionMode } from "../../permissions.ts";
import type { AgentBudgetUsage, AgentRunPolicy, CheckpointContext } from "../../loop.ts";
import type { RuntimeExecutionContext } from "../../runtime/policy-types.ts";
import type { ThinkingMode } from "../../thinking-policy.ts";
import type { AutoSubagentOptions } from "../../subagent/auto.ts";
import type { Tool, ToolResult } from "../../tools/types.ts";
import type { ContextManagerOptions } from "../../context.ts";

/** Tool metadata cloned into the worker; `execute` is replaced by an RPC proxy. */
export type LoopWorkerToolSpec = Omit<Tool, "execute">;

export type LoopWorkerLlmConfig = Omit<LlmConfig, "getApiKey">;

export type LoopWorkerRuntimeOptions = {
  runPolicy?: AgentRunPolicy;
  initialBudgetUsage?: AgentBudgetUsage;
  isContinuation?: boolean;
  userContent?: MessageContent;
  permissionMode?: PermissionMode;
  sessionPhase?: import("../../plan/types.ts").SessionPhase;
  runtimeContext?: RuntimeExecutionContext;
  autoValidate?: boolean;
  validationWorkspace?: string;
  autoCheckpoint?: boolean;
  thinkingMode?: ThinkingMode;
  skillNames?: string[];
  autoSubagent?: AutoSubagentOptions;
  globalTokenBudget?: number;
  context?: ContextManagerOptions;
  workspaceSnapshot?: { generatedAt: number; content: string };
  agentsMd?: string;
  memorySection?: string;
  agentPath?: string;
};

export type LoopWorkerRunRequest = {
  type: "run";
  history: AgentMessage[];
  userText: string;
  llm: LoopWorkerLlmConfig;
  tools: LoopWorkerToolSpec[];
  options: LoopWorkerRuntimeOptions;
};

export type LoopWorkerRequest =
  | LoopWorkerRunRequest
  | { type: "tool_result"; id: string; result: ToolResult | { error: string } }
  | { type: "pending_messages"; id: string; messages: string[] }
  | { type: "checkpoint_ack"; id: string; error?: string }
  | { type: "abort" };

export type LoopWorkerResponse =
  | {
      type: "tool_execute";
      id: string;
      name: string;
      args: Record<string, unknown>;
      runtimeSnapshot?: { agentPath?: string; history?: AgentMessage[] };
    }
  | { type: "pending_messages_request"; id: string }
  | { type: "checkpoint"; id: string; checkpoint: CheckpointContext }
  | { type: "event"; event: LoopEvent }
  | { type: "done"; messages: AgentMessage[] }
  | { type: "error"; message: string; stack?: string };
