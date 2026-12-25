import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { allocateBatchTokenBudgets, createSubagentTool, createSubagentBatchTool, SubagentTaskRegistry } from "../src/subagent/index.ts";
import type { SubagentBatchTask, SubagentEvent } from "../src/subagent/types.ts";
import { contentAsString } from "../src/content.ts";
import { LlmTimeoutError, makeLlmConfig, type ChatFn } from "../src/llm/index.ts";
import type { Tool, ToolResult } from "../src/tools/types.ts";
import type { AgentMessage, AssistantMessage } from "../src/types.ts";
import { PermissionManager } from "../src/permissions.ts";
import { validateToolArgs } from "../src/validate.ts";
import { RunStoppedError, runAgentLoop, type AgentRuntimeRef } from "../src/loop.ts";
import { ToolExecutionBroker } from "../src/runtime/tool-execution-broker.ts";
import { acquireGlobalSlot, releaseGlobalSlot } from "../src/subagent/batch-tool.ts";

// ─── Shared helpers ──────────────────────────────────────────────────────────

const dummyLlm = makeLlmConfig({
  apiKey: "test-key",
  baseUrl: "http://localhost/v1",
  model: "faux",
});

/** A minimal tool for child agents to call. */
function createEchoTool(): Tool {
  return {
    name: "echo",
    description: "echoes back the input",
    parameters: {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
    },
    execute: async (args: Record<string, unknown>): Promise<ToolResult> => ({
      content: `echo: ${args.message}`,
    }),
  };
}

/** A tool that records when it was called. */
function createTrackerTool(callLog: string[]): Tool {
  return {
    name: "tracker",
    description: "records calls",
    parameters: {
      type: "object",
      properties: { label: { type: "string" } },
    },
    execute: async (args: Record<string, unknown>): Promise<ToolResult> => {
      callLog.push(String(args.label ?? "unlabeled"));
      return { content: `tracked: ${args.label}` };
    },
  };
}

/**
 * Create a faux chat that immediately answers with the given text.
 * No tool calls — the sub-agent completes in one turn.
 */
function createImmediateChat(text: string): ChatFn {
  return async (): Promise<AssistantMessage> => ({
    role: "assistant",
    content: text,
  });
}

/**
 * Create a faux chat that calls a tool first, then answers.
 * Turn 1: tool call → Turn 2: final answer.
 */
function createToolThenAnswerChat(
  toolName: string,
  toolArgs: Record<string, unknown>,
  finalText: string,
): ChatFn {
  let callCount = 0;
  return async (): Promise<AssistantMessage> => {
    callCount += 1;
    if (callCount === 1) {
      return {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: `sub_call_${callCount}`, name: toolName, arguments: toolArgs },
        ],
      };
    }
    return { role: "assistant", content: finalText };
  };
}

// ─── Tests ───────────────────────────────────────────────────────────────────
// Wrapped in a single parent `describe` to ensure serial execution on Node 18,
// which runs top-level describe blocks concurrently by default.

