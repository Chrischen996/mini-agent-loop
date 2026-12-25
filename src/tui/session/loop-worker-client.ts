import { Worker } from "node:worker_threads";
import type { AgentMessage } from "../../types.ts";
import type { LlmConfig } from "../../llm/index.ts";
import type { AgentRuntimeRef, CheckpointContext, LoopEvent } from "../../loop.ts";
import type { PermissionTurnContext } from "../../permissions.ts";
import type { Tool, ToolResult } from "../../tools/types.ts";
import type {
  LoopWorkerResponse,
  LoopWorkerRuntimeOptions,
  LoopWorkerToolSpec,
} from "./loop-worker-protocol.ts";

export type RunTurnInWorkerInput = {
  history: AgentMessage[];
  userText: string;
  llm: LlmConfig;
  tools: Tool[];
  permissionTurn: PermissionTurnContext;
  runtime: LoopWorkerRuntimeOptions;
  runtimeRef?: AgentRuntimeRef;
  signal?: AbortSignal;
  cwd?: string;
  sessionId?: string;
  onEvent: (event: LoopEvent) => void;
  onCheckpoint: (checkpoint: CheckpointContext) => Promise<void>;
  getPendingUserMessages?: () => Promise<string[]>;
};

function resolveWorkerUrl(): URL {
  return new URL(import.meta.url.endsWith(".ts") ? "./loop-worker.ts" : "./loop-worker.js", import.meta.url);
}

function toolSpecs(tools: Tool[]): LoopWorkerToolSpec[] {
  return tools.map((tool) => {
    const { execute: _execute, ...spec } = tool;
    return spec;
  });
}

/**
 * Run one agent turn in a worker thread.
 *
 * Tools stay on the main thread and are executed through the caller's
 * `permissionTurn`, so moving the loop off-thread does not bypass permission
 * checks. Callers must fall back to the in-process loop when the turn needs
 * non-serializable features (goals, vision preprocessors, dynamic API keys).
 */
export async function runAgentTurnInWorker(input: RunTurnInWorkerInput): Promise<AgentMessage[]> {
  if (input.llm.getApiKey) {
    throw new Error("Loop worker cannot serialize a dynamic getApiKey resolver");
  }
  const toolByName = new Map(input.tools.map((tool) => [tool.name, tool]));
  const worker = new Worker(resolveWorkerUrl());
  let settled = false;
  let abortTimer: ReturnType<typeof setTimeout> | null = null;

  return await new Promise<AgentMessage[]>((resolve, reject) => {
    const finish = (error?: Error, messages?: AgentMessage[]): void => {
      if (settled) return;
      settled = true;
      if (abortTimer !== null) clearTimeout(abortTimer);
      input.signal?.removeEventListener("abort", abort);
      input.permissionTurn.signal.removeEventListener("abort", abort);
      void worker.terminate();
      if (error) reject(error);
      else resolve(messages ?? []);
    };

    const abort = (): void => {
      if (settled) return;
      worker.postMessage({ type: "abort" });
      // A synchronous block inside the worker cannot observe the signal; give
      // the loop a short grace period, then release the UI by terminating it.
      abortTimer = setTimeout(() => {
        finish(Object.assign(new Error("Operation aborted"), { name: "AbortError" }));
      }, 2_000);
      abortTimer.unref?.();
    };

    const handle = async (message: LoopWorkerResponse): Promise<void> => {
      switch (message.type) {
        case "event":
          input.onEvent(message.event);
          return;
        case "tool_execute": {
          if (input.runtimeRef && message.runtimeSnapshot) {
            if (message.runtimeSnapshot.history) input.runtimeRef.history = message.runtimeSnapshot.history;
            if (message.runtimeSnapshot.agentPath) input.runtimeRef.agentPath = message.runtimeSnapshot.agentPath;
          }
          const tool = toolByName.get(message.name);
          if (!tool) {
            worker.postMessage({
              type: "tool_result",
              id: message.id,
              result: { error: `Unknown tool: ${message.name}` },
            });
            return;
          }
          try {
            const result: ToolResult = await input.permissionTurn.execute(
              tool,
              message.args,
              undefined,
              undefined,
              { cwd: input.cwd, sessionId: input.sessionId },
            );
            worker.postMessage({ type: "tool_result", id: message.id, result });
          } catch (error) {
            worker.postMessage({
              type: "tool_result",
              id: message.id,
              result: { error: error instanceof Error ? error.message : String(error) },
            });
          }
          return;
        }
        case "pending_messages_request": {
          let messages: string[] = [];
          try {
            messages = await input.getPendingUserMessages?.() ?? [];
          } catch {
            messages = [];
          }
          worker.postMessage({ type: "pending_messages", id: message.id, messages });
          return;
        }
        case "checkpoint": {
          try {
            await input.onCheckpoint(message.checkpoint);
            worker.postMessage({ type: "checkpoint_ack", id: message.id });
          } catch (error) {
            worker.postMessage({
              type: "checkpoint_ack",
              id: message.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          return;
        }
        case "done":
          finish(undefined, message.messages);
          return;
        case "error":
          finish(new Error(message.message));
          return;
      }
    };

    worker.on("message", (message: LoopWorkerResponse) => {
      void handle(message).catch((error) => {
        finish(error instanceof Error ? error : new Error(String(error)));
      });
    });
    worker.on("error", (error) => finish(error));
    worker.on("exit", (code) => {
      if (!settled) finish(new Error(`Loop worker exited with code ${code}`));
    });

    input.signal?.addEventListener("abort", abort, { once: true });
    input.permissionTurn.signal.addEventListener("abort", abort, { once: true });
    worker.postMessage({
      type: "run",
      history: input.history,
      userText: input.userText,
      llm: input.llm,
      tools: toolSpecs(input.tools),
      options: input.runtime,
    });
    if (input.signal?.aborted || input.permissionTurn.signal.aborted) abort();
  });
}
