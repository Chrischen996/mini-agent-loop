// Worker-thread host for one TUI agent turn.
//
// The loop, context management and provider streaming run here; real tools
// stay on the main thread and are invoked through `tool_execute` RPC so the
// existing permission turn remains authoritative.

import { parentPort } from "node:worker_threads";
import { runAgentTurn, type AgentRuntimeRef, type CheckpointContext, type LoopEvent } from "../../loop.ts";
import { discoverWorkspaceSkills, getWorkspaceSkillRegistry } from "../../skills/index.ts";
import type { Tool, ToolResult } from "../../tools/types.ts";
import type {
  LoopWorkerRequest,
  LoopWorkerResponse,
  LoopWorkerToolSpec,
} from "./loop-worker-protocol.ts";

if (!parentPort) {
  throw new Error("loop-worker must run inside a worker thread");
}
const port = parentPort;

let nextRequestId = 0;
const pendingTools = new Map<string, { resolve: (result: ToolResult) => void; reject: (error: Error) => void }>();
const pendingQuestions = new Map<string, { resolve: (messages: string[]) => void; reject: (error: Error) => void }>();
const pendingCheckpoints = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
let abortController: AbortController | null = null;
const discoveredSkillWorkspaces = new Set<string>();

function post(message: LoopWorkerResponse): void {
  port.postMessage(message);
}

function abortError(): Error {
  return Object.assign(new Error("Operation aborted"), { name: "AbortError" });
}

function rejectPending(error: Error): void {
  for (const pending of pendingTools.values()) pending.reject(error);
  for (const pending of pendingQuestions.values()) pending.reject(error);
  for (const pending of pendingCheckpoints.values()) pending.reject(error);
  pendingTools.clear();
  pendingQuestions.clear();
  pendingCheckpoints.clear();
}

function remoteTools(specs: LoopWorkerToolSpec[], runtimeRef: AgentRuntimeRef): Tool[] {
  return specs.map((spec) => ({
    ...spec,
    execute: async (args: Record<string, unknown>): Promise<ToolResult> => {
      const id = `tool-${++nextRequestId}`;
      const includeSnapshot = spec.name === "spawn_agent"
        || spec.name === "subagent"
        || spec.name === "subagent_batch";
      const runtimeSnapshot = includeSnapshot
        ? {
            ...(runtimeRef.agentPath ? { agentPath: runtimeRef.agentPath } : {}),
            ...(runtimeRef.history ? { history: runtimeRef.history } : {}),
          }
        : undefined;
      return new Promise<ToolResult>((resolve, reject) => {
        pendingTools.set(id, { resolve, reject });
        post({
          type: "tool_execute",
          id,
          name: spec.name,
          args,
          ...(runtimeSnapshot ? { runtimeSnapshot } : {}),
        });
      });
    },
  }));
}

async function run(request: Extract<LoopWorkerRequest, { type: "run" }>): Promise<void> {
  abortController = new AbortController();
  const runtimeRef: AgentRuntimeRef = {
    ...(request.options.agentPath ? { agentPath: request.options.agentPath } : {}),
  };
  try {
    const skillWorkspace = request.options.validationWorkspace ?? request.options.runtimeContext?.cwd ?? process.cwd();
    const skillRegistry = getWorkspaceSkillRegistry(skillWorkspace);
    if (!discoveredSkillWorkspaces.has(skillWorkspace)) {
      await discoverWorkspaceSkills(skillWorkspace, skillRegistry).catch(() => undefined);
      discoveredSkillWorkspaces.add(skillWorkspace);
    }
    const messages = await runAgentTurn(request.history, request.userText, {
      llm: request.llm,
      tools: remoteTools(request.tools, runtimeRef),
      runtimeRef,
      signal: abortController.signal,
      // Tool execution is delegated to the parent thread's PermissionTurnContext.
      // This callback makes that host-owned boundary explicit to the loop;
      // worker turns that need interactive ask mode stay in the main thread.
      authorizeTool: async () => undefined,
      userContent: request.options.userContent,
      permissionMode: request.options.permissionMode,
      sessionPhase: request.options.sessionPhase,
      runtimeContext: request.options.runtimeContext,
      autoValidate: request.options.autoValidate,
      validationWorkspace: request.options.validationWorkspace,
      autoCheckpoint: request.options.autoCheckpoint,
      thinkingMode: request.options.thinkingMode,
      skillNames: request.options.skillNames,
      skillRegistry,
      autoSubagent: request.options.autoSubagent,
      globalTokenBudget: request.options.globalTokenBudget,
      runPolicy: request.options.runPolicy,
      initialBudgetUsage: request.options.initialBudgetUsage,
      isContinuation: request.options.isContinuation,
      context: request.options.context,
      workspaceSnapshot: request.options.workspaceSnapshot,
      agentsMd: request.options.agentsMd,
      memorySection: request.options.memorySection,
      onEvent: (event: LoopEvent) => post({ type: "event", event }),
      getPendingUserMessages: async () => {
        const id = `pending-${++nextRequestId}`;
        return new Promise<string[]>((resolve, reject) => {
          pendingQuestions.set(id, { resolve, reject });
          post({ type: "pending_messages_request", id });
        });
      },
      onCheckpoint: async (checkpoint: CheckpointContext) => {
        const id = `checkpoint-${++nextRequestId}`;
        await new Promise<void>((resolve, reject) => {
          pendingCheckpoints.set(id, { resolve, reject });
          post({ type: "checkpoint", id, checkpoint });
        });
      },
    });
    post({ type: "done", messages });
  } catch (error) {
    post({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
    });
  } finally {
    rejectPending(abortError());
  }
}

port.on("message", (message: LoopWorkerRequest) => {
  switch (message.type) {
    case "run":
      void run(message);
      break;
    case "tool_result": {
      const pending = pendingTools.get(message.id);
      if (!pending) break;
      pendingTools.delete(message.id);
      if ("error" in message.result) pending.reject(new Error(message.result.error));
      else pending.resolve(message.result);
      break;
    }
    case "pending_messages": {
      const pending = pendingQuestions.get(message.id);
      if (!pending) break;
      pendingQuestions.delete(message.id);
      pending.resolve(message.messages);
      break;
    }
    case "checkpoint_ack": {
      const pending = pendingCheckpoints.get(message.id);
      if (!pending) break;
      pendingCheckpoints.delete(message.id);
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve();
      break;
    }
    case "abort":
      abortController?.abort();
      rejectPending(abortError());
      break;
  }
});
