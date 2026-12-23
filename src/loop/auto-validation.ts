import { isAbortError } from "../llm/index.ts";
import type { PermissionTurnContext } from "../permissions.ts";
import type { RuntimeExecutionContext } from "../runtime/policy-types.ts";
import {
  executeToolWithBroker,
  type ToolExecutionAuditEvent,
  type ToolExecutionBroker,
} from "../runtime/tool-execution-broker.ts";
import type { Tool, ToolResult } from "../tools/types.ts";
import { createValidationTool } from "../tools/validation.ts";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "../types.ts";
import { WRITE_LIKE_TOOL_NAMES } from "./auto-checkpoint.ts";

export type AutoValidationOptions = {
  turn: number;
  processedToolMessages: readonly ToolResultMessage[];
  workspace: string;
  broker: ToolExecutionBroker;
  runtimeContext: RuntimeExecutionContext;
  signal?: AbortSignal;
  permissionTurn?: PermissionTurnContext;
  authorizeTool?: (tool: Tool, args: Record<string, unknown>, signal?: AbortSignal) => Promise<void>;
  onAudit?: (event: ToolExecutionAuditEvent) => void;
  emitAssistant: (message: AssistantMessage) => unknown;
  emitToolStart: (call: ToolCall) => void;
};

export type AutoValidationOutcome = {
  call: ToolCall;
  result: ToolResult;
  message: ToolResultMessage;
};

/**
 * Run workspace validation after a successful write-like tool call in this turn.
 * Returns undefined when no such write happened.
 *
 * Validation is a process execution like any other, so it goes through the
 * broker: the permission turn and the sandbox policy apply.
 * A policy denial is reported to the model as a tool error; an abort rethrows.
 */
export async function runAutoValidation(options: AutoValidationOptions): Promise<AutoValidationOutcome | undefined> {
  const wroteSomething = options.processedToolMessages.some(
    (message) => !message.isError && WRITE_LIKE_TOOL_NAMES.includes(message.name),
  );
  if (!wroteSomething) return undefined;

  const call: ToolCall = { id: `auto_validation_${options.turn}`, name: "validate_workspace", arguments: {} };
  await options.emitAssistant({ role: "assistant", content: "", toolCalls: [call] });
  options.emitToolStart(call);

  let result: ToolResult;
  try {
    result = await executeToolWithBroker({
      broker: options.broker,
      tool: createValidationTool(options.workspace),
      args: {},
      runtimeContext: { ...options.runtimeContext, cwd: options.runtimeContext.cwd ?? options.workspace },
      signal: options.signal,
      permissionTurn: options.permissionTurn,
      authorizeTool: options.authorizeTool,
      onAudit: options.onAudit,
    });
  } catch (err) {
    if (isAbortError(err)) throw err;
    result = {
      content: `Automatic validation skipped: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
    };
  }

  const message: ToolResultMessage = {
    role: "tool",
    toolCallId: call.id,
    name: call.name,
    content: result.content,
    isError: result.isError,
  };
  return { call, result, message };
}
