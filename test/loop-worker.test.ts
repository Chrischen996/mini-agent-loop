import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { makeLlmConfig } from "../src/llm/index.ts";
import type { LoopEvent } from "../src/loop.ts";
import type { PermissionTurnContext } from "../src/permissions.ts";
import type { Tool } from "../src/tools/types.ts";
import { runAgentTurnInWorker } from "../src/tui/session/loop-worker-client.ts";

function permissionTurn(onExecute?: () => void): PermissionTurnContext {
  const controller = new AbortController();
  return {
    mode: "bypass",
    revision: 1,
    signal: controller.signal,
    authorize: async () => undefined,
    execute: async (tool, args, _signal, beforeExecute, options) => {
      onExecute?.();
      await beforeExecute?.();
      return tool.execute(args, controller.signal, options);
    },
    assertCurrent: () => undefined,
    close: () => undefined,
  };
}

describe("loop worker host", () => {
  it("runs the loop off-thread and executes tools through the permission turn", { timeout: 30_000 }, async () => {
    let requests = 0;
    const server = createHttpServer((request, response) => {
      request.resume();
      request.on("end", () => {
        requests += 1;
        response.writeHead(200, { "content-type": "text/event-stream" });
        if (requests === 1) {
          response.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: "call_echo",
                  type: "function",
                  function: {
                    name: "echo",
                    arguments: JSON.stringify({ text: "worker-tool" }),
                  },
                }],
              },
              finish_reason: null,
            }],
          })}\n\n`);
          response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
        } else {
          response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "worker-final" }, finish_reason: null }] })}\n\n`);
          response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        }
        response.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const llm = makeLlmConfig({
      apiKey: "test",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "faux",
      timeoutMs: 10_000,
    });
    const events: LoopEvent["type"][] = [];
    let permissionExecutions = 0;
    const tool: Tool = {
      name: "echo",
      description: "echo text",
      parameters: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      execute: async (args) => ({ content: `echo:${String(args.text)}` }),
    };
    try {
      const messages = await runAgentTurnInWorker({
        history: [],
        userText: "use the echo tool",
        llm,
        tools: [tool],
        permissionTurn: permissionTurn(() => { permissionExecutions += 1; }),
        runtime: { permissionMode: "bypass", thinkingMode: "fixed" },
        onEvent: (event) => events.push(event.type),
        onCheckpoint: async () => undefined,
        getPendingUserMessages: async () => [],
      });
      assert.ok(events.includes("tool_start"));
      assert.ok(events.includes("tool_end"));
      assert.equal(permissionExecutions, 1, "tool execution must pass through the permission turn");
      assert.ok(messages.some((message) => message.role === "tool" && message.content === "echo:worker-tool"));
      assert.ok(messages.some((message) => message.role === "assistant" && message.content === "worker-final"));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