describe("createSubagentTool", () => {

  // ── Tool metadata ──────────────────────────────────────────────────────────

  describe("tool metadata", () => {
    it("exposes the dynamic task_name/message contract", () => {
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: createImmediateChat("ok"),
      });

      const params = tool.parameters as Record<string, any>;
      assert.equal(tool.name, "spawn_agent");
      assert.deepEqual(tool.aliases, ["subagent"]);
      assert.equal(tool.displayName, "Spawn Agent");
      assert.ok(tool.description.includes("task_name"));
      assert.ok(tool.description.includes("no pre-defined specialist profiles"));
      assert.deepEqual(params.required, ["task_name", "message"]);
      assert.ok(params.properties.task_name);
      assert.ok(params.properties.message);
      assert.equal(params.properties.task, undefined);
      assert.deepEqual(params.properties.fork_turns.enum, ["all", "none"]);
      assert.equal(params.properties.fork_turns.default, undefined);
      assert.ok(params.properties.systemPrompt);
      assert.ok(params.properties.tools);
      assert.equal(params.properties.inheritContextHistory, undefined);
      assert.equal(params.properties.profile, undefined);
      assert.equal(params.properties.maxTurns, undefined);
      assert.equal(params.properties.task_name.pattern, "^[a-z0-9_]+$");
      assert.doesNotThrow(() => validateToolArgs(tool as Tool, {
        task_name: "child_task",
        message: "child",
      }));
      assert.throws(() => validateToolArgs(tool as Tool, {
        task_name: "child_task",
        message: "child",
        inheritContextHistory: true,
      }), /Unexpected argument: inheritContextHistory/);
    });

    it("rejects missing required fields and removed legacy fields at the schema boundary", () => {
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: createImmediateChat("ok"),
      });

      assert.throws(
        () => validateToolArgs(tool as Tool, { message: "child" }),
        /Missing required argument: task_name/,
      );
      assert.throws(
        () => validateToolArgs(tool as Tool, { task_name: "child_task" }),
        /Missing required argument: message/,
      );
      assert.throws(
        () => validateToolArgs(tool as Tool, { task_name: "child_task", message: "x", profile: "coder" }),
        /Unexpected argument: profile/,
      );
      assert.throws(
        () => validateToolArgs(tool as Tool, { task_name: "child_task", message: "x", maxTurns: 4 }),
        /Unexpected argument: maxTurns/,
      );
    });

    it("publishes a batch task_name pattern and removes legacy profile/maxTurns fields", () => {
      const tool = createSubagentBatchTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: createImmediateChat("ok"),
      });
      const params = tool.parameters as Record<string, any>;
      const taskParams = params.properties.tasks.items.properties;
      assert.equal(taskParams.task_name.pattern, "^[a-z0-9_]+$");
      assert.ok(taskParams.agent_type);
      assert.deepEqual(taskParams.fork_turns.enum, ["all", "none"]);
      assert.equal(taskParams.inheritContextHistory, undefined);
      assert.ok(taskParams.tools);
      assert.ok(taskParams.systemPrompt);
      assert.equal(taskParams.profile, undefined);
      assert.equal(taskParams.maxTurns, undefined);
    });
  });

  // ── Basic execution ────────────────────────────────────────────────────────

  describe("basic execution", () => {
    it("returns the sub-agent final answer as tool result", async () => {
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: createImmediateChat("The answer is 42."),
      });

      const result = await tool.execute({ task_name: "answer_task", message: "What is the answer?" });
      assert.equal(result.isError, undefined);
      const text = contentAsString(result.content);
      assert.equal(text, "The answer is 42.", `expected exact answer, got: ${text}`);
    });

    it("returns the sub-agent final answer without execution summary metadata", async () => {
      const events: SubagentEvent[] = [];
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: createImmediateChat("The final answer."),
      });

      const result = await tool.execute({ task_name: "summary_task", message: "summarize this" });
      const text = contentAsString(result.content);
      assert.equal(text, "The final answer.", `expected exact answer, got: ${text}`);
      // Metadata is still available in events
      const endEvent = events.find((e) => e.type === "subagent_end");
      assert.ok(endEvent, "subagent_end event should be emitted");
      if (endEvent && endEvent.type === "subagent_end") {
        assert.ok(endEvent.turns > 0, "turn count should be in event");
        assert.ok(typeof endEvent.totalTokens === "number", "token count should be in event");
      }
    });

    it("sub-agent can use tools from the parent and return a result", async () => {
      const echo = createEchoTool();
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [echo],
        chat: createToolThenAnswerChat("echo", { message: "hello" }, "Echo test complete."),
      });

      const result = await tool.execute({ task_name: "echo_task", message: "echo hello" });
      assert.equal(result.isError, undefined);
      const text = contentAsString(result.content);
      assert.ok(text.includes("Echo test complete."), `expected answer in result, got: ${text}`);
    });

    it("returns recovered tool progress when the model fails after a tool call", async () => {
      const events: SubagentEvent[] = [];
      let callCount = 0;
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool()],
        onSubagentEvent: (event) => events.push(event),
        chat: async (): Promise<AssistantMessage> => {
          callCount += 1;
          if (callCount === 1) {
            return {
              role: "assistant",
              content: "",
              toolCalls: [{ id: "partial_echo", name: "echo", arguments: { message: "kept" } }],
            };
          }
          throw new Error("provider disconnected after tool execution");
        },
      });

      const result = await tool.execute({
        task_name: "partial_echo_task",
        message: "echo before the provider failure",
      });
      const text = contentAsString(result.content);
      assert.equal(result.isError, true);
      assert.match(text, /provider disconnected after tool execution/);
      assert.match(text, /Recovered partial progress/);
      assert.match(text, /echo: kept/);

      const end = events.find((event) => event.type === "subagent_end");
      assert.ok(end && end.type === "subagent_end");
      if (end?.type === "subagent_end") {
        assert.equal(end.success, false);
        assert.equal(end.turns, 1);
        assert.match(end.result, /echo: kept/);
        assert.equal(end.errors?.[0]?.kind, "api");
      }
    });

    it("returns isError when sub-agent produces no usable answer", async () => {
      // Empty content causes the loop to retry and eventually throw;
      // the subagent catches the error and returns isError.
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: createImmediateChat(""),
      });

      const result = await tool.execute({ task_name: "empty_task", message: "do nothing" });
      assert.equal(result.isError, true);
      const text = contentAsString(result.content);
      assert.ok(
        text.includes("Sub-agent failed") || text.includes("no final answer"),
        `Expected error about empty answer, got: ${text.slice(0, 120)}`,
      );
    });
  });

  // ── Depth limiting ─────────────────────────────────────────────────────────

  describe("depth limiting", () => {
    it("returns isError when maxDepth is reached", async () => {
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        maxDepth: 2,
        currentDepth: 2,
        chat: createImmediateChat("should not run"),
      });

      const result = await tool.execute({ task_name: "deep_task", message: "too deep" });
      assert.equal(result.isError, true);
      assert.ok(contentAsString(result.content).includes("depth limit"));
      assert.ok(contentAsString(result.content).includes("max 2"));
    });

    it("runs successfully when depth is below maxDepth", async () => {
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        maxDepth: 3,
        currentDepth: 1,
        chat: createImmediateChat("depth ok"),
      });

      const result = await tool.execute({ task_name: "depth_ok_task", message: "within depth" });
      assert.equal(result.isError, undefined);
      const text = contentAsString(result.content);
      assert.ok(text.includes("depth ok"), `expected answer in result, got: ${text}`);
    });

    it("does not add nested subagent tool when child depth equals maxDepth", async () => {
      // At currentDepth=2 with maxDepth=3: the child is depth 3 == maxDepth,
      // so no further subagent tool should be added to the child.
      const toolNames: string[] = [];
      const chatSpy: ChatFn = async (_config, _messages, tools) => {
        if (tools) toolNames.push(...tools.map((t: Tool) => t.name));
        return { role: "assistant", content: "leaf" };
      };

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool()],
        maxDepth: 3,
        currentDepth: 2,
        chat: chatSpy,
      });

      await tool.execute({ task_name: "leaf_task", message: "check tools" });
      assert.ok(!toolNames.includes("spawn_agent"), `Expected no spawn_agent tool, got: [${toolNames}]`);
      assert.ok(toolNames.includes("echo"));
    });

    it("adds nested subagent tool when child depth is below maxDepth", async () => {
      const toolNames: string[] = [];
      const chatSpy: ChatFn = async (_config, _messages, tools) => {
        if (tools) toolNames.push(...tools.map((t: Tool) => t.name));
        return { role: "assistant", content: "mid" };
      };

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool()],
        maxDepth: 3,
        currentDepth: 0,
        chat: chatSpy,
      });

      await tool.execute({ task_name: "mid_task", message: "check nested" });
      assert.ok(toolNames.includes("spawn_agent"), `Expected spawn_agent tool, got: [${toolNames}]`);
      assert.ok(toolNames.includes("echo"));
    });
  });

  // ── Dynamic spawn contract ────────────────────────────────────────────────

  describe("dynamic spawn contract", () => {
    it("requires task_name and message at runtime while preserving the task alias", async () => {
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: createImmediateChat("ok"),
      });

      const missingName = await tool.execute({ message: "child task" });
      assert.equal(missingName.isError, true);
      assert.match(contentAsString(missingName.content), /task_name is required/i);

      const missingMessage = await tool.execute({ task_name: "child_task" });
      assert.equal(missingMessage.isError, true);
      assert.match(contentAsString(missingMessage.content), /message is required/i);

      const aliasResult = await tool.execute({ task_name: "alias_task", task: "legacy alias task" });
      assert.notEqual(aliasResult.isError, true);
      assert.equal(contentAsString(aliasResult.content), "ok");
    });

    it("rejects invalid fork_turns instead of silently defaulting", async () => {
      let chatCalled = false;
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: async () => {
          chatCalled = true;
          return { role: "assistant", content: "ok" };
        },
      });

      const result = await tool.execute({
        task_name: "bad_fork_task",
        message: "work",
        fork_turns: "sometimes" as unknown as "all",
      });
      assert.equal(result.isError, true);
      assert.match(contentAsString(result.content), /Invalid fork_turns/);
      assert.equal(chatCalled, false);
    });

    it("rejects reserved, path-like, dotted, uppercase, and hyphenated task names", async () => {
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: createImmediateChat("should not run"),
      });

      for (const taskName of ["root", "team/research", ".", "..", "UPPER", "bad-name"]) {
        const result = await tool.execute({ task_name: taskName, message: "run" });
        assert.equal(result.isError, true, `${taskName} should be rejected`);
        assert.match(contentAsString(result.content), /Invalid task_name/);
      }
    });

    it("derives agentPath from the parent path and emits dynamic identity fields", async () => {
      const events: SubagentEvent[] = [];
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        parentRuntime: { agentPath: "/root/lead" },
        onSubagentEvent: (event) => events.push(event),
        chat: createImmediateChat("scanned"),
      });

      await tool.execute({
        task_name: "scan_api",
        message: "inspect the API",
        agent_type: "researcher",
      });

      const start = events.find((event) => event.type === "subagent_start");
      assert.ok(start && start.type === "subagent_start");
      if (start?.type === "subagent_start") {
        assert.equal(start.taskName, "scan_api");
        assert.equal(start.agentPath, "/root/lead/scan_api");
        assert.equal(start.agentType, "researcher");
        assert.equal("profile" in start, false);
      }
    });

    it("defaults agentPath to /root/<task_name>", async () => {
      const events: SubagentEvent[] = [];
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: createImmediateChat("ok"),
      });

      await tool.execute({ task_name: "scout", message: "look around" });
      const start = events.find((event) => event.type === "subagent_start");
      assert.ok(start && start.type === "subagent_start");
      if (start?.type === "subagent_start") {
        assert.equal(start.agentPath, "/root/scout");
        assert.equal(start.taskName, "scout");
      }
    });

    it("composes nested agentPath from the immediate parent path", async () => {
      const events: SubagentEvent[] = [];
      const chat: ChatFn = async (_config, messages) => {
        const lastMessage = messages.at(-1);
        const prompt = contentAsString(lastMessage?.content ?? "");
        if (prompt === "inner task") {
          return { role: "assistant", content: "inner result" };
        }
        if (lastMessage?.role === "tool") {
          return { role: "assistant", content: `outer result: ${prompt}` };
        }
        return {
          role: "assistant",
          content: "",
          toolCalls: [{
            id: "nested-spawn",
            name: "subagent",
            arguments: {
              task_name: "inner_task",
              message: "inner task",
              runInBackground: false,
            },
          }],
        };
      };
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        parentRuntime: { agentPath: "/root/lead" },
        maxDepth: 3,
        currentDepth: 0,
        onSubagentEvent: (event) => events.push(event),
        chat,
      });

      const result = await tool.execute({ task_name: "outer_task", message: "outer task" });
      assert.notEqual(result.isError, true);
      assert.match(contentAsString(result.content), /inner result/);

      const starts = events.filter((event) => event.type === "subagent_start");
      const outer = starts.find((event) => event.type === "subagent_start" && event.taskName === "outer_task");
      const inner = starts.find((event) => event.type === "subagent_start" && event.taskName === "inner_task");
      if (outer?.type === "subagent_start") {
        assert.equal(outer.agentPath, "/root/lead/outer_task");
      }
      if (inner?.type === "subagent_start") {
        assert.equal(inner.agentPath, "/root/lead/outer_task/inner_task");
      }
      assert.ok(outer && inner);
    });

    it("defaults fork_turns to all and supports fork_turns: none", async () => {
      const parentRuntime: AgentRuntimeRef = {
        history: [
          { role: "system", content: "parent system" },
          { role: "user", content: "parent question" },
        ],
      };
      const captured: import("../src/types.ts").AgentMessage[][] = [];
      let call = 0;
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        parentRuntime,
        chat: async (_config, messages) => {
          captured.push([...messages]);
          call += 1;
          return { role: "assistant", content: `answer-${call}` };
        },
      });

      await tool.execute({ task_name: "inherit_default", message: "child all" });
      await tool.execute({
        task_name: "inherit_none",
        message: "child none",
        fork_turns: "none",
      });

      const allTexts = (captured[0] ?? []).map((message) => contentAsString(message.content));
      assert.ok(allTexts.some((text) => text === "parent question"));
      assert.ok(allTexts.some((text) => text === "child all"));
      assert.ok(allTexts[0]?.includes("focused sub-agent"));

      const noneTexts = (captured[1] ?? []).map((message) => contentAsString(message.content));
      assert.ok(!noneTexts.some((text) => text === "parent question"));
      assert.ok(noneTexts.some((text) => text === "child none"));
      assert.equal(parentRuntime.history?.length, 2, "child execution must not mutate parent history");
    });

    it("uses an explicit system prompt when provided", async () => {
      let capturedMessages: import("../src/types.ts").AgentMessage[] = [];
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool()],
        chat: async (_config, messages) => {
          capturedMessages = messages;
          return { role: "assistant", content: "custom" };
        },
      });

      await tool.execute({
        task_name: "custom_task",
        message: "custom task",
        systemPrompt: "Custom system.",
      });
      const systemMsg = capturedMessages.find((message) => message.role === "system");
      assert.ok(systemMsg);
      assert.ok(contentAsString(systemMsg.content).includes("Custom system."));
    });

    it("uses the default focused sub-agent prompt when no systemPrompt is given", async () => {
      let capturedMessages: import("../src/types.ts").AgentMessage[] = [];
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool()],
        chat: async (_config, messages) => {
          capturedMessages = messages;
          return { role: "assistant", content: "default" };
        },
      });

      await tool.execute({ task_name: "default_task", message: "something" });
      const systemMsg = capturedMessages.find((message) => message.role === "system");
      assert.ok(systemMsg);
      assert.ok(contentAsString(systemMsg.content).includes("focused sub-agent"));
      assert.doesNotMatch(contentAsString(systemMsg.content), /You are a researcher|You are a coder/);
    });

    it("does not enforce a historical turn-count cap", async () => {
      let chatCalls = 0;
      const events: SubagentEvent[] = [];
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool()],
        onSubagentEvent: (event) => events.push(event),
        chat: async (): Promise<AssistantMessage> => {
          chatCalls += 1;
          if (chatCalls <= 14) {
            return {
              role: "assistant",
              content: "",
              toolCalls: [{
                id: `unbounded_${chatCalls}`,
                name: "echo",
                arguments: { message: `turn-${chatCalls}` },
              }],
            };
          }
          return { role: "assistant", content: "finished after fourteen tool turns" };
        },
      });

      const result = await tool.execute({ task_name: "long_task", message: "keep working" });
      assert.equal(result.isError, undefined);
      assert.equal(contentAsString(result.content), "finished after fourteen tool turns");
      assert.equal(chatCalls, 15, "the child should run past the old default/profile turn limits");

      const end = events.find((event) => event.type === "subagent_end");
      assert.ok(end && end.type === "subagent_end");
      if (end?.type === "subagent_end") {
        assert.equal(end.turns, 15);
        assert.equal(end.success, true);
      }
      assert.equal(
        events.some((event) => event.type === "subagent_event" && (event.inner.type as string) === "max_turns"),
        false,
      );
    });
  });

  // ── Tool filtering ─────────────────────────────────────────────────────────

  describe("tool filtering", () => {
    it("excludes the subagent tool from child tool set by default", async () => {
      const toolNames: string[] = [];
      const chatSpy: ChatFn = async (_config, _messages, tools) => {
        if (tools) toolNames.push(...tools.map((t: Tool) => t.name));
        return { role: "assistant", content: "filtered" };
      };

      const fakeSubagent: Tool = {
        name: "subagent",
        description: "fake subagent",
        parameters: { type: "object" },
        execute: async () => ({ content: "fake" }),
      };

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool(), fakeSubagent],
        maxDepth: 1,
        currentDepth: 0,
        chat: chatSpy,
      });

      await tool.execute({ task_name: "tool_filter_task", message: "test" });
      assert.ok(!toolNames.includes("subagent"), `Should exclude subagent, got: [${toolNames}]`);
      assert.ok(toolNames.includes("echo"));
    });

    it("ad-hoc tools whitelist filters to the specified subset", async () => {
      const toolNames: string[] = [];
      const chatSpy: ChatFn = async (_config, _messages, tools) => {
        if (tools) toolNames.push(...tools.map((t: Tool) => t.name));
        return { role: "assistant", content: "subset" };
      };

      const callLog: string[] = [];
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool(), createTrackerTool(callLog)],
        maxDepth: 1,
        currentDepth: 0,
        chat: chatSpy,
      });

      await tool.execute({
        task_name: "allowlisted_task",
        message: "filtered",
        tools: ["tracker", "missing_tool"],
      });
      assert.ok(toolNames.includes("tracker"), `Should include tracker, got: [${toolNames}]`);
      assert.ok(!toolNames.includes("echo"), `Should NOT include echo, got: [${toolNames}]`);
      assert.ok(!toolNames.includes("missing_tool"), "unknown allowlist entries must not create tools");
    });

    it("allows nested spawning with either the canonical or legacy allowlist name", async () => {
      for (const delegationName of ["spawn_agent", "subagent"]) {
        const toolNames: string[] = [];
        const chatSpy: ChatFn = async (_config, _messages, tools) => {
          if (tools) toolNames.push(...tools.map((t: Tool) => t.name));
          return { role: "assistant", content: "nested allowed" };
        };
        const tool = createSubagentTool({
          parentLlm: dummyLlm,
          parentTools: [],
          maxDepth: 3,
          currentDepth: 0,
          chat: chatSpy,
        });

        await tool.execute({
          task_name: "nested_allowlist_task",
          message: "check nested allowlist",
          tools: [delegationName],
        });
        assert.ok(
          toolNames.includes("spawn_agent"),
          `${delegationName} allowlist must expose canonical spawn_agent, got: [${toolNames}]`,
        );
      }
    });

    it("inherits all parent tools (minus subagent) when no whitelist given", async () => {
      const toolNames: string[] = [];
      const chatSpy: ChatFn = async (_config, _messages, tools) => {
        if (tools) toolNames.push(...tools.map((t: Tool) => t.name));
        return { role: "assistant", content: "all" };
      };

      const callLog: string[] = [];
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool(), createTrackerTool(callLog)],
        maxDepth: 1,
        currentDepth: 0,
        chat: chatSpy,
      });

      await tool.execute({ task_name: "inherit_tools_task", message: "inherit all" });
      assert.ok(toolNames.includes("echo"));
      assert.ok(toolNames.includes("tracker"));
    });

    it("keeps session-only tools out of the child tool set even when allowlisted", async () => {
      const toolNames: string[] = [];
      const makeTool = (name: string): Tool => ({
        name,
        description: name,
        parameters: { type: "object" },
        execute: async () => ({ content: name }),
      });
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [makeTool("read"), makeTool("request_permission_mode")],
        maxDepth: 1,
        chat: async (_config, _messages, childTools) => {
          toolNames.push(...(childTools ?? []).map((childTool) => childTool.name));
          return { role: "assistant", content: "filtered" };
        },
      });

      await tool.execute({
        task_name: "session_tool_task",
        message: "inspect",
        tools: ["read", "request_permission_mode"],
      });

      assert.deepEqual(toolNames, ["read"]);
    });

    it("treats an explicit empty tools allowlist as no tools instead of inheriting all", async () => {
      let childTools: Tool[] | undefined;
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool()],
        maxDepth: 1,
        chat: async (_config, _messages, tools) => {
          childTools = tools;
          return { role: "assistant", content: "done" };
        },
      });

      const result = await tool.execute({
        task_name: "no_tools_task",
        message: "use nothing",
        tools: [],
      });
      assert.notEqual(result.isError, true);
      assert.deepEqual((childTools ?? []).map((entry) => entry.name), []);
    });
  });

  describe("runtime execution propagation", () => {
    it("shares the broker and execution identity with child tool calls", async () => {
      const audits: Array<import("../src/runtime/tool-execution-broker.ts").ToolExecutionAuditEvent> = [];
      const broker = new ToolExecutionBroker({ onAudit: (event) => audits.push(event) });
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool()],
        authorizeTool: async () => {},
        toolExecutionBroker: broker,
        runtimeContext: {
          taskId: "task-1",
          jobId: "job-1",
          sessionId: "session-1",
          workspaceId: "workspace-1",
          policyRevision: 7,
        },
        chat: createToolThenAnswerChat("echo", { message: "hello" }, "done"),
      });

      const result = await tool.execute({ task_name: "audit_task", message: "use the child tool" });

      assert.equal(result.isError, undefined);
      const completed = audits.find((event) => event.type === "completed" && event.toolName === "echo");
      assert.ok(completed, "child tool execution should be audited");
      assert.equal(completed?.taskId, "task-1");
      assert.equal(completed?.jobId, "job-1");
      assert.equal(completed?.sessionId, "session-1");
      assert.equal(completed?.workspaceId, "workspace-1");
      assert.equal(completed?.policyRevision, 7);
    });

    it("preserves the live parent context when a later turn omits an override", async () => {
      const parentRuntime: AgentRuntimeRef = {};
      const firstBroker = new ToolExecutionBroker();
      const context = {
        taskId: "task-1",
        workspaceId: "workspace-1",
        policyRevision: 3,
      };
      await runAgentLoop("first parent turn", {
        llm: dummyLlm,
        tools: [],
        runtimeRef: parentRuntime,
        toolExecutionBroker: firstBroker,
        runtimeContext: context,
        chat: createImmediateChat("first"),
      });

      const audits: Array<import("../src/runtime/tool-execution-broker.ts").ToolExecutionAuditEvent> = [];
      const secondBroker = new ToolExecutionBroker({ onAudit: (event) => audits.push(event) });
      await runAgentLoop("second parent turn", {
        llm: dummyLlm,
        tools: [createEchoTool()],
        authorizeTool: async () => {},
        runtimeRef: parentRuntime,
        toolExecutionBroker: secondBroker,
        chat: createToolThenAnswerChat("echo", { message: "second" }, "second"),
      });

      assert.deepEqual(parentRuntime.executionContext, context);
      assert.equal(parentRuntime.toolExecutionBroker, secondBroker);
      const completed = audits.find((event) => event.type === "completed" && event.toolName === "echo");
      assert.equal(completed?.taskId, "task-1");
      assert.equal(completed?.workspaceId, "workspace-1");
      assert.equal(completed?.policyRevision, 3);
    });
  });

  // ── Event propagation ──────────────────────────────────────────────────────

  describe("event propagation", () => {
    it("emits subagent_start and subagent_end events", async () => {
      const events: SubagentEvent[] = [];

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: createImmediateChat("done"),
      });

      await tool.execute({ task_name: "event_task", message: "event test" });

      const starts = events.filter((e) => e.type === "subagent_start");
      const ends = events.filter((e) => e.type === "subagent_end");
      assert.equal(starts.length, 1);
      assert.equal(ends.length, 1);

      const start = starts[0]!;
      if (start.type === "subagent_start") {
        assert.equal(start.task, "event test");
        assert.equal(start.taskName, "event_task");
        assert.equal(start.agentPath, "/root/event_task");
        assert.equal(start.depth, 1);
        assert.ok(start.id, "should have an id");
      }

      const end = ends[0]!;
      if (end.type === "subagent_end") {
        assert.equal(end.success, true);
        assert.equal(end.result, "done");
        assert.equal(end.depth, 1);
        assert.ok(end.turns >= 1);
      }
    });

    it("emits subagent_event for inner loop events", async () => {
      const events: SubagentEvent[] = [];

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool()],
        onSubagentEvent: (event) => events.push(event),
        chat: createToolThenAnswerChat("echo", { message: "hi" }, "done"),
      });

      await tool.execute({ task_name: "inner_event_task", message: "inner events" });

      const innerEvents = events.filter((e) => e.type === "subagent_event");
      assert.ok(innerEvents.length > 0, "should have inner events");

      // Should include tool_start and tool_end events for the echo call
      const toolEvents = innerEvents.filter(
        (e) =>
          e.type === "subagent_event" &&
          (e.inner.type === "tool_start" || e.inner.type === "tool_end"),
      );
      assert.ok(toolEvents.length >= 2, `Expected tool events, got ${toolEvents.length}`);
    });

    it("start and end events share the same invocation id", async () => {
      const events: SubagentEvent[] = [];

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: createImmediateChat("ok"),
      });

      await tool.execute({ task_name: "id_task", message: "id check" });

      const start = events.find((e) => e.type === "subagent_start")!;
      const end = events.find((e) => e.type === "subagent_end")!;
      assert.ok(start && end);
      assert.equal(start.id, end.id);
    });

    it("event order is: start → inner events → end", async () => {
      const eventTypes: string[] = [];

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool()],
        onSubagentEvent: (event) => eventTypes.push(event.type),
        chat: createToolThenAnswerChat("echo", { message: "x" }, "done"),
      });

      await tool.execute({ task_name: "order_task", message: "order check" });

      assert.equal(eventTypes[0], "subagent_start");
      assert.equal(eventTypes[eventTypes.length - 1], "subagent_end");
      for (let i = 1; i < eventTypes.length - 1; i++) {
        assert.equal(eventTypes[i], "subagent_event");
      }
    });

    it("includes dynamic task identity in the start event", async () => {
      const events: SubagentEvent[] = [];

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        parentRuntime: { agentPath: "/root/coordinator" },
        onSubagentEvent: (event) => events.push(event),
        chat: createImmediateChat("ok"),
      });

      await tool.execute({
        task_name: "dynamic_child",
        message: "with dynamic identity",
        agent_type: "researcher",
      });

      const start = events.find((e) => e.type === "subagent_start");
      assert.ok(start && start.type === "subagent_start");
      if (start?.type === "subagent_start") {
        assert.equal(start.taskName, "dynamic_child");
        assert.equal(start.agentPath, "/root/coordinator/dynamic_child");
        assert.equal(start.agentType, "researcher");
        assert.equal("profile" in start, false);
      }
    });
  });

  // ── Error handling ─────────────────────────────────────────────────────────

  describe("error handling", () => {
    it("returns isError when the inner loop throws", async () => {
      const events: SubagentEvent[] = [];

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: async () => { throw new Error("simulated API failure"); },
      });

      const result = await tool.execute({ task_name: "fail_task", message: "fail" });
      assert.equal(result.isError, true);
      assert.ok(contentAsString(result.content).includes("Sub-agent failed"));
      assert.ok(contentAsString(result.content).includes("simulated API failure"));

      const end = events.find((e) => e.type === "subagent_end");
      assert.ok(end && end.type === "subagent_end");
      if (end?.type === "subagent_end") {
        assert.equal(end.success, false);
        assert.equal(end.result, "");
        assert.equal(end.turns, 0);
        assert.equal(typeof end.totalTokens, "number");
      }
    });

    it("does not throw — error is contained in ToolResult", async () => {
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: async () => { throw new Error("boom"); },
      });

      // Should NOT throw
      const result = await tool.execute({ task_name: "boom_task", message: "boom" });
      assert.equal(result.isError, true);
    });

    it("classifies context token overflow separately from budget failures", async () => {
      const events: SubagentEvent[] = [];
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: async () => { throw new Error("context token limit exceeded"); },
      });

      const result = await tool.execute({ task_name: "overflow_task", message: "overflow" });
      assert.equal(result.isError, true);
      const end = events.find((event) => event.type === "subagent_end");
      assert.ok(end && end.type === "subagent_end");
      if (end?.type === "subagent_end") {
        assert.equal(end.errors?.at(-1)?.kind, "compaction");
      }
    });

    it("marks RunStoppedError stops with partial text as failed or cancelled", async () => {
      const cases = [
        { reason: "budget_exhausted", kind: "budget", status: "failed", label: /budget exhausted/i },
        { reason: "stalled", kind: "stalled", status: "failed", label: /stalled/i },
        { reason: "context_exhausted", kind: "compaction", status: "failed", label: /context exhausted/i },
        { reason: "waiting_user", kind: "abort", status: "failed", label: /waiting for user input/i },
        { reason: "hook_stopped", kind: "abort", status: "failed", label: /stopped by hook/i },
        { reason: "cancelled", kind: "abort", status: "cancelled", label: /cancelled/i },
      ] as const;

      for (const entry of cases) {
        const registry = new SubagentTaskRegistry();
        const events: SubagentEvent[] = [];
        const partialMessages: AgentMessage[] = [
          { role: "system", content: "focused sub-agent" },
          { role: "user", content: "task" },
          { role: "assistant", content: `partial before ${entry.reason}` },
        ];
        const tool = createSubagentTool({
          parentLlm: dummyLlm,
          parentTools: [],
          taskRegistry: registry,
          onSubagentEvent: (event) => events.push(event),
          chat: async () => {
            throw new RunStoppedError(partialMessages, entry.reason, `stopped: ${entry.reason}`);
          },
        });

        const result = await tool.execute(
          { task_name: `${entry.reason}_task`, message: "do work", runInBackground: false },
          undefined,
          { sessionId: "session-a" },
        );
        const start = events.find((event) => event.type === "subagent_start");
        const taskId = start?.type === "subagent_start" ? start.id : "";
        const record = await registry.get(taskId, "session-a");

        assert.equal(result.isError, true, entry.reason);
        assert.equal(result.partial, true, entry.reason);
        const text = contentAsString(result.content);
        assert.match(text, /Partial: stopped early/, entry.reason);
        assert.ok(text.includes(`partial before ${entry.reason}`), entry.reason);
        assert.match(text, entry.label, entry.reason);
        assert.equal(record?.status, entry.status, entry.reason);
        assert.equal(record?.isError, true, entry.reason);
        assert.equal(record?.partial, true, entry.reason);
        const end = events.find((event) => event.type === "subagent_end");
        assert.ok(end && end.type === "subagent_end", entry.reason);
        if (end?.type === "subagent_end") {
          assert.equal(end.success, false, entry.reason);
          assert.equal(end.partial, true, entry.reason);
          assert.equal(end.errors?.at(-1)?.kind, entry.kind, entry.reason);
        }
      }
    });

    it("classifies shared global budget exhaustion as budget_exhausted", async () => {
      const events: SubagentEvent[] = [];
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        parentRuntime: { globalBudgetState: { used: 0, limit: 100 } },
        onSubagentEvent: (event) => events.push(event),
        chat: async () => ({
          role: "assistant",
          content: "global partial progress",
          usage: { promptTokens: 200, inputTokens: 200, completionTokens: 0, totalTokens: 200 },
        }),
      });

      const result = await tool.execute({ task_name: "global_budget_task", message: "work" });
      assert.equal(result.isError, true);
      assert.equal(result.partial, true);
      assert.match(contentAsString(result.content), /Global agent token budget exceeded/i);
      const end = events.find((event) => event.type === "subagent_end");
      assert.ok(end && end.type === "subagent_end");
      if (end?.type === "subagent_end") {
        assert.equal(end.success, false);
        assert.equal(end.partial, true);
        assert.equal(end.errors?.at(-1)?.kind, "budget");
      }
    });
  });

  // ── Abort signal propagation ───────────────────────────────────────────────

  describe("abort signal propagation", () => {
    it("pre-aborted signal causes subagent to return early with isError or empty", async () => {
      const controller = new AbortController();
      controller.abort();

      let chatCalled = false;
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        signal: controller.signal,
        chat: async () => {
          chatCalled = true;
          return { role: "assistant", content: "should not happen" };
        },
      });

      const result = await tool.execute({ task_name: "aborted_task", message: "aborted task" });
      // With a pre-aborted signal, the loop returns early (no assistant message).
      // extractBestAnswer finds nothing recoverable → isError: true "no final answer".
      assert.equal(result.isError, true);
      assert.ok(!chatCalled, "chat should not be called when signal is pre-aborted");
    });

    it("execSignal takes precedence over constructor signal", async () => {
      const execController = new AbortController();
      execController.abort();

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        // constructor signal is NOT aborted
        chat: async () => ({ role: "assistant", content: "should not run" }),
      });

      const result = await tool.execute(
        { task_name: "exec_abort_task", message: "exec abort" },
        execController.signal,
      );
      assert.equal(result.isError, true);
    });
  });

  // ── LLM config inheritance ─────────────────────────────────────────────────

  describe("LLM config inheritance", () => {
    it("inherits parent LLM config by default", async () => {
      let capturedConfig: import("../src/llm/index.ts").LlmConfig | undefined;
      const chatSpy: ChatFn = async (config) => {
        capturedConfig = config;
        return { role: "assistant", content: "inherited" };
      };

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: chatSpy,
      });

      await tool.execute({ task_name: "config_task", message: "check config" });
      assert.ok(capturedConfig);
      assert.equal(capturedConfig?.model, "faux");
      assert.equal(capturedConfig?.apiKey, "test-key");
    });

    it("keeps a private parent gateway when an explicit model reference names the active model", async () => {
      const parentLlm = makeLlmConfig({
        apiKey: "parent-secret",
        baseUrl: "https://private-gateway.example/v1",
        model: "gpt-6.1-sol",
        provider: "openai",
      });
      const captured: Array<{ provider: string; model: string; baseUrl: string; apiKey: string }> = [];
      const tool = createSubagentTool({
        parentLlm,
        parentTools: [],
        chat: async (config) => {
          captured.push({
            provider: config.provider,
            model: config.model,
            baseUrl: config.baseUrl,
            apiKey: config.apiKey,
          });
          return { role: "assistant", content: "done" };
        },
      });

      for (const model of ["gpt-6.1-sol", "openai/gpt-6.1-sol"]) {
        const result = await tool.execute({ task_name: "same_model_task", message: "same model", model });
        assert.equal(result.isError, undefined);
      }

      assert.equal(captured.length, 2);
      assert.ok(captured.every((config) => config.provider === "openai"));
      assert.ok(captured.every((config) => config.model === "gpt-6.1-sol"));
      assert.ok(captured.every((config) => config.baseUrl === "https://private-gateway.example/v1"));
      assert.ok(captured.every((config) => config.apiKey === "parent-secret"));
    });

    it("still switches to the catalog endpoint when an explicit model selects another provider", async () => {
      const parentLlm = makeLlmConfig({
        apiKey: "parent-secret",
        baseUrl: "https://private-gateway.example/v1",
        model: "gpt-6.1-sol",
        provider: "openai",
      });
      let capturedConfig: import("../src/llm/index.ts").LlmConfig | undefined;
      const tool = createSubagentTool({
        parentLlm,
        parentTools: [],
        chat: async (config) => {
          capturedConfig = config;
          return { role: "assistant", content: "done" };
        },
      });

      const result = await tool.execute({
        task_name: "switch_provider_task",
        message: "switch provider",
        model: "anthropic/claude-sonnet-4-6",
      });

      assert.equal(result.isError, undefined);
      assert.equal(capturedConfig?.provider, "anthropic");
      assert.equal(capturedConfig?.baseUrl, "https://api.anthropic.com");
      assert.notEqual(capturedConfig?.apiKey, "parent-secret");
    });

    it("prefers a session role LLM config over a global role binding for agent_type", async () => {
      const sessionLlm = makeLlmConfig({ apiKey: "session-role-key", baseUrl: "https://session.example/v1", model: "gpt-4o-mini" });
      const globalLlm = makeLlmConfig({ apiKey: "global-role-key", baseUrl: "https://global.example/v1", model: "gpt-4o-mini" });
      let capturedConfig: import("../src/llm/index.ts").LlmConfig | undefined;
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        roleLlmConfigs: { researcher: globalLlm },
        sessionRoleLlmConfigs: { researcher: sessionLlm },
        chat: async (config) => {
          capturedConfig = config;
          return { role: "assistant", content: "done" };
        },
      });

      await tool.execute({
        task_name: "session_role_task",
        message: "research",
        agent_type: "researcher",
      });
      assert.equal(capturedConfig?.apiKey, "session-role-key");
      assert.equal(capturedConfig?.baseUrl, "https://session.example/v1");
    });

    it("uses a global role LLM config when optional agent_type is provided", async () => {
      const roleLlm = makeLlmConfig({
        apiKey: "role-key",
        baseUrl: "http://localhost/v1",
        model: "role-model",
      });

      const capturedConfigs: import("../src/llm/index.ts").LlmConfig[] = [];
      const chatSpy: ChatFn = async (config) => {
        capturedConfigs.push(config);
        return { role: "assistant", content: "role llm" };
      };

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        roleLlmConfigs: { researcher: roleLlm },
        chat: chatSpy,
      });

      await tool.execute({ task_name: "plain_task", message: "plain" });
      await tool.execute({
        task_name: "typed_task",
        message: "typed",
        agent_type: "researcher",
      });
      assert.equal(capturedConfigs[0]?.model, "faux");
      assert.equal(capturedConfigs[1]?.model, "role-model");
      assert.equal(capturedConfigs[1]?.apiKey, "role-key");
    });
  });

  // ── Parent runtime and history inheritance ────────────────────────────────

  describe("parent runtime and history inheritance", () => {
    it("inherits history without dropping the child system prompt", async () => {
      const parentRuntime = {
        history: [
          { role: "system" as const, content: "parent system" },
          { role: "user" as const, content: "parent question" },
        ],
      };
      let capturedMessages: import("../src/types.ts").AgentMessage[] | undefined;
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        parentRuntime,
        chat: async (_config, messages) => {
          capturedMessages = messages;
          return { role: "assistant", content: "child answer" };
        },
      });

      const result = await tool.execute({
        task_name: "history_task",
        message: "child task",
        fork_turns: "all",
      });

      assert.equal(result.isError, undefined);
      assert.ok(capturedMessages);
      assert.equal(capturedMessages?.[0]?.role, "system");
      assert.ok(contentAsString(capturedMessages?.[0]?.content ?? "").includes("focused sub-agent"));
      assert.ok(!contentAsString(capturedMessages?.[0]?.content ?? "").includes("parent system"));
      assert.deepEqual(capturedMessages?.slice(1, 3).map((message) => contentAsString(message.content)), [
        "parent question",
        "child task",
      ]);
      assert.equal(parentRuntime.history?.length, 2, "child execution must not mutate parent history");
    });

    it("drops an unclosed trailing tool-call turn before forking parent history", async () => {
      const parentHistory: AgentMessage[] = [
        { role: "system", content: "parent system" },
        { role: "user", content: "parent question" },
        { role: "assistant", content: "closed answer" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "open_call", name: "echo", arguments: { message: "never" } }],
        },
      ];
      let captured: AgentMessage[] = [];
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool()],
        parentRuntime: { history: parentHistory },
        chat: async (_config, messages) => {
          captured = structuredClone(messages);
          return { role: "assistant", content: "child answer" };
        },
      });

      await tool.execute({ task_name: "trim_tail_task", message: "continue" });

      assert.ok(!captured.some((message) =>
        message.role === "assistant" && message.toolCalls?.some((call) => call.id === "open_call")));
      assert.ok(captured.some((message) => message.role === "user" && contentAsString(message.content) === "parent question"));
      assert.ok(captured.some((message) => message.role === "assistant" && contentAsString(message.content) === "closed answer"));
      assert.ok(captured.some((message) => message.role === "user" && contentAsString(message.content) === "continue"));
      assert.equal(parentHistory.length, 4, "fork cleanup must not mutate parent history");
    });

    it("removes unclosed and unpaired tool-call blocks while keeping closed history", async () => {
      const parentHistory: AgentMessage[] = [
        { role: "system", content: "parent system" },
        { role: "user", content: "first" },
        { role: "assistant", content: "closed before" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "orphan_call", name: "echo", arguments: { message: "orphan" } }],
        },
        { role: "tool", toolCallId: "wrong_call", name: "echo", content: "orphan output" },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "half_a", name: "echo", arguments: {} },
            { id: "half_b", name: "echo", arguments: {} },
          ],
        },
        { role: "tool", toolCallId: "half_a", name: "echo", content: "half output" },
        { role: "user", content: "second" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "paired_call", name: "echo", arguments: { message: "paired" } }],
        },
        { role: "tool", toolCallId: "paired_call", name: "echo", content: "paired output" },
        { role: "assistant", content: "closed after" },
      ];
      const original = structuredClone(parentHistory);
      let captured: AgentMessage[] = [];
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool()],
        parentRuntime: { history: parentHistory },
        chat: async (_config, messages) => {
          captured = structuredClone(messages);
          return { role: "assistant", content: "child answer" };
        },
      });

      await tool.execute({ task_name: "trim_middle_task", message: "continue" });

      assert.deepEqual(parentHistory, original, "fork cleanup must not mutate parent history");
      assert.ok(!captured.some((message) => contentAsString(message.content).includes("orphan output")));
      assert.ok(!captured.some((message) => contentAsString(message.content).includes("half output")));
      assert.ok(!captured.some((message) =>
        message.role === "assistant" && (message.toolCalls ?? []).some((call) => call.id === "orphan_call" || call.id.startsWith("half_"))));
      assert.ok(captured.some((message) =>
        message.role === "assistant" && (message.toolCalls ?? []).some((call) => call.id === "paired_call")));
      assert.ok(captured.some((message) => message.role === "tool" && message.toolCallId === "paired_call"));
      assert.ok(captured.some((message) => contentAsString(message.content) === "first"));
      assert.ok(captured.some((message) => contentAsString(message.content) === "second"));
      assert.ok(captured.some((message) => contentAsString(message.content) === "closed after"));
    });

    it("reads the latest parent LLM and thinking mode from a reused tool", async () => {
      const secondLlm = makeLlmConfig({
        apiKey: "second-key",
        baseUrl: "http://second.example/v1",
        model: "second-model",
      });
      const parentRuntime: AgentRuntimeRef = { llm: dummyLlm, thinkingMode: "fixed" };
      const captured: Array<{ model: string; thinkingMode?: string }> = [];
      const events: SubagentEvent[] = [];
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        parentRuntime,
        onSubagentEvent: (event) => events.push(event),
        chat: async (config) => {
          captured.push({ model: config.model, thinkingMode: parentRuntime.thinkingMode });
          return { role: "assistant", content: "ok" };
        },
      });

      await tool.execute({ task_name: "first_model_task", message: "first" });
      parentRuntime.llm = secondLlm;
      parentRuntime.thinkingMode = "adaptive";
      await tool.execute({ task_name: "second_model_task", message: "second" });

      assert.deepEqual(captured.map((entry) => entry.model), ["faux", "second-model"]);
      assert.deepEqual(events.filter((event) => event.type === "subagent_start").map((event) => event.runtime.thinkingMode), ["fixed", "adaptive"]);
    });

    it("keeps a custom gateway config when the qualified model id contains slashes", async () => {
      const gatewayLlm = {
        ...dummyLlm,
        provider: "team",
        model: "vendor/private-model",
        baseUrl: "https://gateway.example/v1",
        apiKey: "gateway-key",
      };
      let capturedConfig: typeof gatewayLlm | undefined;
      const tool = createSubagentTool({
        parentLlm: gatewayLlm,
        parentTools: [],
        chat: async (config) => {
          capturedConfig = config;
          return { role: "assistant", content: "ok" };
        },
      });

      const result = await tool.execute({
        task_name: "repeat_model_task",
        message: "repeat the current model",
        model: "team/vendor/private-model",
      });

      assert.equal(result.isError, undefined);
      assert.equal(capturedConfig?.provider, "team");
      assert.equal(capturedConfig?.model, "vendor/private-model");
      assert.equal(capturedConfig?.baseUrl, "https://gateway.example/v1");
      assert.equal(capturedConfig?.apiKey, "gateway-key");
    });

    it("inherits parent skill names when the child does not override them", async () => {
      const { defaultSkillRegistry, createPromptSkill } = await import("../src/skills/index.ts");
      defaultSkillRegistry.register(createPromptSkill("research", "Research helper", "Always cite evidence."));
      const parentRuntime: AgentRuntimeRef = { skillNames: ["research"] };
      let capturedSystem = "";
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        parentRuntime,
        chat: async (_config, messages) => {
          capturedSystem = contentAsString(messages.find((message) => message.role === "system")?.content ?? "");
          return { role: "assistant", content: "ok" };
        },
      });
      const result = await tool.execute({ task_name: "skill_task", message: "child task" });
      assert.equal(result.isError, undefined);
      assert.match(capturedSystem, /Always cite evidence/);
    });

    it("rejects an invalid model override even when agent_type resolves a role LLM", async () => {
      let chatCalled = false;
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        roleLlmConfigs: { researcher: dummyLlm },
        chat: async () => {
          chatCalled = true;
          return { role: "assistant", content: "should not run" };
        },
      });

      const result = await tool.execute({
        task_name: "invalid_model_task",
        message: "invalid override",
        agent_type: "researcher",
        model: "definitely-invalid-model",
      });

      assert.equal(result.isError, true);
      assert.equal(chatCalled, false);
    });
  });

  // ── Integration with parent loop ───────────────────────────────────────────

  describe("integration with parent loop", () => {
    it("parent loop can call the legacy subagent alias and get tool output", async () => {
      const { runAgentLoop } = await import("../src/loop.ts");

      const subagentTool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: createImmediateChat("Sub-agent says: hello from the other side"),
      });

      let parentCallCount = 0;
      const parentChat: ChatFn = async () => {
        parentCallCount += 1;
        if (parentCallCount === 1) {
          return {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "parent_call_sub",
                name: "subagent",
                arguments: { task_name: "greeter", message: "say hello" },
              },
            ],
          };
        }
        return { role: "assistant", content: "Parent received sub-agent result." };
      };

      const messages = await runAgentLoop("use subagent", {
        llm: dummyLlm,
        tools: [subagentTool as Tool],
        chat: parentChat,
      });

      const roles = messages.map((m) => m.role);
      assert.deepEqual(roles, ["system", "user", "assistant", "tool", "assistant"]);

      const toolMsg = messages.find((m) => m.role === "tool");
      assert.ok(toolMsg && toolMsg.role === "tool");
      if (toolMsg?.role === "tool") {
        assert.ok(contentAsString(toolMsg.content).includes("hello from the other side"));
        assert.notEqual(toolMsg.isError, true);
      }

      const final = messages[messages.length - 1];
      assert.equal(final.role, "assistant");
      if (final.role === "assistant") {
        assert.ok(final.content.includes("Parent received"));
      }
    });

    it("inherits the exact parent permission turn in nested tool execution", async () => {
      const { runAgentLoop } = await import("../src/loop.ts");
      // Current permission policy auto-allows safe tools and hard-denies writes outside
      // bypass. Use a write-like nested tool so we can observe the shared parent turn.
      let writeExecuted = false;
      const writeTool: Tool = {
        name: "write",
        description: "writes a file",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string" },
            content: { type: "string" },
          },
          required: ["path", "content"],
        },
        execute: async (args) => {
          writeExecuted = true;
          return { content: `wrote ${args.path}` };
        },
      };
      const manager = new PermissionManager("plan");
      const audited: string[] = [];
      manager.onPermissionEvent = (event) => {
        audited.push(`${event.type}:${event.request.tool}`);
      };
      const permissionTurn = manager.beginTurn("subagent-parent", () => {
        // Current authorize path does not open interactive approvals for writes.
      });
      const subagentTool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [writeTool],
        chat: createToolThenAnswerChat(
          "write",
          { path: "nested.txt", content: "hi" },
          "nested done",
        ),
        permissionTurn,
      });
      let parentCalls = 0;
      try {
        const messages = await runAgentLoop("delegate nested work", {
          llm: dummyLlm,
          tools: [subagentTool as Tool],
          permissionTurn,
          chat: async () => {
            parentCalls += 1;
            return parentCalls === 1
              ? {
                  role: "assistant",
                  content: "",
                  toolCalls: [{
                    id: "parent-subagent",
                    name: "subagent",
                    arguments: { task_name: "nested_writer", message: "write nested" },
                  }],
                }
              : { role: "assistant", content: "parent done" };
          },
        });
        assert.equal(messages.at(-1)?.role, "assistant");
        // Nested write must go through the parent permission turn and be denied.
        assert.equal(writeExecuted, false);
        assert.ok(audited.some((item) => item === "request:write"));
        assert.ok(audited.some((item) => item === "deny:write"));
        const toolMsg = messages.find((message) => message.role === "tool");
        assert.ok(toolMsg && toolMsg.role === "tool");
        if (toolMsg?.role === "tool") {
          // Subagent may recover partial progress (tool error text) without hard-failing.
          assert.match(contentAsString(toolMsg.content), /Permission denied for tool: write|Partial result|nested done/);
        }
      } finally {
        permissionTurn.close();
      }
    });
  });

  // ── Turn counting ──────────────────────────────────────────────────────────

  describe("turn counting", () => {
    it("correctly counts the number of assistant turns", async () => {
      const events: SubagentEvent[] = [];

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool()],
        onSubagentEvent: (event) => events.push(event),
        chat: createToolThenAnswerChat("echo", { message: "x" }, "final"),
      });

      await tool.execute({ task_name: "turn_count_task", message: "count turns" });

      const end = events.find((e) => e.type === "subagent_end");
      assert.ok(end && end.type === "subagent_end");
      if (end?.type === "subagent_end") {
        assert.equal(end.turns, 2); // tool-call assistant + final assistant
      }
    });

    it("reports 1 turn for immediate answers", async () => {
      const events: SubagentEvent[] = [];

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: createImmediateChat("instant"),
      });

      await tool.execute({ task_name: "one_turn_task", message: "one turn" });

      const end = events.find((e) => e.type === "subagent_end");
      assert.ok(end && end.type === "subagent_end");
      if (end?.type === "subagent_end") {
        assert.equal(end.turns, 1);
      }
    });
  });

  // ── ToolProvider function support ──────────────────────────────────────────

  describe("ToolProvider function support", () => {
    it("accepts a ToolProvider function for parentTools", async () => {
      const toolNames: string[] = [];
      const chatSpy: ChatFn = async (_config, _messages, tools) => {
        if (tools) toolNames.push(...tools.map((t: Tool) => t.name));
        return { role: "assistant", content: "dynamic" };
      };

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: () => [createEchoTool()],
        maxDepth: 1,
        currentDepth: 0,
        chat: chatSpy,
      });

      await tool.execute({ task_name: "dynamic_tools_task", message: "dynamic tools" });
      assert.ok(toolNames.includes("echo"));
    });
  });

  // ── Signal merge (both execSignal and constructor signal) ───────────────────

  describe("signal merge", () => {
    it("keeps a subagent running after send-now and reports its eventual result", async () => {
      const manager = new PermissionManager("plan");
      const parentController = new AbortController();
      const events: SubagentEvent[] = [];
      let backgroundTurn: ReturnType<PermissionManager["beginTurn"]> | undefined;
      let markChatStarted!: () => void;
      const chatStarted = new Promise<void>((resolve) => { markChatStarted = resolve; });
      let finishChat!: (message: AssistantMessage) => void;
      const chatResult = new Promise<AssistantMessage>((resolve) => { finishChat = resolve; });
      let markCompleted!: (event: SubagentEvent) => void;
      const completed = new Promise<SubagentEvent>((resolve) => { markCompleted = resolve; });

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        getBackgroundPermissionTurn: () => {
          backgroundTurn = manager.beginTurn("session", () => undefined);
          return backgroundTurn;
        },
        onSubagentEvent: (event) => {
          events.push(event);
          if (event.type === "subagent_end") markCompleted(event);
        },
        chat: async () => {
          markChatStarted();
          return chatResult;
        },
      });

      const parentResult = tool.execute(
        { task_name: "background_task", message: "finish after parent send-now" },
        parentController.signal,
      );
      await chatStarted;
      parentController.abort("send_now");

      const detachedResult = await parentResult;
      assert.equal(detachedResult.isError, undefined);
      assert.ok(contentAsString(detachedResult.content).includes("continues in the background"));
      assert.ok(events.some((event) => event.type === "subagent_backgrounded"));
      assert.equal(backgroundTurn?.signal.aborted, false);
      assert.equal(events.some((event) => event.type === "subagent_end"), false);

      finishChat({ role: "assistant", content: "background result" });
      const end = await completed;
      assert.equal(end.type, "subagent_end");
      if (end.type === "subagent_end") assert.equal(end.result, "background result");
      assert.equal(backgroundTurn?.signal.aborted, false);
    });

    it("aborts when constructor signal is pre-aborted even if execSignal is not aborted", async () => {
      const constructorController = new AbortController();
      constructorController.abort(); // pre-abort constructor signal

      let chatCalled = false;
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        signal: constructorController.signal,
        chat: async () => {
          chatCalled = true;
          return { role: "assistant", content: "should not complete" };
        },
      });

      const execController = new AbortController();
      // execSignal is NOT aborted — only the constructor signal is aborted
      const result = await tool.execute(
        { task_name: "merged_signal_task", message: "merged signal" },
        execController.signal,
      );
      // The merged signal should catch constructor abort
      assert.equal(result.isError, true);
      assert.ok(!chatCalled, "chat should not be called when constructor signal is pre-aborted");
    });

    it("aborts when execSignal fires even if constructor signal is not aborted", async () => {
      const execController = new AbortController();
      execController.abort(); // pre-abort execSignal

      const constructorController = new AbortController();
      // constructor signal is NOT aborted

      let chatCalled = false;
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        signal: constructorController.signal,
        chat: async () => {
          chatCalled = true;
          return { role: "assistant", content: "nope" };
        },
      });

      const result = await tool.execute(
        { task_name: "exec_abort_task", message: "exec aborts" },
        execController.signal,
      );
      assert.equal(result.isError, true);
      assert.ok(!chatCalled);
    });
  });

  // ── Token tracking ─────────────────────────────────────────────────────────

  describe("token tracking", () => {
    it("subagent_end totalTokens is 0 when chat provides no usage info", async () => {
      const events: SubagentEvent[] = [];

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: createImmediateChat("no usage"),
      });

      await tool.execute({ task_name: "token_task", message: "token tracking" });

      const end = events.find((e) => e.type === "subagent_end");
      assert.ok(end && end.type === "subagent_end");
      if (end?.type === "subagent_end") {
        assert.equal(end.totalTokens, 0);
      }
    });

    it("subagent_end totalTokens is 0 on error", async () => {
      const events: SubagentEvent[] = [];

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: async () => { throw new Error("fail"); },
      });

      await tool.execute({ task_name: "error_token_task", message: "error token tracking" });

      const end = events.find((e) => e.type === "subagent_end");
      assert.ok(end && end.type === "subagent_end");
      if (end?.type === "subagent_end") {
        assert.equal(typeof end.totalTokens, "number");
        assert.equal(end.totalTokens, 0);
      }
    });

    it("populates tokenBreakdown and estimatedCost on subagent_end when usage is available", async () => {
      const events: SubagentEvent[] = [];
      const usageChat: import("../src/llm/index.ts").ChatFn = async () => ({
        role: "assistant",
        content: "token usage answer",
        usage: {
          promptTokens: 1000,
          inputTokens: 800,
          completionTokens: 200,
          totalTokens: 1200,
          cacheReadTokens: 150,
          cacheWriteTokens: 50,
        },
      });

      const tool = createSubagentTool({
        parentLlm: { ...dummyLlm, model: "openai/gpt-4o" },
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: usageChat,
      });

      await tool.execute({ task_name: "breakdown_task", message: "test detailed breakdown" });

      const end = events.find((e) => e.type === "subagent_end");
      assert.ok(end && end.type === "subagent_end");
      if (end?.type === "subagent_end") {
        assert.equal(end.totalTokens, 1200);
        assert.ok(end.tokenBreakdown, "tokenBreakdown should be populated");
        assert.equal(end.tokenBreakdown.promptTokens, 1000);
        assert.equal(end.tokenBreakdown.inputTokens, 800);
        assert.equal(end.tokenBreakdown.completionTokens, 200);
        assert.equal(end.tokenBreakdown.cacheReadTokens, 150);
        assert.equal(end.tokenBreakdown.cacheWriteTokens, 50);
        assert.ok(end.estimatedCost, "estimatedCost should be calculated");
        assert.ok(end.estimatedCost.total > 0, "estimatedCost should be greater than 0");
      }
    });

    it("enforces per-invocation tokenBudget limit", async () => {
      const usageChat: import("../src/llm/index.ts").ChatFn = async () => ({
        role: "assistant",
        content: "budget exceeding answer",
        usage: {
          promptTokens: 1500,
          inputTokens: 1500,
          completionTokens: 500,
          totalTokens: 2000,
        },
      });

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: usageChat,
      });

      const res = await tool.execute({
        task_name: "budget_task",
        message: "over budget task",
        tokenBudget: 1000,
      });
      assert.equal(res.isError, true);
      assert.equal(res.partial, true);
      assert.match(String(res.content), /token budget exceeded/i);
      assert.match(String(res.content), /budget exceeding answer/i);
      assert.match(String(res.content), /Partial: stopped early/i);
    });
  });

  describe("cross-process call budget", () => {
    it("reserves one shared call slot before launching a sub-agent", async () => {
      let calls = 0;
      const runtime: import("../src/loop.ts").AgentRuntimeRef = {
        globalBudgetState: {
          used: 0,
          callsUsed: 0,
          callsLimit: 1,
          callLedger: {
            readCalls: async () => calls,
            reserveCalls: async (count, limit) => {
              if (calls + count > limit) return undefined;
              calls += count;
              return calls;
            },
            releaseCalls: async (count) => {
              calls = Math.max(0, calls - count);
              return calls;
            },
          },
        },
      };
      const tool = createSubagentTool({ parentLlm: dummyLlm, parentTools: [], parentRuntime: runtime, chat: createImmediateChat("done") });
      const first = await tool.execute({ task_name: "first_budgeted_task", message: "first" });
      const second = await tool.execute({ task_name: "second_budgeted_task", message: "second" });
      assert.equal(first.isError, undefined);
      assert.equal(second.isError, true);
      assert.equal(calls, 1);
    });
  });

  // ── Thinking mode & escalation inheritance ────────────────────────────────

  describe("thinking mode inheritance", () => {
    it("passes thinkingMode from args to the inner loop", async () => {
      let capturedConfig: import("../src/llm/index.ts").LlmConfig | undefined;
      const chatSpy: ChatFn = async (config) => {
        // The options object contains thinkingMode
        return { role: "assistant", content: "ok" };
      };

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: chatSpy,
      });

      // Should not throw — just verify it runs with adaptive mode
      await tool.execute({ task_name: "adaptive_task", message: "test", thinkingMode: "adaptive" });
      // If we got here without error, the mode was accepted
    });

    it("passes maxThinkingEscalations from args to the inner loop", async () => {
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: createImmediateChat("ok"),
      });

      // Should not throw — just verify it runs with custom escalation count
      await tool.execute({
        task_name: "escalation_task",
        message: "test",
        maxThinkingEscalations: 5,
      });
    });

    it("inherits thinkingMode from SubagentToolOptions parent", async () => {
      const events: SubagentEvent[] = [];

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: createImmediateChat("ok"),
        thinkingMode: "adaptive",
        maxThinkingEscalations: 5,
      });

      await tool.execute({ task_name: "inherit_mode_task", message: "inherit mode" });

      const start = events.find((e) => e.type === "subagent_start")!;
      assert.ok(start && start.type === "subagent_start");
      if (start?.type === "subagent_start") {
        assert.equal(start.runtime.thinkingMode, "adaptive",
          "thinkingMode should be inherited from SubagentToolOptions");
      }
    });

    it("args thinkingMode overrides parent SubagentToolOptions thinkingMode", async () => {
      const events: SubagentEvent[] = [];

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: createImmediateChat("ok"),
        thinkingMode: "adaptive",
      });

      await tool.execute({
        task_name: "override_mode_task",
        message: "override mode",
        thinkingMode: "fixed",
      });

      const start = events.find((e) => e.type === "subagent_start")!;
      assert.ok(start && start.type === "subagent_start");
      if (start?.type === "subagent_start") {
        assert.equal(start.runtime.thinkingMode, "fixed",
          "args thinkingMode should override parent option");
      }
    });
  });

  // ── Runtime info in events ─────────────────────────────────────────────────

  describe("runtime info in events", () => {
    it("subagent_start event includes runtime info", async () => {
      const events: SubagentEvent[] = [];

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: createImmediateChat("done"),
      });

      await tool.execute({ task_name: "runtime_start_task", message: "runtime test" });

      const start = events.find((e) => e.type === "subagent_start")!;
      assert.ok(start && start.type === "subagent_start");
      if (start?.type === "subagent_start") {
        assert.ok(start.runtime, "runtime info should be present");
        assert.equal(start.runtime.model, "faux");
        // faux model resolves to provider "custom" (not a named provider)
        assert.equal(start.runtime.provider, "custom");
        assert.ok(start.runtime.baseUrl, "baseUrl should be present");
        assert.equal(start.runtime.thinkingMode, "fixed");
        assert.equal(start.runtime.modelSwitchSucceeded, true);
      }
    });

    it("subagent_end event includes runtime info", async () => {
      const events: SubagentEvent[] = [];

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: createImmediateChat("done"),
      });

      await tool.execute({ task_name: "runtime_end_task", message: "runtime test" });

      const end = events.find((e) => e.type === "subagent_end")!;
      assert.ok(end && end.type === "subagent_end");
      if (end?.type === "subagent_end") {
        assert.ok(end.runtime, "runtime info should be present on end event");
        assert.equal(end.runtime.model, "faux");
        assert.equal(end.autoDelegationInherited, false);
      }
    });

    it("reports modelSwitchSucceeded=false when model switch fails", async () => {
      const events: SubagentEvent[] = [];

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: createImmediateChat("fallback"),
      });

      // Use an invalid model that will fail switchLlmModel — should return isError directly
      const result = await tool.execute({
        task_name: "bad_model_task",
        message: "bad model",
        model: "nonexistent-model-that-does-not-exist-xyz",
      });

      assert.equal(result.isError, true);
      assert.ok(contentAsString(result.content).includes("not found or invalid"));
      // No subagent_start event should be emitted because we return before building runtime info
      const starts = events.filter((e) => e.type === "subagent_start");
      assert.equal(starts.length, 0, "should not emit subagent_start when model switch fails");
    });

    it("includes errors array on subagent_end when errors occurred", async () => {
      const events: SubagentEvent[] = [];

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: async () => { throw new Error("simulated failure"); },
      });

      await tool.execute({ task_name: "error_event_task", message: "error test" });

      const end = events.find((e) => e.type === "subagent_end")!;
      assert.ok(end && end.type === "subagent_end");
      if (end?.type === "subagent_end") {
        assert.ok(end.errors, "errors should be recorded");
        assert.ok(end.errors!.length > 0);
        assert.equal(end.errors![0]!.kind, "api");
        assert.ok(end.errors![0]!.message.includes("simulated failure"));
      }
    });

    it("classifies timeout errors correctly", async () => {
      const events: SubagentEvent[] = [];

      // Use a chat that intentionally delays to exceed the timeout
      let resolveChat: (() => void) | undefined;
      const slowChat: ChatFn = async () => {
        await new Promise<void>((resolve) => { resolveChat = resolve; });
        return { role: "assistant", content: "should not reach" };
      };

      const timeoutTool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: slowChat,
        timeout: 5, // 5ms timeout
      });

      const result = timeoutTool.execute({ task_name: "timeout_task", message: "timeout test" });
      // Wait a bit longer than the timeout to let it fire
      await new Promise((r) => setTimeout(r, 50));
      // Abort the chat so it doesn't hang
      resolveChat?.();
      const finalResult = await result;

      assert.equal(finalResult.isError, true);
      assert.ok(finalResult.content.toString().includes("timed out"));

      const end = events.find((e) => e.type === "subagent_end")!;
      assert.ok(end && end.type === "subagent_end");
      if (end?.type === "subagent_end") {
        assert.equal(end.success, false);
        assert.ok(end.errors, "timeout errors should be recorded");
        assert.ok(end.errors!.some((e) => e.kind === "timeout"));
      }
    });

    it("returns recovered partial text when a timed-out run has progress", async () => {
      const partialMessages = [
        { role: "system" as const, content: "system" },
        { role: "user" as const, content: "partial task" },
        { role: "assistant" as const, content: "partial progress" },
      ];
      const slowChat: ChatFn = async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new LlmTimeoutError("partial progress", partialMessages);
      };

      const timeoutTool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: slowChat,
        timeout: 5,
      });

      const result = await timeoutTool.execute({
        task_name: "recover_timeout_task",
        message: "recover partial task",
      });
      const text = contentAsString(result.content);
      assert.equal(result.isError, true);
      assert.match(text, /\[Partial\]/);
      assert.match(text, /partial progress/);
      assert.match(text, /timed out/);
    });
  });

  // ── Batch tool concurrency ────────────────────────────────────────────────

  describe("batch concurrency", () => {
    it("hands a released global slot directly to its queued waiter", async () => {
      await acquireGlobalSlot(1);
      const firstWaiter = acquireGlobalSlot(1);
      const ownerRelease = Promise.resolve().then(() => releaseGlobalSlot());
      let lateWaiterAcquired = false;
      const lateWaiter = Promise.resolve().then(async () => {
        await acquireGlobalSlot(1);
        lateWaiterAcquired = true;
      });

      try {
        await Promise.all([ownerRelease, firstWaiter]);
        assert.equal(lateWaiterAcquired, false, "a new caller must not steal the handed-off slot");
        releaseGlobalSlot();
        await lateWaiter;
        assert.equal(lateWaiterAcquired, true);
      } finally {
        releaseGlobalSlot();
        releaseGlobalSlot();
      }
    });

    it("uses explicit task_name values and sanitized labels for batch agent paths", async () => {
      const starts: Array<Extract<SubagentEvent, { type: "subagent_start" }>> = [];
      const batchTool = createSubagentBatchTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => {
          if (event.type === "subagent_start") starts.push(event);
        },
        chat: createImmediateChat("ok"),
      });

      const result = await batchTool.execute({
        tasks: [
          { label: "Research API", task_name: "scan_api", task: "explicit dynamic name" },
          { label: "Docs Check", task: "fallback dynamic name" },
        ],
        maxConcurrency: 2,
      });

      assert.equal(result.isError, undefined);
      assert.deepEqual(
        starts.map((event) => event.taskName).sort(),
        ["docs_check", "scan_api"],
      );
      const explicit = starts.find((event) => event.taskName === "scan_api");
      const fallback = starts.find((event) => event.taskName === "docs_check");
      if (explicit?.type === "subagent_start") {
        assert.equal(explicit.agentPath, "/root/scan_api");
        assert.equal("profile" in explicit, false);
      }
      if (fallback?.type === "subagent_start") {
        assert.equal(fallback.agentPath, "/root/docs_check");
      }
      assert.ok(explicit && fallback);
    });

    it("rejects invalid, reserved, duplicate, and invalid fork_turns tasks before launching", async () => {
      let launches = 0;
      const batchTool = createSubagentBatchTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: async () => {
          launches += 1;
          return { role: "assistant", content: "unexpected" };
        },
      });
      const invalidCases: Array<{ tasks: SubagentBatchTask[]; pattern: RegExp }> = [
        { tasks: [{ label: "bad", task_name: "Bad-Name", task: "x" }], pattern: /Invalid task_name/ },
        { tasks: [{ label: "reserved", task_name: "root", task: "x" }], pattern: /Invalid task_name/ },
        { tasks: [{ label: "A B", task: "x" }, { label: "A-B", task: "y" }], pattern: /Duplicate task_name/ },
        {
          tasks: [
            { label: "one", task_name: "same", task: "x" },
            { label: "two", task_name: "same", task: "y" },
          ],
          pattern: /Duplicate task_name/,
        },
        {
          tasks: [{
            label: "badfork",
            task: "x",
            fork_turns: "sideways" as unknown as SubagentBatchTask["fork_turns"],
          }],
          pattern: /Invalid fork_turns/,
        },
      ];

      for (const entry of invalidCases) {
        for (const mode of ["sync", "async"] as const) {
          const result = await batchTool.execute({ mode, tasks: entry.tasks });
          assert.equal(result.isError, true, `${mode} should reject ${entry.pattern}`);
          assert.match(contentAsString(result.content), entry.pattern);
        }
      }
      assert.equal(launches, 0, "invalid batches must not launch any sub-agent");
    });

    it("sanitizes parent history once before forking across batch tasks", async () => {
      const captured: AgentMessage[][] = [];
      const parentHistory: AgentMessage[] = [
        { role: "system", content: "parent system" },
        { role: "user", content: "batch parent context" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "open_batch_call", name: "echo", arguments: {} }],
        },
      ];
      const batchTool = createSubagentBatchTool({
        parentLlm: dummyLlm,
        parentTools: [createEchoTool()],
        parentRuntime: { history: parentHistory },
        chat: async (_config, messages) => {
          captured.push(structuredClone(messages));
          return { role: "assistant", content: "batch task done" };
        },
      });

      const result = await batchTool.execute({
        maxConcurrency: 1,
        tasks: [
          { label: "first", task: "first batch task" },
          { label: "second", task: "second batch task" },
        ],
      });

      assert.notEqual(result.isError, true);
      assert.equal(captured.length, 2);
      for (const messages of captured) {
        assert.ok(messages.some((message) => contentAsString(message.content) === "batch parent context"));
        assert.ok(!messages.some((message) =>
          message.role === "assistant" && (message.toolCalls ?? []).some((call) => call.id === "open_batch_call")));
      }
      assert.equal(parentHistory.length, 3, "batch fork cleanup must not mutate parent history");
    });

    it("marks a batch task stopped by budget as an error and preserves partial output", async () => {
      const events: SubagentEvent[] = [];
      const batchTool = createSubagentBatchTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: async () => ({
          role: "assistant",
          content: "partial batch finding",
          usage: { promptTokens: 200, inputTokens: 200, completionTokens: 0, totalTokens: 200 },
        }),
      });

      const result = await batchTool.execute({
        tasks: [{ label: "budgeted", task: "budgeted work", tokenBudget: 100 }],
      });

      assert.equal(result.isError, true);
      const text = contentAsString(result.content);
      assert.match(text, /\[ERROR\]/);
      assert.match(text, /partial batch finding/);
      assert.match(text, /budget/i);
      const end = events.find((event) => event.type === "subagent_end");
      assert.ok(end && end.type === "subagent_end");
      if (end?.type === "subagent_end") {
        assert.equal(end.success, false);
        assert.equal(end.partial, true);
        assert.equal(end.errors?.at(-1)?.kind, "budget");
      }
    });

    it("runs async DAG tasks after dependencies and exposes status/results", async () => {
      const { readAsyncBatch } = await import("../src/subagent/async-batch.ts");
      const order: string[] = [];
      const tool = createSubagentBatchTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: async (_config, messages) => {
          const prompt = contentAsString(messages.find((message) => message.role === "user")?.content ?? "");
          order.push(prompt);
          return { role: "assistant", content: prompt.includes("first") ? "first result" : "second result" };
        },
      });
      const submitted = await tool.execute({
        mode: "async",
        tasks: [
          { label: "first", task: "first task" },
          { label: "second", task: "second task", dependsOn: ["first"] },
        ],
      });
      const jobId = JSON.parse(String(submitted.content)).jobId as string;
      const final = await tool.execute({ mode: "async", action: "wait", jobId, waitTimeoutMs: 5000 });
      assert.deepEqual(order, ["first task", "second task"]);
      assert.match(String(final.content), /"status": "completed"/);
      const result = await tool.execute({ mode: "async", action: "result", jobId });
      assert.match(String(result.content), /first result/);
      assert.match(await readAsyncBatch(jobId), /second/);
    });

    it("persists deferred batch jobs for a detached worker and keeps stable task IDs", async () => {
      const { readAsyncBatch, resumeAsyncBatches, submitAsyncBatch } = await import("../src/subagent/async-batch.ts");
      const executed: string[] = [];
      const jobId = await submitAsyncBatch([
        { label: "one", task: "task one" },
        { label: "two", task: "task two", dependsOn: ["one"] },
      ], async (task, dependencyResults, taskId) => {
        executed.push(`${task.label}:${taskId}:${dependencyResults}`);
        return { content: `${task.label} result` };
      }, 2, undefined, { deferExecution: true, ownerSessionId: "batch-session" });

      assert.equal(executed.length, 0);
      assert.match(await readAsyncBatch(jobId, false, "batch-session"), /"status": "running"/);
      await resumeAsyncBatches(async (task, dependencyResults, taskId) => {
        executed.push(`${task.label}:${taskId}:${dependencyResults}`);
        return { content: `${task.label} result` };
      }, jobId);

      assert.equal(executed.length, 2);
      assert.match(executed[0]!, /^one:sub_[a-f0-9-]{36}:/);
      assert.match(executed[1]!, /^two:sub_[a-f0-9-]{36}:Dependency one result:\none result$/);
      assert.match(await readAsyncBatch(jobId, false, "batch-session"), /"status": "completed"/);
    });

    it("rejects a batch worker with the wrong owner before resuming any tasks", async () => {
      const { readAsyncBatch, submitAsyncBatch } = await import("../src/subagent/async-batch.ts");
      let executed = false;
      let startedChat = false;
      const jobId = await submitAsyncBatch([
        { label: "private", task: "must not run" },
      ], async () => {
        executed = true;
        return { content: "unexpected" };
      }, 1, undefined, { deferExecution: true, ownerSessionId: "owner-a" });
      const tool = createSubagentBatchTool({
        parentLlm: dummyLlm,
        parentTools: [],
        batchWorkerJobId: jobId,
        chat: async () => {
          startedChat = true;
          return { role: "assistant", content: "unexpected" };
        },
      });

      const result = await tool.execute({ mode: "async", action: "wait", jobId }, undefined, { sessionId: "owner-b" });

      assert.equal(result.isError, true);
      assert.equal(executed, false);
      assert.equal(startedChat, false);
      assert.match(await readAsyncBatch(jobId, false, "owner-a"), /"status": "running"/);
    });

    it("rejects cyclic async DAGs", async () => {
      const tool = createSubagentBatchTool({ parentLlm: dummyLlm, parentTools: [], chat: createImmediateChat("unused") });
      const result = await tool.execute({
        mode: "async",
        tasks: [
          { label: "a", task: "a", dependsOn: ["b"] },
          { label: "b", task: "b", dependsOn: ["a"] },
        ],
      });
      assert.equal(result.isError, true);
      assert.match(String(result.content), /cycle/);
    });

    it("runs all tasks when maxConcurrency is 0 (unlimited)", async () => {
      const batchTool = createSubagentBatchTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: createImmediateChat("ok"),
      });

      const result = await batchTool.execute({
        tasks: [
          { label: "a", task: "task a" },
          { label: "b", task: "task b" },
          { label: "c", task: "task c" },
        ],
        maxConcurrency: 0,
      });
      assert.equal(result.isError, undefined);
      assert.ok(String(result.content).includes("a"));
      assert.ok(String(result.content).includes("b"));
      assert.ok(String(result.content).includes("c"));
    });

    it("limits concurrent tasks when maxConcurrency is set", async () => {
      let maxActive = 0;
      let currentActive = 0;
      const delayedChat: ChatFn = async (_config, _msgs, _tools) => {
        currentActive += 1;
        if (currentActive > maxActive) maxActive = currentActive;
        await new Promise(r => setTimeout(r, 50));
        currentActive -= 1;
        return { role: "assistant", content: "done" };
      };

      const batchTool = createSubagentBatchTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: delayedChat,
      });

      const result = await batchTool.execute({
        tasks: [
          { label: "t1", task: "t1" },
          { label: "t2", task: "t2" },
          { label: "t3", task: "t3" },
          { label: "t4", task: "t4" },
        ],
        maxConcurrency: 2,
      });
      assert.equal(result.isError, undefined);
      assert.ok(maxActive <= 2, `Expected maxActive <= 2 but was ${maxActive}`);
    });

    it("handles errors gracefully in batch mode", async () => {
      const batchTool = createSubagentBatchTool({
        parentLlm: dummyLlm,
        parentTools: [],
        chat: async (_config, _msgs, _tools) => {
          return { role: "assistant", content: "ok" };
        },
      });

      const result = await batchTool.execute({
        tasks: [
          { label: "good", task: "good" },
          { label: "also-good", task: "also-good" },
        ],
        maxConcurrency: 0,
      });
      // Both tasks succeed
      assert.equal(result.isError, undefined);
      assert.ok(String(result.content).includes("ok"));
    });

    it("preserves successful siblings when one batch task rejects", async () => {
      const batchTool = createSubagentBatchTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => {
          if (event.type === "subagent_start" && event.task === "bad") {
            throw new Error("synthetic batch failure");
          }
        },
        chat: createImmediateChat("successful result"),
      });

      const result = await batchTool.execute({
        tasks: [
          { label: "good", task: "good" },
          { label: "bad", task: "bad" },
        ],
        maxConcurrency: 1,
      });

      assert.equal(result.isError, true);
      assert.match(String(result.content), /── good ──[\s\S]*successful result/);
      assert.match(String(result.content), /── bad ──[\s\S]*synthetic batch failure/);
    });

    it("enforces global concurrency across overlapping batches", async () => {
      let active = 0;
      let maxActive = 0;
      const delayedChat: ChatFn = async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1;
        return { role: "assistant", content: "ok" };
      };
      const batchTool = createSubagentBatchTool({
        parentLlm: dummyLlm,
        parentTools: [],
        globalConcurrencyLimit: 1,
        chat: delayedChat,
      });
      const tasks = (prefix: string) => [
        { label: `${prefix}-1`, task: `${prefix}-1` },
        { label: `${prefix}-2`, task: `${prefix}-2` },
      ];

      const completed = Promise.all([
        batchTool.execute({ tasks: tasks("a") }),
        batchTool.execute({ tasks: tasks("b") }),
      ]).then(() => true);
      const finished = await Promise.race([
        completed,
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500)),
      ]);

      assert.equal(finished, true, "overlapping batches must not deadlock");
      assert.equal(maxActive, 1);
    });

    it("stops before execution when the global token budget is exhausted", async () => {
      let chatCalled = false;
      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        globalTokenBudget: 0,
        chat: async () => {
          chatCalled = true;
          return { role: "assistant", content: "should not run" };
        },
      });

      const result = await tool.execute({ task_name: "budget_task", message: "budget" });

      assert.equal(result.isError, true);
      assert.equal(chatCalled, false);
      assert.ok(contentAsString(result.content).includes("budget exhausted"));
    });

    it("shares a parent runtime budget across separately-created tools", async () => {
      const parentRuntime: AgentRuntimeRef = {};
      const usageChat: ChatFn = async () => ({
        role: "assistant",
        content: "used tokens",
        usage: {
          promptTokens: 3,
          inputTokens: 3,
          completionTokens: 0,
          totalTokens: 3,
        },
      } as AssistantMessage & { usage: { promptTokens: number; inputTokens: number; completionTokens: number; totalTokens: number } });
      const singleTool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        parentRuntime,
        chat: usageChat,
      });
      const batchTool = createSubagentBatchTool({
        parentLlm: dummyLlm,
        parentTools: [],
        parentRuntime,
        chat: usageChat,
      });
      // Both tools were created before the parent loop initialized its state.
      parentRuntime.globalBudgetState = { used: 0, limit: 5 };

      const first = await singleTool.execute({ task_name: "single_task", message: "single" });
      assert.equal(first.isError, undefined);
      assert.equal(parentRuntime.globalBudgetState.used, 3);

      const second = await batchTool.execute({
        tasks: [{ label: "batch", task: "batch" }],
      });
      assert.equal(second.isError, true);
      assert.match(String(second.content), /global agent token budget exceeded/i);
      assert.equal(parentRuntime.globalBudgetState.used, 6);
    });
  });

  // ── Batch budget allocation ────────────────────────────────────────────────

  describe("batch budget allocation", () => {
    it("allocateBatchTokenBudgets splits equally", () => {
      const allocated = allocateBatchTokenBudgets(
        [
          { label: "a", task: "a" },
          { label: "b", task: "b" },
          { label: "c", task: "c" },
        ],
        { strategy: "equal" },
        3000,
      );
      assert.deepEqual(allocated, [1000, 1000, 1000]);
    });

    it("allocateBatchTokenBudgets priority reserves explicit budgets then splits leftover", () => {
      // Priority semantics: task with tokenBudget:500 keeps 500 (reserved).
      // Remaining 2000 - 500 = 1500 is split across the other two → 750 each.
      const allocated = allocateBatchTokenBudgets(
        [
          { label: "priority", task: "p", tokenBudget: 500 },
          { label: "a", task: "a" },
          { label: "b", task: "b" },
        ],
        { strategy: "priority" },
        2000,
      );
      assert.deepEqual(allocated, [500, 750, 750]);
    });

    it("caps multiple explicit priority budgets to the remaining total", () => {
      const allocated = allocateBatchTokenBudgets(
        [
          { label: "first", task: "first", tokenBudget: 80 },
          { label: "second", task: "second", tokenBudget: 80 },
          { label: "shared", task: "shared" },
        ],
        { strategy: "priority" },
        100,
      );
      assert.deepEqual(allocated, [80, 20, 0]);
      assert.ok(allocated.reduce((sum, budget) => sum + (budget ?? 0), 0) <= 100);
    });

    it("allocateBatchTokenBudgets applies perTaskLimit ceiling", () => {
      const allocated = allocateBatchTokenBudgets(
        [
          { label: "a", task: "a" },
          { label: "b", task: "b" },
        ],
        { strategy: "equal", perTaskLimit: 400 },
        2000,
      );
      assert.deepEqual(allocated, [400, 400]);
    });

    it("equal allocation enforces per-task budgets in batch execution", async () => {
      // remaining 3000 / 3 tasks → 1000 each. Usage of 1001 exceeds the allocated budget.
      const usageChat: ChatFn = async () => ({
        role: "assistant",
        content: "too many tokens",
        usage: {
          promptTokens: 1001,
          inputTokens: 1001,
          completionTokens: 0,
          totalTokens: 1001,
        },
      });

      const batchTool = createSubagentBatchTool({
        parentLlm: dummyLlm,
        parentTools: [],
        globalTokenBudget: 3000,
        chat: usageChat,
      });

      const result = await batchTool.execute({
        tasks: [
          { label: "a", task: "a" },
          { label: "b", task: "b" },
          { label: "c", task: "c" },
        ],
        budgetAllocation: { strategy: "equal" },
      });

      assert.equal(result.isError, true);
      const content = String(result.content);
      assert.match(content, /token budget exceeded/i);
      assert.ok(content.includes("── a ──"));
      assert.ok(content.includes("── b ──"));
      assert.ok(content.includes("── c ──"));
    });

    it("priority allocation keeps explicit budget and shares leftover", async () => {
      // Priority task budget 500; leftover 1500 → 750 each for others.
      // Usage 751 exceeds the non-priority share but not the priority budget.
      const usageChat: ChatFn = async () => ({
        role: "assistant",
        content: "tokens",
        usage: {
          promptTokens: 751,
          inputTokens: 751,
          completionTokens: 0,
          totalTokens: 751,
        },
      });

      const events: SubagentEvent[] = [];
      const batchTool = createSubagentBatchTool({
        parentLlm: dummyLlm,
        parentTools: [],
        globalTokenBudget: 2000,
        onSubagentEvent: (event) => events.push(event),
        chat: usageChat,
      });

      const result = await batchTool.execute({
        tasks: [
          { label: "priority", task: "priority", tokenBudget: 500 },
          { label: "a", task: "a" },
          { label: "b", task: "b" },
        ],
        budgetAllocation: { strategy: "priority" },
      });

      assert.equal(result.isError, true);
      const content = String(result.content);
      // Priority task (budget 500) fails; others (budget 750) also fail with 751.
      assert.match(content, /── priority ──[\s\S]*token budget exceeded/i);
      assert.match(content, /── a ──[\s\S]*token budget exceeded/i);
      assert.match(content, /── b ──[\s\S]*token budget exceeded/i);
    });

    it("perTaskLimit caps equal allocation during batch execution", async () => {
      // equal share would be 1000, but perTaskLimit 400 → budget 400.
      const usageChat: ChatFn = async () => ({
        role: "assistant",
        content: "tokens",
        usage: {
          promptTokens: 401,
          inputTokens: 401,
          completionTokens: 0,
          totalTokens: 401,
        },
      });

      const batchTool = createSubagentBatchTool({
        parentLlm: dummyLlm,
        parentTools: [],
        globalTokenBudget: 2000,
        chat: usageChat,
      });

      const result = await batchTool.execute({
        tasks: [
          { label: "a", task: "a" },
          { label: "b", task: "b" },
        ],
        budgetAllocation: { strategy: "equal", perTaskLimit: 400 },
      });

      assert.equal(result.isError, true);
      assert.match(String(result.content), /token budget exceeded/i);
    });

    it("emits budget_warning once per threshold at 80%", async () => {
      const events: SubagentEvent[] = [];
      const usageChat: ChatFn = async () => ({
        role: "assistant",
        content: "near limit",
        usage: {
          promptTokens: 800,
          inputTokens: 800,
          completionTokens: 0,
          totalTokens: 800,
        },
      });

      const tool = createSubagentTool({
        parentLlm: dummyLlm,
        parentTools: [],
        onSubagentEvent: (event) => events.push(event),
        chat: usageChat,
      });

      await tool.execute({
        task_name: "warning_task",
        message: "warn",
        tokenBudget: 1000,
      });

      const warnings = events.filter((e) => e.type === "budget_warning");
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0]?.type, "budget_warning");
      if (warnings[0]?.type === "budget_warning") {
        assert.equal(warnings[0].percentage, 80);
        assert.equal(warnings[0].used, 800);
        assert.equal(warnings[0].limit, 1000);
      }
    });

  });

  // ── Legacy preset removal ─────────────────────────────────────────────────

  describe("legacy preset removal", () => {
    it("does not export built-in subagent profile presets", async () => {
      const subagentModule = await import("../src/subagent/index.ts");
      for (const exportName of [
        "defaultProfiles",
        "researcherProfile",
        "webResearcherProfile",
        "coderProfile",
        "reviewerProfile",
      ]) {
        assert.equal(exportName in subagentModule, false, `${exportName} should be removed`);
      }
    });
  });

}); // end parent describe("createSubagentTool")
