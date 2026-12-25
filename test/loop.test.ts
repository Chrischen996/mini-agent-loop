import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  applyPermissionModePrompt,
  createAgentHistory,
  restoreAgentHistory,
  RunStoppedError,
  runAgentLoop,
  runAgentTurn,
  buildSystemPrompt,
  type CheckpointContext,
  type LoopEvent,
} from "../src/loop.ts";
import { contentAsString } from "../src/content.ts";
import { makeLlmConfig } from "../src/llm/index.ts";
import { LlmTimeoutError } from "../src/llm/retry.ts";
import { createDefaultTools, createReadTool } from "../src/tools/index.ts";
import { createTodoWriteTool } from "../src/tools/todo-write.ts";
import type { Tool } from "../src/tools/types.ts";
import { PermissionManager } from "../src/permissions.ts";
import {
  createFauxChat,
  createUnknownToolFauxChat,
} from "./faux-model.ts";
import { streamChat } from "../src/llm/index.ts";
import type { AgentMessage } from "../src/types.ts";
import type { Skill } from "../src/skills/types.ts";

function loopSseResponse(chunks: string[]): Response {
  const payload = chunks.map((chunk) => `data: ${chunk}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(payload, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

const dummyLlm = makeLlmConfig({
  apiKey: "test-key",
  baseUrl: "http://localhost/v1",
  model: "faux",
});

describe("runAgentLoop", () => {
  it("replaces only the base prompt when restoring a compacted history", () => {
    const summary = {
      role: "system" as const,
      content: "[Conversation summary - older messages were compacted to fit the context window]\nkeep this\n[End conversation summary]",
    };
    const restored = restoreAgentHistory(
      [
        { role: "system", content: "old system" },
        summary,
        { role: "user", content: "continue" },
      ],
      "new system",
    );

    assert.equal(restored[0]?.content, "new system");
    assert.equal(restored[1], summary);
    assert.equal(restored[2]?.content, "continue");
  });

  it("emits todo_updated without adding a visible TodoWrite result to the model contract", async () => {
    let calls = 0;
    const events: import("../src/loop.ts").LoopEvent[] = [];
    const messages = await runAgentLoop("track this work", {
      llm: dummyLlm,
      tools: [createTodoWriteTool() as Tool],
      onEvent: (event) => events.push(event),
      chat: async () => {
        calls += 1;
        return calls === 1
          ? {
              role: "assistant",
              content: "",
              toolCalls: [{
                id: "todo_1",
                name: "TodoWrite",
                arguments: {
                  todos: [
                    { content: "Track work", activeForm: "Tracking work", status: "in_progress" },
                  ],
                },
              }],
            }
          : { role: "assistant", content: "done" };
      },
    });

    const todoEvent = events.find((event) => event.type === "todo_updated");
    assert.ok(todoEvent && todoEvent.type === "todo_updated");
    assert.equal(todoEvent.todos[0]?.status, "in_progress");
    assert.ok(messages.some((message) => message.role === "tool" && message.name === "TodoWrite"));
  });

  it("enforces an exhausted global token budget before the parent model call", async () => {
    let chatCalled = false;
    const events: LoopEvent[] = [];
    const checkpoints: CheckpointContext[] = [];
    await assert.rejects(
      () => runAgentLoop("budget check", {
        llm: dummyLlm,
        tools: [],
        globalTokenBudget: 0,
        onEvent: (event) => events.push(event),
        onCheckpoint: async (checkpoint) => { checkpoints.push(checkpoint); },
        chat: async () => {
          chatCalled = true;
          return { role: "assistant", content: "must not run" };
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof RunStoppedError);
        assert.equal(error.stopReason, "budget_exhausted");
        assert.match(error.message, /Global agent token budget exhausted/);
        return true;
      },
    );
    assert.equal(chatCalled, false);
    assert.equal(events.some((event) => event.type === "done"), false);
    assert.equal(events.filter((event) => event.type === "run_stopped").length, 1);
    assert.equal(checkpoints.at(-1)?.reason, "paused");
    assert.equal(checkpoints.at(-1)?.stopReason, "budget_exhausted");
  });

  it("accounts parent assistant usage in the shared runtime budget", async () => {
    const runtimeRef: import("../src/loop.ts").AgentRuntimeRef = {};
    const messages = await runAgentLoop("budget usage", {
      llm: dummyLlm,
      tools: [],
      globalTokenBudget: 10,
      runtimeRef,
      chat: async () => ({
        role: "assistant",
        content: "done",
        usage: {
          promptTokens: 4,
          inputTokens: 4,
          completionTokens: 1,
          totalTokens: 5,
        },
      } as import("../src/types.ts").AssistantMessage & { usage: { promptTokens: number; inputTokens: number; completionTokens: number; totalTokens: number } }),
    });
    assert.equal(messages.at(-1)?.role, "assistant");
    assert.equal(runtimeRef.globalBudgetState?.used, 5);
  });

  it("charges assistant usage to a cross-process token ledger", async () => {
    let used = 3;
    const runtimeRef: import("../src/loop.ts").AgentRuntimeRef = {
      globalBudgetState: {
        used,
        limit: 20,
        tokenLedger: {
          readTokens: async () => used,
          consumeTokens: async (delta) => (used += delta),
        },
      },
    };
    await runAgentLoop("shared budget usage", {
      llm: dummyLlm,
      tools: [],
      globalTokenBudget: 20,
      runtimeRef,
      chat: async () => ({
        role: "assistant",
        content: "done",
        usage: { promptTokens: 4, inputTokens: 4, completionTokens: 1, totalTokens: 5 },
      } as import("../src/types.ts").AssistantMessage & { usage: { promptTokens: number; inputTokens: number; completionTokens: number; totalTokens: number } }),
    });
    assert.equal(used, 8);
    assert.equal(runtimeRef.globalBudgetState?.used, 8);
  });

  it("injects messages sent to a running task before its next model turn", async () => {
    let pollCount = 0;
    let sawFollowUp = false;
    const messages = await runAgentLoop("initial task", {
      llm: dummyLlm,
      tools: [],
      getPendingUserMessages: async () => {
        pollCount += 1;
        return pollCount === 2 ? ["also inspect the edge case"] : [];
      },
      chat: async (_config, conversation) => {
        sawFollowUp = conversation.some((message) => message.role === "user" && message.content === "also inspect the edge case");
        return { role: "assistant", content: sawFollowUp ? "included the edge case" : "initial result" };
      },
    });

    assert.equal(sawFollowUp, true);
    assert.equal(messages.at(-1)?.role, "assistant");
    assert.equal(messages.at(-1)?.content, "included the edge case");
  });

  it("retries a transient network failure before failing the turn", async () => {
    let calls = 0;
    const events: import("../src/loop.ts").LoopEvent[] = [];
    const messages = await runAgentLoop("retry transient provider failure", {
      llm: dummyLlm,
      tools: [],
      chat: async () => {
        calls += 1;
        if (calls === 1) throw new Error("LLM network error: ECONNRESET");
        return { role: "assistant", content: "recovered" };
      },
      onEvent: (event) => events.push(event),
    });

    assert.equal(calls, 2);
    assert.equal(messages.at(-1)?.role, "assistant");
    assert.equal((messages.at(-1) as { content: string }).content, "recovered");
    const retry = events.find((event) => event.type === "retry_attempt");
    assert.ok(retry && retry.type === "retry_attempt");
    if (retry?.type === "retry_attempt") {
      assert.equal(retry.errorType, "network");
      assert.equal(retry.attempt, 1);
    }
  });

  it("happy path: user -> assistant(toolCalls) -> tool -> assistant(text)", async () => {
    const tools = createDefaultTools(process.cwd());
    const chat = createFauxChat({
      readPath: "package.json",
      toolCallId: "call_read_1",
    });

    const messages = await runAgentLoop("read package.json and summarize", {
      llm: dummyLlm,
      tools,
      chat,
    });

    const roles = messages.map((m) => m.role);
    assert.deepEqual(roles, ["system", "user", "assistant", "tool", "assistant"]);

    const firstAssistant = messages[2];
    assert.equal(firstAssistant.role, "assistant");
    if (firstAssistant.role !== "assistant") return;
    assert.ok(firstAssistant.toolCalls?.length === 1);
    assert.equal(firstAssistant.toolCalls?.[0]?.name, "read");
    assert.equal(firstAssistant.toolCalls?.[0]?.id, "call_read_1");

    const toolMsg = messages[3];
    assert.equal(toolMsg.role, "tool");
    if (toolMsg.role !== "tool") return;
    assert.equal(toolMsg.toolCallId, "call_read_1");
    assert.equal(toolMsg.name, "read");
    assert.notEqual(toolMsg.isError, true);
    assert.match(
      contentAsString(toolMsg.content),
      /"name"\s*:\s*"@krischen99999\/mini-agent-loop"/,
    );

    const finalAssistant = messages[4];
    assert.equal(finalAssistant.role, "assistant");
    if (finalAssistant.role !== "assistant") return;
    assert.ok(!finalAssistant.toolCalls?.length);
    assert.match(finalAssistant.content, /mini-agent/);
  });

  it("every tool call id has a matching tool result", async () => {
    const tools = createDefaultTools(process.cwd());
    const chat = createFauxChat({ toolCallId: "id_must_match" });

    const messages = await runAgentLoop("test pairing", {
      llm: dummyLlm,
      tools,
      chat,
    });

    const callIds = messages
      .filter((m) => m.role === "assistant")
      .flatMap((m) => (m.role === "assistant" ? m.toolCalls ?? [] : []))
      .map((c) => c.id);

    const resultIds = messages
      .filter((m) => m.role === "tool")
      .map((m) => (m.role === "tool" ? m.toolCallId : ""));

    for (const id of callIds) {
      assert.ok(
        resultIds.includes(id),
        `missing tool result for tool call id ${id}`,
      );
    }
  });

  it("records paired automatic validation after a successful write", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "mini-agent-auto-validation-"));
    try {
      await writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"" } }), "utf8");
      let calls = 0;
      const messages = await runAgentLoop("write", {
        llm: dummyLlm,
        tools: [{
          name: "write",
          description: "write",
          parameters: { type: "object" },
          execute: async () => ({ content: "written" }),
        }],
        permissionMode: "bypass",
        autoValidate: true,
        validationWorkspace: root,
        chat: async () => {
          calls += 1;
          return calls === 1
            ? { role: "assistant", content: "", toolCalls: [{ id: "write_1", name: "write", arguments: {} }] }
            : { role: "assistant", content: "done" };
        },
      });
      const validationAssistant = messages.find((message) => message.role === "assistant" && message.toolCalls?.[0]?.name === "validate_workspace");
      const validationTool = messages.find((message) => message.role === "tool" && message.name === "validate_workspace");
      assert.ok(validationAssistant);
      assert.ok(validationTool && validationTool.role === "tool");
      if (validationAssistant?.role === "assistant" && validationTool?.role === "tool") {
        assert.equal(validationTool.toolCallId, validationAssistant.toolCalls?.[0]?.id);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("skips automatic validation when runtime policy does not allow the tool", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "mini-agent-auto-validation-denied-"));
    try {
      await writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"" } }), "utf8");
      let calls = 0;
      const messages = await runAgentLoop("write", {
        llm: dummyLlm,
        tools: [{
          name: "write",
          description: "write",
          parameters: { type: "object" },
          execute: async () => ({ content: "written" }),
        }],
        permissionMode: "bypass",
        autoValidate: true,
        validationWorkspace: root,
        runtimeContext: { allowedTools: ["write"] },
        chat: async () => {
          calls += 1;
          return calls === 1
            ? { role: "assistant", content: "", toolCalls: [{ id: "write_1", name: "write", arguments: {} }] }
            : { role: "assistant", content: "done" };
        },
      });
      // The call/result pair must still exist so the transcript stays valid,
      // but the result reports that policy skipped validation.
      const validationTool = messages.find((message) => message.role === "tool" && message.name === "validate_workspace");
      assert.ok(validationTool && validationTool.role === "tool");
      assert.equal(validationTool.isError, true);
      assert.match(String(validationTool.content), /not allowed by the active runtime policy/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("skips automatic validation when required sandbox isolation is unavailable", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "mini-agent-auto-validation-sandbox-"));
    try {
      await writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"" } }), "utf8");
      let calls = 0;
      const messages = await runAgentLoop("write", {
        llm: dummyLlm,
        tools: [{
          name: "write",
          description: "write",
          parameters: { type: "object" },
          // Declared as non-writing on purpose: this test isolates the gate on
          // the *validation* step, so the write call itself must clear the
          // sandbox check before auto-validation is attempted.
          capabilities: { writeWorkspace: false },
          execute: async () => ({ content: "written" }),
        }],
        autoValidate: true,
        validationWorkspace: root,
        runtimeContext: { sandboxMode: "required", sandboxIsolation: "none" },
        chat: async () => {
          calls += 1;
          return calls === 1
            ? { role: "assistant", content: "", toolCalls: [{ id: "write_1", name: "write", arguments: {} }] }
            : { role: "assistant", content: "done" };
        },
      });
      const validationTool = messages.find((message) => message.role === "tool" && message.name === "validate_workspace");
      assert.ok(validationTool && validationTool.role === "tool");
      assert.equal(validationTool.isError, true);
      assert.match(String(validationTool.content), /Sandbox policy|secure isolation/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("unknown tool becomes isError tool result without throwing", async () => {
    const tools = createDefaultTools(process.cwd());
    const chat = createUnknownToolFauxChat("call_unknown_1");

    const messages = await runAgentLoop("call a missing tool", {
      llm: dummyLlm,
      tools,
      chat,
    });

    const toolMsg = messages.find((m) => m.role === "tool");
    assert.ok(toolMsg && toolMsg.role === "tool");
    if (!toolMsg || toolMsg.role !== "tool") return;
    assert.equal(toolMsg.isError, true);
    assert.match(contentAsString(toolMsg.content), /Unknown tool: not_a_real_tool/);

    const final = messages[messages.length - 1];
    assert.equal(final.role, "assistant");
  });

  it("validation failure becomes isError tool result without throwing", async () => {
    const tools = createDefaultTools(process.cwd());
    let callCount = 0;
    const chat = async (): Promise<import("../src/types.ts").AssistantMessage> => {
      callCount += 1;
      if (callCount === 1) {
        return {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "call_bad_args",
              name: "read",
              // missing required path
              arguments: { limit: 1 },
            },
          ],
        };
      }
      return { role: "assistant", content: "handled validation error" };
    };

    const messages = await runAgentLoop("bad args", {
      llm: dummyLlm,
      tools,
      chat,
    });

    const toolMsg = messages.find((m) => m.role === "tool");
    assert.ok(toolMsg && toolMsg.role === "tool");
    if (!toolMsg || toolMsg.role !== "tool") return;
    assert.equal(toolMsg.isError, true);
    assert.match(contentAsString(toolMsg.content), /Missing required argument: path/);
  });

  it("continues past 80 turns until the model completes when no cap is configured", async () => {
    const tools: Tool[] = [createReadTool(process.cwd()) as Tool];
    let calls = 0;
    const messages = await runAgentLoop("continue until done", {
      llm: dummyLlm,
      tools,
      chat: async () => {
        calls += 1;
        if (calls <= 81) {
          return {
            role: "assistant",
            content: "",
            toolCalls: [{ id: `read_${calls}`, name: "read", arguments: { path: "package.json" } }],
          };
        }
        return { role: "assistant", content: "finished" };
      },
    });

    assert.equal(calls, 82);
    assert.equal(messages.filter((message) => message.role === "tool").length, 81);
    assert.equal(messages.at(-1)?.role, "assistant");
  });

  it("stops through an explicit run budget instead of a fixed turn cap", async () => {
    const tools = createDefaultTools(process.cwd());
    const events: import("../src/loop.ts").LoopEvent[] = [];

    await assert.rejects(
      () => runAgentLoop("loop until budget", {
        llm: dummyLlm,
        tools,
        runPolicy: { toolCallBudget: 2 },
        onEvent: (event) => events.push(event),
        chat: async () => {
          const callNumber = events.filter((event) => event.type === "tool_start").length + 1;
          return {
            role: "assistant",
            content: "",
            toolCalls: [{
              id: `budget_${callNumber}`,
              name: "read",
              arguments: { path: "package.json" },
            }],
          };
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof RunStoppedError);
        assert.equal(error.stopReason, "budget_exhausted");
        assert.equal(error.messages.filter((message) => message.role === "tool").length, 2);
        return true;
      },
    );
    assert.ok(events.some((event) => event.type === "run_stopped" && event.stopReason === "budget_exhausted"));
  });
});

describe("runAgentTurn", () => {
  it("attributes a generated plan to the runtime session, not a shared placeholder", async () => {
    const sessionId = `plan-owner-${Date.now()}`;
    const events: import("../src/plan/types.ts").PlanActEvent[] = [];

    await runAgentTurn(createAgentHistory(), "plan it", {
      llm: dummyLlm,
      tools: [],
      sessionPhase: "planning",
      runtimeContext: { sessionId },
      onPlanEvent: (event) => events.push(event),
      chat: async () => ({
        role: "assistant",
        content: [
          "```json",
          JSON.stringify({
            summary: "Do the thing",
            steps: [{ id: "step_1", order: 1, description: "read the file", tool: "read", arguments: {} }],
          }),
          "```",
        ].join("\n"),
      }),
    });

    const started = events.find((event) => event.type === "planning_started");
    assert.ok(started && started.type === "planning_started");
    assert.equal(started.sessionId, sessionId);

    const generated = events.find((event) => event.type === "plan_generated");
    assert.ok(generated && generated.type === "plan_generated");
    assert.equal(generated.plan.sessionId, sessionId);
  });

  it("does not report planning started when resuming another plan phase", async () => {
    const events: import("../src/plan/types.ts").PlanActEvent[] = [];

    await runAgentTurn(createAgentHistory(), "continue", {
      llm: dummyLlm,
      tools: [],
      sessionPhase: "review",
      onPlanEvent: (event) => events.push(event),
      chat: async () => ({ role: "assistant", content: "ok" }),
    });

    assert.deepEqual(events, []);
  });

  it("applies a leading thinking command before the first model call and cleans the prompt", async () => {
    let capturedConfig: typeof dummyLlm | undefined;
    let capturedMessages: import("../src/types.ts").AgentMessage[] | undefined;
    const reasoningLlm = makeLlmConfig({
      apiKey: "test",
      baseUrl: "http://localhost/v1",
      model: "faux",
      reasoning: true,
      thinkingLevel: "medium",
    });

    const messages = await runAgentTurn(createAgentHistory(), "/think:high inspect this", {
      llm: reasoningLlm,
      tools: [],
      chat: async (config, inputMessages) => {
        capturedConfig = config;
        capturedMessages = inputMessages;
        return { role: "assistant", content: "done" };
      },
    });

    assert.equal(capturedConfig?.thinkingLevel, "high");
    assert.equal(capturedMessages?.find((message) => message.role === "user")?.content, "inspect this");
    assert.equal(messages.find((message) => message.role === "user")?.content, "inspect this");
  });

  it("emits an adaptive initial decision before the first model call", async () => {
    const configs: typeof dummyLlm[] = [];
    const events: import("../src/loop.ts").LoopEvent[] = [];
    const reasoningLlm = makeLlmConfig({
      apiKey: "test",
      baseUrl: "http://localhost/v1",
      model: "faux",
      reasoning: true,
      thinkingLevel: "medium",
    });

    await runAgentTurn(createAgentHistory(), "Explain this module", {
      llm: reasoningLlm,
      tools: [],
      thinkingMode: "adaptive",
      onEvent: (event) => events.push(event),
      chat: async (config) => {
        configs.push(config);
        return { role: "assistant", content: "done" };
      },
    });

    assert.equal(configs[0]?.thinkingLevel, "low");
    const policyEvent = events.find((event) => event.type === "thinking_policy");
    assert.ok(policyEvent && policyEvent.type === "thinking_policy");
    if (policyEvent?.type === "thinking_policy") {
      assert.equal(policyEvent.phase, "initial");
      assert.equal(policyEvent.level, "low");
    }
  });

  it("escalates adaptive effort after a tool failure for the next model call", async () => {
    const configs: typeof dummyLlm[] = [];
    const events: import("../src/loop.ts").LoopEvent[] = [];
    let calls = 0;
    const reasoningLlm = makeLlmConfig({
      apiKey: "test",
      baseUrl: "http://localhost/v1",
      model: "faux",
      reasoning: true,
      thinkingLevel: "medium",
    });
    const failingTool: Tool = {
      name: "failing_tool",
      description: "always fails",
      parameters: { type: "object" },
      execute: async () => ({ content: "failure", isError: true }),
    };

    await runAgentTurn(createAgentHistory(), "Explain this failure", {
      llm: reasoningLlm,
      tools: [failingTool],
      thinkingMode: "adaptive",
      onEvent: (event) => events.push(event),
      chat: async (config) => {
        configs.push(config);
        calls += 1;
        return calls === 1
          ? { role: "assistant", content: "", toolCalls: [{ id: "failure_1", name: "failing_tool", arguments: {} }] }
          : { role: "assistant", content: "recovered" };
      },
    });

    assert.deepEqual(configs.map((config) => config.thinkingLevel), ["low", "medium"]);
    const escalation = events.find((event) => event.type === "thinking_policy" && event.phase === "escalation");
    assert.ok(escalation && escalation.type === "thinking_policy");
    if (escalation?.type === "thinking_policy") {
      assert.equal(escalation.previousLevel, "low");
      assert.equal(escalation.level, "medium");
      assert.deepEqual(escalation.reasons, ["tool_failure"]);
    }
  });

  it("keeps an explicit thinking command fixed when adaptive is the default", async () => {
    let capturedConfig: typeof dummyLlm | undefined;
    const events: import("../src/loop.ts").LoopEvent[] = [];
    const reasoningLlm = makeLlmConfig({
      apiKey: "test",
      baseUrl: "http://localhost/v1",
      model: "faux",
      reasoning: true,
      thinkingLevel: "medium",
    });

    await runAgentTurn(createAgentHistory(), "/think:high Explain this module", {
      llm: reasoningLlm,
      tools: [],
      thinkingMode: "adaptive",
      onEvent: (event) => events.push(event),
      chat: async (config) => {
        capturedConfig = config;
        return { role: "assistant", content: "done" };
      },
    });

    assert.equal(capturedConfig?.thinkingLevel, "high");
    assert.equal(events.some((event) => event.type === "thinking_policy"), false);
  });

  it("retries a reasoning-only assistant response before completing", async () => {
    let calls = 0;
    const messages = await runAgentTurn(createAgentHistory(), "continue", {
      llm: dummyLlm,
      tools: [],
      chat: async () => {
        calls += 1;
        return calls === 1
          ? { role: "assistant", content: "" }
          : { role: "assistant", content: "continued" };
      },
    });

    assert.equal(calls, 2);
    assert.equal(messages.at(-1)?.role, "assistant");
    assert.equal(messages.at(-1)?.content, "continued");
  });

  it("retries reasoning-only streams only when thinking-off changes the request", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    const events: import("../src/loop.ts").LoopEvent[] = [];
    globalThis.fetch = (async () => {
      calls += 1;
      return calls === 1
        ? loopSseResponse([
            JSON.stringify({ choices: [{ delta: { reasoning_content: "first attempt" } }] }),
            JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }),
          ])
        : loopSseResponse([
            JSON.stringify({ choices: [{ delta: { content: "continued" } }] }),
            JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }),
          ]);
    }) as typeof fetch;

    try {
      const config = makeLlmConfig({
        apiKey: "test-key",
        baseUrl: "http://localhost/v1",
        model: "custom-reasoning",
        reasoning: true,
      });
      const messages = await runAgentTurn(createAgentHistory(), "continue", {
        llm: config,
        tools: [],
        onEvent: (event) => events.push(event),
      });
      assert.equal(calls, 2);
      assert.equal(messages.at(-1)?.content, "continued");
      assert.ok(events.some((event) => event.type === "attempt_reset"));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("fails explicitly for direct xAI Grok when reasoning has no final answer", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    const events: import("../src/loop.ts").LoopEvent[] = [];
    globalThis.fetch = (async () => {
      calls += 1;
      return loopSseResponse([
        JSON.stringify({ choices: [{ delta: { reasoning_content: "xAI reasoning" } }] }),
        JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }),
      ]);
    }) as typeof fetch;

    try {
      const config = makeLlmConfig({
        apiKey: "test-key",
        baseUrl: "https://api.x.ai/v1",
        model: "xai/grok-4.3",
      });
      await assert.rejects(
        () => runAgentTurn(createAgentHistory(), "continue", {
          llm: config,
          tools: [],
          onEvent: (event) => events.push(event),
        }),
        /xai\/grok-4\.3 returned reasoning without a final answer.*thinking-off control/i,
      );
      assert.equal(calls, 1);
      assert.equal(events.some((event) => event.type === "attempt_reset"), false);
      assert.equal(events.some((event) => event.type === "assistant"), false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects /think:off for direct xAI Grok before sending a request", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error("fetch should not be called");
    }) as typeof fetch;

    try {
      const config = makeLlmConfig({
        apiKey: "test-key",
        baseUrl: "https://api.x.ai/v1",
        model: "xai/grok-4.3",
      });
      await assert.rejects(
        () => runAgentTurn(createAgentHistory(), "/think:off answer directly", {
          llm: config,
          tools: [],
        }),
        /Thinking cannot be disabled for xai\/grok-4\.3/i,
      );
      assert.equal(calls, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("compacts before a model call and emits a context event", async () => {
    const events: import("../src/loop.ts").LoopEvent[] = [];
    const history = [
      ...createAgentHistory("system"),
      ...Array.from({ length: 8 }, (_, index) => ({ role: "user" as const, content: `message ${index} ${"x".repeat(80)}` })),
    ];
    const messages = await runAgentTurn(history, "latest", {
      llm: makeLlmConfig({ apiKey: "test", baseUrl: "http://localhost/v1", model: "faux", contextWindow: 100, maxTokens: 20 }),
      tools: [],
      context: { keepRecentMessages: 2 },
      onEvent: (event) => events.push(event),
      chat: async () => ({ role: "assistant", content: "ok" }),
    });
    assert.equal(messages.at(-1)?.role, "assistant");
    assert.ok(events.some((event) => event.type === "context_compacted"));
  });

  it("does not compact a short Grok conversation with the balanced output budget", async () => {
    const events: import("../src/loop.ts").LoopEvent[] = [];
    const grok = makeLlmConfig({
      apiKey: "test",
      baseUrl: "https://gateway.example/v1",
      model: "xai/grok-4.5",
    });
    await runAgentTurn(createAgentHistory("system"), "hello", {
      llm: grok,
      tools: [],
      onEvent: (event) => events.push(event),
      chat: async () => ({ role: "assistant", content: "ok" }),
    });

    assert.equal(grok.maxTokens, 32_768);
    assert.equal(events.some((event) => event.type === "context_compacted"), false);
  });

  it("respects an explicit context reserve independently from the request output limit", async () => {
    const events: import("../src/loop.ts").LoopEvent[] = [];
    const history = [
      ...createAgentHistory("system"),
      ...Array.from({ length: 8 }, (_, index) => ({ role: "user" as const, content: `message ${index} ${"x".repeat(80)}` })),
    ];
    await runAgentTurn(history, "latest", {
      llm: makeLlmConfig({ apiKey: "test", baseUrl: "http://localhost/v1", model: "faux", contextWindow: 500, maxTokens: 200 }),
      tools: [],
      context: { reserveTokens: 10, keepRecentMessages: 2 },
      onEvent: (event) => events.push(event),
      chat: async () => ({ role: "assistant", content: "ok" }),
    });

    assert.equal(events.some((event) => event.type === "context_compacted"), false);
  });

  it("retries one provider context overflow after compaction", async () => {
    let calls = 0;
    const events: import("../src/loop.ts").LoopEvent[] = [];
    const history = [
      ...createAgentHistory("system"),
      ...Array.from({ length: 5 }, (_, index) => ({ role: "user" as const, content: `message ${index}` })),
    ];
    const messages = await runAgentTurn(history, "latest", {
      llm: makeLlmConfig({ apiKey: "test", baseUrl: "http://localhost/v1", model: "faux" }),
      tools: [],
      onEvent: (event) => events.push(event),
      chat: async () => {
        calls += 1;
        if (calls === 1) throw new Error("context length exceeded");
        return { role: "assistant", content: "recovered" };
      },
    });
    assert.equal(calls, 2);
    assert.equal(messages.at(-1)?.role, "assistant");
    assert.ok(events.some((event) => event.type === "context_compacted" && event.reason === "provider context overflow"));
  });

  it("prepareNextTurn: switches model between turns and emits model_switched event", async () => {
    const modelsUsed: string[] = [];
    const events: import("../src/loop.ts").LoopEvent[] = [];

    // Turn 1: returns a tool call. Turn 2: returns plain text (after model switch).
    let callCount = 0;
    const chat = async (
      config: typeof dummyLlm,
      _messages: import("../src/types.ts").AgentMessage[],
      _tools: unknown,
    ): Promise<import("../src/types.ts").AssistantMessage> => {
      modelsUsed.push(config.model);
      callCount += 1;
      if (callCount === 1) {
        return {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call_1", name: "read", arguments: { path: "package.json" } }],
        };
      }
      return { role: "assistant", content: "done" };
    };

    const altLlm = makeLlmConfig({
      apiKey: "alt-key",
      baseUrl: "http://localhost/v1",
      model: "gpt-4o",
    });

    const messages = await runAgentTurn(createAgentHistory(), "go", {
      llm: dummyLlm,
      tools: createDefaultTools(process.cwd()),
      chat,
      onEvent: (event) => events.push(event),
      prepareNextTurn: ({ toolResults, currentLlm }) => {
        // After a turn with tool calls, switch to altLlm
        if (toolResults.length > 0 && currentLlm.model !== altLlm.model) {
          return { llm: altLlm };
        }
      },
    });

    assert.equal(modelsUsed[0], "faux", "first turn uses original model");
    assert.equal(modelsUsed[1], "gpt-4o", "second turn uses switched model");
    const switchEvent = events.find((e) => e.type === "model_switched");
    assert.ok(switchEvent && switchEvent.type === "model_switched");
    if (switchEvent?.type === "model_switched") {
      assert.equal(switchEvent.previousModel, "faux");
      assert.equal(switchEvent.nextModel, "gpt-4o");
      assert.equal(switchEvent.turn, 1);
    }
    assert.equal(messages.at(-1)?.role, "assistant");
  });

  it("prepareNextTurn: no update returned leaves model unchanged", async () => {
    const modelsUsed: string[] = [];
    let callCount = 0;
    const chat = async (
      config: typeof dummyLlm,
    ): Promise<import("../src/types.ts").AssistantMessage> => {
      modelsUsed.push(config.model);
      callCount += 1;
      if (callCount === 1) {
        return {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call_2", name: "read", arguments: { path: "package.json" } }],
        };
      }
      return { role: "assistant", content: "unchanged" };
    };

    await runAgentTurn(createAgentHistory(), "go", {
      llm: dummyLlm,
      tools: createDefaultTools(process.cwd()),
      chat,
      prepareNextTurn: () => undefined,
    });

    assert.ok(modelsUsed.every((m) => m === "faux"), "model stays unchanged");
  });

  it("prepareNextTurn: receives correct TurnContext fields", async () => {
    let capturedCtx: import("../src/loop.ts").TurnContext | undefined;
    let callCount = 0;
    const chat = async (): Promise<import("../src/types.ts").AssistantMessage> => {
      callCount += 1;
      if (callCount === 1) {
        return {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call_3", name: "read", arguments: { path: "package.json" } }],
        };
      }
      return { role: "assistant", content: "ctx-verified" };
    };

    await runAgentTurn(createAgentHistory(), "verify ctx", {
      llm: dummyLlm,
      tools: createDefaultTools(process.cwd()),
      chat,
      prepareNextTurn: (ctx) => {
        // Capture only the first call (turn with tool results)
        if (!capturedCtx) capturedCtx = ctx;
        return undefined;
      },
    });

    assert.ok(capturedCtx, "prepareNextTurn was called");
    assert.equal(capturedCtx?.turn, 1);
    assert.equal(capturedCtx?.currentLlm.model, "faux");
    assert.ok(Array.isArray(capturedCtx?.toolResults) && capturedCtx.toolResults.length === 1);
    assert.ok(capturedCtx?.messages.length > 0);
    assert.equal(capturedCtx?.assistantMessage.role, "assistant");
  });

  it("resolves a dynamic tool provider before every inner turn", async () => {
    const refreshedTool: Tool = {
      name: "refreshed",
      description: "available after refresh",
      parameters: { type: "object" },
      execute: async () => ({ content: "refreshed" }),
    };
    let catalog: Tool[];
    const refreshTool: Tool = {
      name: "refresh",
      description: "refresh tools",
      parameters: { type: "object" },
      execute: async () => {
        catalog = [refreshedTool];
        return { content: "updated" };
      },
    };
    catalog = [refreshTool];
    const seen: string[][] = [];
    const chat = async (
      _config: typeof dummyLlm,
      _messages: import("../src/types.ts").AgentMessage[],
      tools: Tool[] = [],
    ): Promise<import("../src/types.ts").AssistantMessage> => {
      seen.push(tools.map((tool) => tool.name));
      if (seen.length === 1) {
        return {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "refresh_1", name: "refresh", arguments: {} }],
        };
      }
      return { role: "assistant", content: "saw refreshed tools" };
    };

    await runAgentTurn(createAgentHistory(), "refresh", {
      llm: dummyLlm,
      tools: () => [...catalog],
      chat,
    });

    assert.deepEqual(seen, [["refresh"], ["refreshed"]]);
  });

  it("executes multiple tool calls in parallel when parallelToolExecution is true", async () => {
    const executionOrder: string[] = [];
    const slowTool: Tool = {
      name: "slow",
      description: "a slow tool",
      parameters: { type: "object", properties: { id: { type: "string" } } },
      execute: async (args) => {
        executionOrder.push(`start:${args.id}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
        executionOrder.push(`end:${args.id}`);
        return { content: `done:${args.id}` };
      },
    };

    let callCount = 0;
    const chat = async (): Promise<import("../src/types.ts").AssistantMessage> => {
      callCount += 1;
      if (callCount === 1) {
        return {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "c1", name: "slow", arguments: { id: "A" } },
            { id: "c2", name: "slow", arguments: { id: "B" } },
          ],
        };
      }
      return { role: "assistant", content: "parallel done" };
    };

    const messages = await runAgentTurn(createAgentHistory(), "go parallel", {
      llm: dummyLlm,
      tools: [slowTool],
      chat,
      parallelToolExecution: true,
    });

    // Both tools should have started before either finished (parallel)
    const startA = executionOrder.indexOf("start:A");
    const startB = executionOrder.indexOf("start:B");
    const endA = executionOrder.indexOf("end:A");
    const endB = executionOrder.indexOf("end:B");
    assert.ok(startA < endA, "A starts before ending");
    assert.ok(startB < endB, "B starts before ending");
    // In parallel, both starts happen before both ends
    assert.ok(startA < endB && startB < endA, "tools run concurrently");

    // Results are in original call order
    const toolMsgs = messages.filter((m) => m.role === "tool");
    assert.equal(toolMsgs.length, 2);
    if (toolMsgs[0]?.role === "tool" && toolMsgs[1]?.role === "tool") {
      assert.equal(toolMsgs[0].toolCallId, "c1");
      assert.equal(toolMsgs[1].toolCallId, "c2");
    }

    assert.equal(messages.at(-1)?.content, "parallel done");
  });

  it("preserves history without repeating the system message", async () => {
    const chat = async (
      _config: typeof dummyLlm,
      messages: import("../src/types.ts").AgentMessage[],
    ): Promise<import("../src/types.ts").AssistantMessage> => {
      const users = messages.filter((message) => message.role === "user").length;
      return { role: "assistant", content: `turn ${users}` };
    };
    const first = await runAgentTurn(createAgentHistory("system once"), "first", {
      llm: dummyLlm,
      tools: [],
      chat,
    });
    const second = await runAgentTurn(first, "second", {
      llm: dummyLlm,
      tools: [],
      chat,
    });

    assert.equal(second.filter((message) => message.role === "system").length, 1);
    assert.equal(second.filter((message) => message.role === "user").length, 2);
    assert.equal(second.filter((message) => message.role === "assistant").length, 2);
    assert.equal(second.at(-1)?.role, "assistant");
    if (second.at(-1)?.role === "assistant") {
      assert.equal(second.at(-1)?.content, "turn 2");
    }
  });

  it("injects plan mode notice into system message during runAgentTurn", async () => {
    const chat = async () => ({ role: "assistant" as const, content: "ok" });
    const history = createAgentHistory("custom system", "plan");
    const messages = await runAgentTurn(history, "write a file", {
      llm: dummyLlm,
      tools: [],
      chat,
      permissionMode: "plan",
    });
    const systemMsg = messages.find((m) => m.role === "system");
    assert.ok(systemMsg);
    assert.ok(typeof systemMsg.content === "string");
    assert.ok((systemMsg.content as string).includes("mode=plan"));
    assert.ok((systemMsg.content as string).includes("Read-only tools only"));
    assert.ok((systemMsg.content as string).includes("custom system"));
  });

  it("does not inject plan mode notice in bypass mode", async () => {
    const chat = async () => ({ role: "assistant" as const, content: "ok" });
    const history = createAgentHistory("custom system", "bypass");
    const messages = await runAgentTurn(history, "write a file", {
      llm: dummyLlm,
      tools: [],
      chat,
      permissionMode: "bypass",
    });
    const systemMsg = messages.find((m) => m.role === "system");
    assert.ok(systemMsg);
    assert.ok(typeof systemMsg.content === "string");
    assert.ok(!(systemMsg.content as string).includes("mode=plan"));
    assert.ok((systemMsg.content as string).includes("mode=bypass"));
  });

  it("does not duplicate plan mode notice on subsequent turns", async () => {
    const chat = async (
      _config: typeof dummyLlm,
      messages: import("../src/types.ts").AgentMessage[],
    ): Promise<import("../src/types.ts").AssistantMessage> => {
      const users = messages.filter((message) => message.role === "user").length;
      return { role: "assistant", content: `turn ${users}` };
    };
    // Start with a custom system prompt (no permission mode awareness section)
    const first = await runAgentTurn(createAgentHistory("custom system"), "first", {
      llm: dummyLlm,
      tools: [],
      chat,
      permissionMode: "plan",
    });
    const second = await runAgentTurn(first, "second", {
      llm: dummyLlm,
      tools: [],
      chat,
      permissionMode: "plan",
    });

    const systemMsgs = second.filter((m) => m.role === "system");
    assert.equal(systemMsgs.length, 1);
    // Should have the original custom system content plus the injected notice
    const content = systemMsgs[0]!.content as string;
    assert.ok(content.includes("custom system"));
    assert.ok(content.includes("mode=plan"));
    // The mode notice should only appear once.
    const noticeCount = content.match(/mode=plan/g)?.length ?? 0;
    assert.equal(noticeCount, 1);
  });

  it("preserves conversation history when permission mode changes before a follow-up turn", async () => {
    const observed: AgentMessage[][] = [];
    const chat = async (
      _config: typeof dummyLlm,
      messages: AgentMessage[],
    ): Promise<import("../src/types.ts").AssistantMessage> => {
      observed.push(messages.map((message) => ({ ...message })));
      return { role: "assistant", content: "ack" };
    };

    const first = await runAgentTurn(createAgentHistory(undefined, "plan"), "first request", {
      llm: dummyLlm,
      tools: [],
      chat,
      permissionMode: "plan",
    });
    await runAgentTurn(first, "follow-up request", {
      llm: dummyLlm,
      tools: [],
      chat,
      permissionMode: "bypass",
    });

    const secondTurn = observed[1]!;
    assert.deepEqual(
      secondTurn
        .filter((message) => message.role === "user")
        .map((message) => contentAsString(message.content)),
      ["first request", "follow-up request"],
    );
    const system = secondTurn.find((message) => message.role === "system");
    assert.ok(system && typeof system.content === "string");
    assert.match(system.content, /mode=bypass/);
    assert.doesNotMatch(system.content, /mode=plan/);
  });

  it("buildSystemPrompt includes Permission Mode Awareness section", () => {
    const prompt = buildSystemPrompt("plan");
    assert.ok(prompt.includes("Permission Mode Awareness"));
    assert.ok(prompt.includes("plan mode"));
    assert.ok(prompt.includes("bypass mode"));
    assert.ok(!prompt.includes("manual mode"));
    assert.ok(!prompt.includes("auto mode"));
    assert.ok(prompt.includes("CANNOT write"));
    // The mode-request tool is client-gated: a headless prompt must not name a
    // tool it cannot call (see test/prompt-mode-request.test.ts).
    assert.ok(!prompt.includes("request_permission_mode"));
    assert.ok(prompt.includes("tell the user which mode to switch to"));
    for (const mode of ["plan", "bypass"] as const) {
      assert.ok(buildSystemPrompt(mode).includes(`mode=${mode}`));
    }
  });

  it("applyPermissionModePrompt rewrites only the mode suffix and keeps history", () => {
    const history = createAgentHistory(undefined, "plan");
    history.push(
      { role: "user", content: "first request" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "second request" },
      { role: "assistant", content: "second answer" },
    );
    const before = [...history];

    applyPermissionModePrompt(history, "bypass");

    const system = history.find((message) => message.role === "system");
    assert.ok(system && typeof system.content === "string");
    assert.match(system.content, /mode=bypass/);
    assert.doesNotMatch(system.content, /mode=plan/);
    // Conversation messages are untouched and in the same order.
    assert.deepEqual(history.slice(1), before.slice(1));
    // Switching back restores the plan suffix without duplication.
    applyPermissionModePrompt(history, "plan");
    const noticeCount = ((system.content as string).match(/mode=plan/g) ?? []).length;
    assert.equal(noticeCount, 1);
  });

  it("uses one permission snapshot for the prompt and tools across a mode switch", async () => {
    const manager = new PermissionManager("plan");
    let releaseModel: (() => void) | undefined;
    let toolExecutions = 0;
    let firstSystemPrompt = "";
    const writeTool: Tool = {
      name: "write",
      description: "write",
      parameters: { type: "object" },
      execute: async () => {
        toolExecutions += 1;
        return { content: "should not run" };
      },
    };
    const firstTurn = manager.beginTurn("loop-switch", () => {});
    const firstRun = runAgentTurn(createAgentHistory(undefined, "plan"), "make a change", {
      llm: dummyLlm,
      tools: [writeTool],
      permissionTurn: firstTurn,
      chat: async (_config, messages) => {
        const system = messages.find((message) => message.role === "system");
        firstSystemPrompt = system && typeof system.content === "string" ? system.content : "";
        await new Promise<void>((resolve) => { releaseModel = resolve; });
        return {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "stale-write", name: "write", arguments: {} }],
        };
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(firstSystemPrompt, /mode=plan/);
    manager.setMode("bypass");
    releaseModel?.();
    const aborted = await firstRun;
    assert.equal(toolExecutions, 0);
    assert.equal(aborted.some((message) => message.role === "tool"), false);
    firstTurn.close();

    let nextSystemPrompt = "";
    const nextTurn = manager.beginTurn("loop-switch", () => {});
    await runAgentTurn(aborted, "continue", {
      llm: dummyLlm,
      tools: [writeTool],
      permissionTurn: nextTurn,
      chat: async (_config, messages) => {
        const system = messages.find((message) => message.role === "system");
        nextSystemPrompt = system && typeof system.content === "string" ? system.content : "";
        return { role: "assistant", content: "done" };
      },
    });
    assert.match(nextSystemPrompt, /mode=bypass/);
    assert.doesNotMatch(nextSystemPrompt, /mode=plan/);
    nextTurn.close();
  });
});

describe("turn completion semantics", () => {
  it("does not emit done or completed when an afterTurn hook stops first", async () => {
    const events: LoopEvent[] = [];
    const checkpoints: CheckpointContext[] = [];
    let pendingPolls = 0;
    let hookAssistant = "";
    const skill: Skill = {
      name: "stop-after-turn",
      description: "stop when the final answer meets a policy",
      hooks: {
        afterTurn: (ctx) => {
          hookAssistant = ctx.assistantMessage.content;
          return { stop: true, reason: "policy requested stop" };
        },
      },
    };

    await assert.rejects(
      () => runAgentTurn(createAgentHistory(), "finish", {
        llm: dummyLlm,
        tools: [],
        skills: [skill],
        getPendingUserMessages: async () => {
          pendingPolls += 1;
          return pendingPolls === 2 ? ["late follow-up"] : [];
        },
        chat: async () => ({ role: "assistant", content: "final answer" }),
        onEvent: (event) => events.push(event),
        onCheckpoint: async (checkpoint) => { checkpoints.push(checkpoint); },
      }),
      (error: unknown) => {
        assert.ok(error instanceof RunStoppedError);
        assert.equal(error.stopReason, "hook_stopped");
        assert.equal(error.message, "policy requested stop");
        return true;
      },
    );

    assert.equal(hookAssistant, "final answer");
    assert.equal(pendingPolls, 1, "pending input is not polled after a hook stop");
    assert.equal(events.some((event) => event.type === "done"), false);
    assert.equal(events.filter((event) => event.type === "run_stopped").length, 1);
    assert.ok(events.some((event) => event.type === "run_stopped" && event.stopReason === "hook_stopped"));
    assert.equal(checkpoints.some((checkpoint) => checkpoint.reason === "completed"), false);
    assert.equal(checkpoints.at(-1)?.reason, "paused");
    assert.equal(checkpoints.at(-1)?.stopReason, "hook_stopped");
    assert.equal(checkpoints.at(-1)?.details, "policy requested stop");
    assert.equal(checkpoints.at(-1)?.messages.at(-1)?.role, "assistant");
  });

  it("waits for pending input before completing and orders persistence before done", async () => {
    const events: LoopEvent[] = [];
    const checkpoints: CheckpointContext[] = [];
    const timeline: string[] = [];
    const afterTurnPolls: number[] = [];
    const afterTurnMessages: AgentMessage[][] = [];
    let polls = 0;
    let modelCalls = 0;
    const skill: Skill = {
      name: "observe-after-turn",
      description: "observe hook ordering",
      hooks: {
        afterTurn: (ctx) => {
          afterTurnPolls.push(polls);
          afterTurnMessages.push(ctx.messages);
        },
      },
    };

    const messages = await runAgentTurn(createAgentHistory(), "initial request", {
      llm: dummyLlm,
      tools: [],
      skills: [skill],
      getPendingUserMessages: async () => {
        polls += 1;
        return polls === 2 ? ["follow-up request"] : [];
      },
      chat: async (_config, context) => {
        modelCalls += 1;
        if (modelCalls === 1) return { role: "assistant", content: "first answer" };
        assert.ok(context.some((message) => message.role === "user" && message.content === "follow-up request"));
        return { role: "assistant", content: "second answer" };
      },
      onEvent: (event) => {
        events.push(event);
        timeline.push(`event:${event.type}`);
      },
      onCheckpoint: async (checkpoint) => {
        checkpoints.push(checkpoint);
        timeline.push(`checkpoint:${checkpoint.reason}`);
      },
    });

    assert.equal(modelCalls, 2);
    assert.deepEqual(afterTurnPolls, [1, 3], "afterTurn runs before pending input is polled");
    assert.equal(
      afterTurnMessages[0]?.some((message) => message.role === "user" && message.content === "follow-up request"),
      false,
    );
    assert.equal(
      afterTurnMessages[1]?.some((message) => message.role === "user" && message.content === "follow-up request"),
      true,
    );
    assert.deepEqual(checkpoints.map((checkpoint) => checkpoint.reason), ["user_input", "completed"]);
    assert.equal(checkpoints[0]?.turn, 2);
    assert.equal(checkpoints[1]?.messages.filter((message) => message.role === "assistant").length, 2);
    assert.equal(events.filter((event) => event.type === "done").length, 1);
    assert.equal(timeline.indexOf("checkpoint:completed") < timeline.indexOf("event:done"), true);
    assert.equal(messages.at(-1)?.role, "assistant");
    assert.equal(messages.at(-1)?.content, "second answer");
  });

  it("does not emit completed when an afterTurn hook throws", async () => {
    const events: LoopEvent[] = [];
    const checkpoints: CheckpointContext[] = [];
    const runtimeRef: import("../src/loop.ts").AgentRuntimeRef = {};
    const skill: Skill = {
      name: "broken-after-turn",
      description: "fail after a turn",
      hooks: {
        afterTurn: async () => { throw new Error("hook failed"); },
      },
    };

    await assert.rejects(
      () => runAgentTurn(createAgentHistory(), "finish", {
        llm: dummyLlm,
        tools: [],
        runtimeRef,
        skills: [skill],
        chat: async () => ({ role: "assistant", content: "answer before hook" }),
        onEvent: (event) => events.push(event),
        onCheckpoint: async (checkpoint) => { checkpoints.push(checkpoint); },
      }),
      /hook failed/,
    );

    assert.equal(events.some((event) => event.type === "done"), false);
    assert.equal(checkpoints.some((checkpoint) => checkpoint.reason === "completed"), false);
    assert.equal(checkpoints.at(-1)?.reason, "failed");
    assert.equal(checkpoints.at(-1)?.messages.at(-1)?.role, "assistant");
    assert.equal(checkpoints.at(-1)?.messages.at(-1)?.content, "answer before hook");
  });

  it("turns an over-budget assistant response into a typed budget stop", async () => {
    const events: LoopEvent[] = [];
    const checkpoints: CheckpointContext[] = [];
    const usage = {
      promptTokens: 1,
      inputTokens: 1,
      completionTokens: 2,
      totalTokens: 3,
    };

    await assert.rejects(
      () => runAgentTurn(createAgentHistory(), "spend tokens", {
        llm: dummyLlm,
        tools: [],
        globalTokenBudget: 2,
        chat: async () => ({
          role: "assistant",
          content: "expensive final answer",
          usage,
        } as import("../src/types.ts").AssistantMessage & { usage: typeof usage }),
        onEvent: (event) => events.push(event),
        onCheckpoint: async (checkpoint) => { checkpoints.push(checkpoint); },
      }),
      (error: unknown) => {
        assert.ok(error instanceof RunStoppedError);
        assert.equal(error.stopReason, "budget_exhausted");
        assert.match(error.message, /Global agent token budget exceeded \(2\)/);
        assert.equal(error.messages.at(-1)?.role, "assistant");
        assert.equal(error.messages.at(-1)?.content, "expensive final answer");
        return true;
      },
    );

    assert.equal(events.filter((event) => event.type === "assistant").length, 1);
    assert.equal(events.filter((event) => event.type === "run_stopped").length, 1);
    assert.equal(events.some((event) => event.type === "done"), false);
    assert.equal(checkpoints.filter((checkpoint) => checkpoint.reason === "paused").length, 1);
    assert.equal(checkpoints.at(-1)?.stopReason, "budget_exhausted");
  });

  it("lets cancellation win instead of invoking afterTurn hooks", async () => {
    const controller = new AbortController();
    const events: LoopEvent[] = [];
    let afterTurnCalls = 0;
    const skill: Skill = {
      name: "stop-on-abort",
      description: "must not override cancellation",
      hooks: {
        afterTurn: () => {
          afterTurnCalls += 1;
          return { stop: true, reason: "hook should not run" };
        },
      },
    };
    const abortTool: Tool = {
      name: "abort_tool",
      description: "abort the run",
      parameters: { type: "object" },
      execute: async () => {
        controller.abort();
        const error = new Error("cancelled");
        error.name = "AbortError";
        throw error;
      },
    };

    const messages = await runAgentTurn(createAgentHistory(), "run", {
      llm: dummyLlm,
      tools: [abortTool],
      skills: [skill],
      signal: controller.signal,
      chat: async () => ({
        role: "assistant",
        content: "",
        toolCalls: [{ id: "abort-1", name: "abort_tool", arguments: {} }],
      }),
      onEvent: (event) => events.push(event),
    });

    assert.equal(afterTurnCalls, 0);
    assert.equal(events.some((event) => event.type === "aborted"), true);
    assert.equal(events.some((event) => event.type === "done" || event.type === "run_stopped"), false);
    assert.equal(messages.at(-1)?.role, "tool");
  });

  it("lets cancellation win when an async afterTurn hook aborts before returning stop", async () => {
    const controller = new AbortController();
    const events: LoopEvent[] = [];
    const checkpoints: CheckpointContext[] = [];
    const skill: Skill = {
      name: "abort-during-after-turn",
      description: "abort during the hook",
      hooks: {
        afterTurn: async () => {
          controller.abort();
          return { stop: true, reason: "hook stop must lose to cancellation" };
        },
      },
    };

    const messages = await runAgentTurn(createAgentHistory(), "answer then cancel", {
      llm: dummyLlm,
      tools: [],
      skills: [skill],
      signal: controller.signal,
      chat: async () => ({ role: "assistant", content: "final answer" }),
      onEvent: (event) => events.push(event),
      onCheckpoint: async (checkpoint) => { checkpoints.push(checkpoint); },
    });

    assert.equal(events.some((event) => event.type === "aborted"), true);
    assert.equal(events.some((event) => event.type === "run_stopped" || event.type === "done"), false);
    assert.equal(checkpoints.some((checkpoint) => checkpoint.reason === "completed" || checkpoint.stopReason === "hook_stopped"), false);
    assert.equal(messages.at(-1)?.role, "assistant");
    assert.equal(messages.at(-1)?.content, "final answer");
  });

  it("lets cancellation win when pending-input polling aborts during finalization", async () => {
    const controller = new AbortController();
    const events: LoopEvent[] = [];
    const checkpoints: CheckpointContext[] = [];
    let polls = 0;

    const messages = await runAgentTurn(createAgentHistory(), "answer then poll input", {
      llm: dummyLlm,
      tools: [],
      signal: controller.signal,
      getPendingUserMessages: async () => {
        polls += 1;
        if (polls === 2) controller.abort();
        return [];
      },
      chat: async () => ({ role: "assistant", content: "final answer" }),
      onEvent: (event) => events.push(event),
      onCheckpoint: async (checkpoint) => { checkpoints.push(checkpoint); },
    });

    assert.equal(polls, 2);
    assert.equal(events.some((event) => event.type === "aborted"), true);
    assert.equal(events.some((event) => event.type === "run_stopped" || event.type === "done"), false);
    assert.equal(checkpoints.some((checkpoint) => checkpoint.reason === "completed"), false);
    assert.equal(messages.at(-1)?.role, "assistant");
    assert.equal(messages.at(-1)?.content, "final answer");
  });
});

describe("createReadTool", () => {
  it("reads package.json content", async () => {
    const tool = createReadTool(process.cwd());
    const result = await tool.execute({ path: "package.json" });
    assert.notEqual(result.isError, true);
    assert.match(
      contentAsString(result.content),
      /"name"\s*:\s*"@krischen99999\/mini-agent-loop"/,
    );
  });

  it("missing file returns isError without throwing", async () => {
    const tool = createReadTool(process.cwd());
    const result = await tool.execute({ path: "does-not-exist-xyz.txt" });
    assert.equal(result.isError, true);
    assert.match(contentAsString(result.content), /File not found/);
  });

  it("path escape outside cwd returns isError", async () => {
    const tool = createReadTool(process.cwd());
    const result = await tool.execute({ path: "../outside.txt" });
    assert.equal(result.isError, true);
    assert.match(contentAsString(result.content), /escapes workspace cwd/);
  });

  it("symlink escape outside cwd returns isError", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "mini-agent-read-"));
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside.txt");

    try {
      await mkdir(workspace);
      await writeFile(outside, "outside secret", "utf8");
      await symlink(outside, path.join(workspace, "linked.txt"));

      const result = await createReadTool(workspace).execute({
        path: "linked.txt",
      });
      assert.equal(result.isError, true);
      assert.match(contentAsString(result.content), /resolves outside workspace cwd/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("LlmTimeoutError in loop", () => {
  it("retries once when the request times out before any answer text", async () => {
    const events: import("../src/loop.ts").LoopEvent[] = [];
    const originalFetch = globalThis.fetch;
    let calls = 0;

    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          new ReadableStream({ start() { /* no response data */ } }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return loopSseResponse([
        JSON.stringify({ choices: [{ delta: { content: "recovered" } }] }),
      ]);
    }) as typeof fetch;

    try {
      const llm = makeLlmConfig({
        apiKey: "test-key",
        baseUrl: "http://localhost/v1",
        model: "gpt-4o-mini",
        timeoutMs: 20,
      });
      const messages = await runAgentTurn(createAgentHistory(), "hello", {
        llm,
        tools: [],
        onEvent: (event) => events.push(event),
      });

      assert.equal(calls, 2);
      assert.equal(messages.at(-1)?.content, "recovered");
      assert.ok(events.some((event) => event.type === "retry_attempt" && event.errorType === "timeout"));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("preserves partial content when a stream hits LlmTimeoutError", async () => {
    const events: import("../src/loop.ts").LoopEvent[] = [];
    const originalFetch = globalThis.fetch;
    let calls = 0;

    // Return a response that yields one delta then hangs forever,
    // causing the internal request timeout to fire and throw LlmTimeoutError.
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(
      new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(
            new TextEncoder().encode(
              'data: {"choices":[{"delta":{"content":"par"}}]}\n\n',
            ),
          );
          // Never enqueue more data — the request will timeout.
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } },
      );
    }) as typeof fetch;

    try {
      const llm = makeLlmConfig({
        apiKey: "test-key",
        baseUrl: "http://localhost/v1",
        model: "gpt-4o-mini",
        timeoutMs: 20,
      });

      await assert.rejects(
        () =>
          runAgentTurn(createAgentHistory(), "hello", {
            llm,
            tools: [],
            onEvent: (event) => events.push(event),
          }),
        (err: unknown) => {
          assert.ok(
            err instanceof LlmTimeoutError,
            `expected LlmTimeoutError but got ${(err as Error)?.constructor?.name ?? String(err)}`,
          );
          assert.equal(
            (err as LlmTimeoutError).messages?.filter((message) => message.role === "assistant").length,
            1,
            "partial assistant message must be added to history once",
          );
          return true;
        },
      );
      // The partial assistant message should have been saved via onEvent.
      assert.equal(calls, 1, "partial answer timeouts must not be automatically replayed");
      assert.ok(events.some((e) => e.type === "assistant_delta" && e.kind === "answer"), "should have emitted answer delta");
      assert.ok(events.some((e) => e.type === "assistant"), "should have emitted partial assistant message");
      const assistantMessages = (events.find((event) => event.type === "assistant") as
        | { type: "assistant"; message: { role: "assistant"; content: string } }
        | undefined)?.message;
      assert.ok(assistantMessages, "partial assistant event is missing");
      assert.equal(assistantMessages.content, "par");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
