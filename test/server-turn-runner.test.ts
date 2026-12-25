import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeLlmConfig } from "../src/llm/index.ts";
import { RunStoppedError, type AgentRuntimeRef, type LoopEvent } from "../src/loop.ts";
import { PermissionManager } from "../src/permissions.ts";
import { runServerAgentTurn } from "../src/server/turn-runner.ts";
import type { Tool } from "../src/tools/types.ts";
import type { AgentMessage, AssistantMessage } from "../src/types.ts";
import type { WebRunState } from "../src/session-store.ts";

const llm = makeLlmConfig({ apiKey: "test", baseUrl: "http://localhost/v1", model: "faux" });
const read: Tool = {
  name: "read", description: "Read a test value", parameters: { type: "object", properties: {} },
  execute: async () => ({ content: "read result" }),
};
const toolReply = (id: string): AssistantMessage => ({
  role: "assistant", content: "", toolCalls: [{ id, name: "read", arguments: {} }],
});

describe("server turn lifecycle", () => {
  it("saves tool results before continuing and keeps the active model", async () => {
    const snapshots: AgentMessage[][] = [];
    const runStates: WebRunState[] = [];
    const events: LoopEvent[] = [];
    let calls = 0;
    let executions = 0;
    const result = await runServerAgentTurn([], "read the value", {
      loop: {
        llm,
        tools: [{ ...read, execute: async () => { executions++; return { content: "read result" }; } }],
        chat: async (config, messages) => {
          calls++;
          if (calls === 1) return toolReply("read-1");
          assert.equal(config.model, "switched-faux");
          assert.ok(snapshots.length >= 1);
          assert.equal(messages.filter((message) => message.role === "tool").length, 1);
          return { role: "assistant", content: "finished" };
        },
        prepareNextTurn: () => ({ llm: { ...llm, model: "switched-faux" } }),
        onEvent: (event) => events.push(event),
      },
      persistCheckpoint: async (messages, state) => {
        snapshots.push(structuredClone(messages));
        runStates.push(structuredClone(state));
      },
    });
    assert.equal(calls, 2);
    assert.equal(executions, 1);
    assert.equal(result.at(-1)?.content, "finished");
    assert.equal(runStates.at(-1)?.status, "completed");
    assert.ok(snapshots.some((messages) => messages.some((message) => message.role === "tool")));
    assert.equal(events.some((event) => event.type === "error"), false);
    assert.equal(events.filter((event) => event.type === "done").length, 1);
  });

  it("only announces a budget stop after saving progress", async () => {
    let calls = 0;
    let snapshot: AgentMessage[] = [];
    let lastState: WebRunState | undefined;
    const events: LoopEvent[] = [];
    await assert.rejects(runServerAgentTurn([], "keep reading", {
      loop: {
        llm, tools: [read],
        chat: async () => toolReply(`read-${++calls}`),
        onEvent: (event) => {
          if (event.type === "run_stopped") assert.deepEqual(snapshot, event.messages);
          events.push(event);
        },
      },
      runPolicy: { toolCallBudget: 2 },
      persistCheckpoint: async (messages, state) => {
        snapshot = structuredClone(messages);
        lastState = structuredClone(state);
      },
    }), (error: unknown) => {
      assert.ok(error instanceof RunStoppedError);
      assert.equal(error.stopReason, "budget_exhausted");
      assert.match(error.message, /Run budget exhausted/);
      assert.equal(error.messages.filter((message) => message.role === "tool").length, 2);
      return true;
    });
    assert.equal(calls, 2);
    assert.equal(events.filter((event) => event.type === "run_stopped").length, 1);
    assert.equal(events.some((event) => event.type === "done" || event.type === "error"), false);
    assert.equal(snapshot.at(-1)?.role, "tool");
    assert.equal(lastState?.status, "paused");
    assert.equal(lastState?.reason, "budget_exhausted");
  });

  it("does not repeat automatic preflight delegation across later turns", async () => {
    let delegations = 0;
    let calls = 0;
    const subagent: Tool = {
      name: "subagent", description: "Collect a preflight summary",
      parameters: {
        type: "object",
        properties: { task_name: { type: "string" }, message: { type: "string" } },
        required: ["task_name", "message"],
      },
      execute: async () => { delegations++; return { content: "preflight summary" }; },
    };
    const result = await runServerAgentTurn([], "Analyze the code and delegate research", {
      loop: {
        llm, tools: [subagent, read],
        autoSubagent: { enabled: true, minScore: 0 },
        chat: async () => ++calls === 1
          ? toolReply("read-1")
          : { role: "assistant", content: "finished using preflight summary" },
      },
      persistCheckpoint: async () => {},
    });
    assert.equal(delegations, 1);
    assert.equal(calls, 2);
    assert.equal(result.at(-1)?.content, "finished using preflight summary");
  });

  it("stops when the shared token budget is exceeded and preserves completed tools", async () => {
    const runtimeRef: AgentRuntimeRef = {};
    let calls = 0;
    let snapshot: AgentMessage[] = [];
    const states: WebRunState[] = [];
    const events: LoopEvent[] = [];
    await assert.rejects(runServerAgentTurn([], "read values", {
      loop: {
        llm, runtimeRef, globalTokenBudget: 2,
        tools: [read],
        chat: async () => ({
          ...toolReply(`read-${++calls}`),
          usage: { promptTokens: 0, inputTokens: 0, completionTokens: 1, totalTokens: 1 },
        }),
        onEvent: (event) => events.push(event),
      },
      persistCheckpoint: async (messages, state) => {
        snapshot = structuredClone(messages);
        states.push(structuredClone(state));
      },
    }), (error: unknown) => {
      assert.ok(error instanceof RunStoppedError);
      assert.equal(error.stopReason, "budget_exhausted");
      assert.match(error.message, /Global agent token budget exhausted/);
      return true;
    });
    assert.equal(calls, 2);
    assert.equal(runtimeRef.globalBudgetState?.used, 2);
    assert.equal(snapshot.filter((message) => message.role === "tool").length, 2);
    assert.equal(states.at(-1)?.status, "paused");
    assert.equal(states.at(-1)?.reason, "budget_exhausted");
    assert.equal(events.some((event) => event.type === "done"), false);
    assert.equal(events.filter((event) => event.type === "run_stopped").length, 1);
  });

  it("maps an afterTurn hook stop to a paused hook_stopped checkpoint without done", async () => {
    const events: LoopEvent[] = [];
    const states: WebRunState[] = [];
    await assert.rejects(runServerAgentTurn([], "answer then stop", {
      loop: {
        llm,
        tools: [],
        skills: [{
          name: "stop-after-turn",
          description: "stop after the final answer",
          hooks: {
            afterTurn: () => ({ stop: true, reason: "policy complete" }),
          },
        }],
        chat: async () => ({ role: "assistant", content: "final answer" }),
        onEvent: (event) => events.push(event),
      },
      persistCheckpoint: async (_messages, state) => {
        states.push(structuredClone(state));
      },
    }), (error: unknown) => {
      assert.ok(error instanceof RunStoppedError);
      assert.equal(error.stopReason, "hook_stopped");
      assert.equal(error.message, "policy complete");
      return true;
    });

    assert.equal(states.at(-1)?.status, "paused");
    assert.equal(states.at(-1)?.reason, "hook_stopped");
    assert.equal(states.some((state) => state.status === "completed"), false);
    assert.equal(events.some((event) => event.type === "done"), false);
    assert.ok(events.some((event) => event.type === "run_stopped" && event.stopReason === "hook_stopped"));
  });

  it("honors permission changes during checkpointing without another model call", async () => {
    const manager = new PermissionManager("plan");
    const permissionTurn = manager.beginTurn("session", () => {});
    const events: LoopEvent[] = [];
    let lastState: WebRunState | undefined;
    let calls = 0;
    try {
      const messages = await runServerAgentTurn([], "read values", {
        loop: {
          llm, tools: [read], permissionTurn,
          chat: async () => toolReply(`read-${++calls}`),
          onEvent: (event) => events.push(event),
        },
        persistCheckpoint: async (_messages, state) => {
          lastState = structuredClone(state);
          manager.setMode("bypass");
        },
      });
      assert.equal(calls, 1);
      assert.equal(messages.at(-1)?.role, "tool");
      assert.ok(events.some((event) => event.type === "aborted" && event.reason === "permission_mode_changed"));
      assert.equal(lastState?.status, "interrupted");
      assert.equal(events.some((event) => event.type === "done"), false);
    } finally {
      permissionTurn.close();
    }
  });

  it("preserves earlier tool results if a later model call fails", async () => {
    let calls = 0;
    let snapshot: AgentMessage[] = [];
    let finalState: WebRunState | undefined;
    await assert.rejects(runServerAgentTurn([], "read values", {
      loop: {
        llm, tools: [read],
        chat: async () => {
          if (++calls === 1) return toolReply("read-1");
          throw new Error("provider failed");
        },
      },
      persistCheckpoint: async (messages, state) => {
        snapshot = structuredClone(messages);
        finalState = structuredClone(state);
      },
    }), /provider failed/);
    assert.equal(calls, 2);
    assert.equal(snapshot.filter((message) => message.role === "tool").length, 1);
    assert.equal(finalState?.status, "failed");
  });

  it("does not continue or claim progress is saved when persistence fails", async () => {
    let calls = 0;
    const events: LoopEvent[] = [];
    await assert.rejects(runServerAgentTurn([], "read values", {
      loop: {
        llm, tools: [read],
        chat: async () => toolReply(`read-${++calls}`),
        onEvent: (event) => events.push(event),
      },
      persistCheckpoint: async () => { throw new Error("disk full"); },
    }), /disk full/);
    assert.equal(calls, 1);
    assert.equal(events.some((event) => event.type === "done" || event.type === "run_stopped"), false);
  });

  it("does not announce successful completion before its history is saved", async () => {
    const events: LoopEvent[] = [];
    await assert.rejects(runServerAgentTurn([], "answer directly", {
      loop: {
        llm, tools: [], chat: async () => ({ role: "assistant", content: "answer" }),
        onEvent: (event) => events.push(event),
      },
      persistCheckpoint: async () => { throw new Error("disk full"); },
    }), /disk full/);
    assert.equal(events.some((event) => event.type === "done"), false);
  });

  it("persists cancellation without calling the model", async () => {
    const controller = new AbortController();
    controller.abort();
    const events: LoopEvent[] = [];
    const states: WebRunState[] = [];
    let calls = 0;
    const result = await runServerAgentTurn([], "cancel", {
      loop: {
        llm,
        tools: [read],
        signal: controller.signal,
        chat: async () => { calls++; return { role: "assistant", content: "unexpected" }; },
        onEvent: (event) => events.push(event),
      },
      persistCheckpoint: async (_messages, state) => { states.push(structuredClone(state)); },
    });
    assert.equal(calls, 0);
    assert.equal(result.length, 1);
    assert.equal(result[0]?.role, "user");
    assert.equal(states.at(-1)?.status, "interrupted");
    assert.equal(states.at(-1)?.reason, "user_stop");
    assert.equal(events.filter((event) => event.type === "aborted").length, 1);
    assert.equal(events.some((event) => event.type === "done"), false);
  });
});
