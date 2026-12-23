import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { contentAsString } from "../src/content.ts";
import { makeLlmConfig } from "../src/llm/index.ts";
import { runAgentLoop, runAgentTurn } from "../src/loop.ts";
import { PermissionManager } from "../src/permissions.ts";
import type { Tool } from "../src/tools/types.ts";
import type { AgentMessage } from "../src/types.ts";

const llm = makeLlmConfig({ apiKey: "test", baseUrl: "http://localhost/v1", model: "faux" });

function writingTool(execute: Tool["execute"]): Tool {
  return {
    name: "custom_write",
    description: "Write data",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    capabilities: { writeWorkspace: true, requiresApproval: true },
    execute,
  };
}

function toolCallChat(name = "custom_write") {
  let calls = 0;
  return async (
    _config: import("../src/llm/index.ts").LlmConfig,
    _history: AgentMessage[],
  ): Promise<import("../src/types.ts").AssistantMessage> => {
    calls += 1;
    return calls === 1
      ? {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "write-1", name, arguments: {} }],
        }
      : { role: "assistant", content: "finished" };
  };
}

function toolResults(messages: AgentMessage[]) {
  return messages.filter((message) => message.role === "tool");
}

describe("SDK permission boundary", () => {
  it("enforces plan mode by default before writes, validation, or checkpoints execute", async () => {
    let executions = 0;
    let systemPrompt = "";
    const respond = toolCallChat();
    const messages = await runAgentLoop("perform the write", {
      llm,
      tools: [writingTool(async () => {
        executions += 1;
        return { content: "unexpected write" };
      })],
      autoValidate: true,
      autoCheckpoint: true,
      chat: async (_config, history) => {
        const system = history.find((message) => message.role === "system");
        systemPrompt = typeof system?.content === "string" ? system.content : "";
        return respond(_config, history);
      },
    });

    const results = toolResults(messages);
    assert.match(systemPrompt, /mode=plan/);
    assert.equal(executions, 0);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.isError, true);
    assert.match(contentAsString(results[0]!.content), /plan mode is analysis-only/);
    assert.equal(results.some((message) => message.name === "validate_workspace" || message.name === "git_checkpoint"), false);
  });

  it("executes a write when bypass is explicitly selected", async () => {
    let executions = 0;
    const messages = await runAgentLoop("perform the write", {
      llm,
      tools: [writingTool(async () => {
        executions += 1;
        return { content: "write completed" };
      })],
      permissionMode: "bypass",
      chat: toolCallChat(),
    });

    assert.equal(executions, 1);
    assert.ok(toolResults(messages).some((message) => message.content === "write completed" && !message.isError));
  });

  it("rejects headless ask mode before calling the model", async () => {
    let modelCalls = 0;
    await assert.rejects(
      runAgentTurn([], "run", {
        llm,
        tools: [],
        permissionMode: "ask",
        chat: async () => {
          modelCalls += 1;
          return { role: "assistant", content: "should not run" };
        },
      }),
      /available only in the interactive TUI/,
    );
    assert.equal(modelCalls, 0);
  });

  it("keeps host authorizeTool semantics when a host supplies the authorization callback", async () => {
    let authorized = 0;
    let executions = 0;
    const messages = await runAgentLoop("perform the write", {
      llm,
      tools: [writingTool(async () => {
        executions += 1;
        return { content: "host-approved write" };
      })],
      permissionMode: "plan",
      authorizeTool: async () => { authorized += 1; },
      chat: toolCallChat(),
    });

    assert.equal(authorized, 1);
    assert.equal(executions, 1);
    assert.ok(toolResults(messages).some((message) => message.content === "host-approved write"));
  });

  it("keeps a host permission turn authoritative over the mode option", async () => {
    const manager = new PermissionManager("plan");
    const permissionTurn = manager.beginTurn("sdk-host-test", () => {});
    let executions = 0;
    try {
      const messages = await runAgentTurn([], "perform the write", {
        llm,
        tools: [writingTool(async () => {
          executions += 1;
          return { content: "unexpected write" };
        })],
        permissionMode: "bypass",
        permissionTurn,
        chat: toolCallChat(),
      });
      assert.equal(executions, 0);
      assert.ok(toolResults(messages).some((message) => message.isError === true));
    } finally {
      permissionTurn.close();
    }
  });
});
