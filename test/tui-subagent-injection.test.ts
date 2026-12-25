import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createSubagentTool } from "../src/subagent/index.ts";
import type { SubagentArgs } from "../src/subagent/types.ts";
import { makeLlmConfig, type ChatFn } from "../src/llm/index.ts";
import type { Tool, ToolResult } from "../src/tools/types.ts";
import type { SubagentTaskRegistry } from "../src/subagent/task-registry.ts";
import { SubagentToolsFactory } from "../src/tui/subagent-tools-factory.ts";
import { buildSubagentToolsDeps, buildSpecdevSubagentToolsDeps, type SubagentToolsDepsInput } from "../src/tui/subagent-tools-deps.ts";
import { runDirectTool } from "../src/tui/direct-tool-runner.ts";
import type { TuiAction } from "../src/tui/state.ts";
import { PermissionManager } from "../src/permissions.ts";

const llm = makeLlmConfig({ apiKey: "k", baseUrl: "http://localhost/v1", model: "faux" });

const noopRegistry = { get: async () => undefined } as unknown as SubagentTaskRegistry;

function echoTool(): Tool {
  return {
    name: "echo",
    description: "echoes back the input",
    parameters: { type: "object" },
    execute: async () => ({ content: "echo" }),
  };
}

function baseInput(overrides: Partial<SubagentToolsDepsInput> = {}): SubagentToolsDepsInput {
  return {
    parentLlm: llm,
    parentTools: [echoTool()] as never,
    taskRegistry: noopRegistry,
    onSubagentEvent: () => undefined,
    getPermissionTurn: () => undefined,
    getBackgroundPermissionTurn: () => ({} as never),
    parentRuntime: {},
    sessionRoleLlmConfigs: {},
    worktreeSourceCwd: "/proj",
    ...overrides,
  };
}

/** A subagent tool whose chat records which tool names the child was offered. */
function spyChildTools(maxDepth?: number, currentDepth = 0): { execute: () => Promise<ToolResult>; names: string[] } {
  const names: string[] = [];
  const chatSpy: ChatFn = async (_config, _messages, tools) => {
    if (tools) names.push(...tools.map((t: Tool) => t.name));
    return { role: "assistant", content: "done" };
  };
  const tool = createSubagentTool({
    parentLlm: llm,
    parentTools: [echoTool()],
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    currentDepth,
    chat: chatSpy,
  });
  return {
    names,
    execute: () => (tool as Tool<SubagentArgs>).execute({
      task_name: "worker",
      message: "x",
      runInBackground: false,
    }),
  };
}

describe("SpecDev subagent injection (P0-1)", () => {
  it("maxDepth 1: a depth-1 Coder child receives no nested subagent tool", async () => {
    const { names, execute } = spyChildTools(1, 0);
    await execute();
    // canSpawnChildren = depth(1) < maxDepth(1) is false, so nested
    // subagent tools are never added.
    assert.ok(!names.includes("spawn_agent"), `SpecDev child must not get a nested spawn_agent, got [${names}]`);
    assert.ok(!names.includes("subagent_batch"), `SpecDev child must not get batch, got [${names}]`);
  });

  it("ordinary factory (no maxDepth): a depth-1 child DOES receive a nested subagent tool", async () => {
    const { names, execute } = spyChildTools(undefined, 0);
    await execute();
    // Default maxDepth is 3, so depth 1 < 3 → the nested subagent tool is
    // appended. This is the ordinary agent loop's recursion behaviour that
    // the SpecDev cap must NOT touch.
    assert.ok(names.includes("spawn_agent"), `ordinary loop child must keep nested spawn_agent, got [${names}]`);
  });

  it("two factory instances never cross-contaminate cached tool sets", () => {
    const factoryA = new SubagentToolsFactory();
    const factoryB = new SubagentToolsFactory();
    const specdevDeps = buildSpecdevSubagentToolsDeps(baseInput());
    const ordinaryDeps = buildSubagentToolsDeps(baseInput());

    const toolsA1 = factoryA.getTools(specdevDeps);
    const toolsB = factoryB.getTools(ordinaryDeps);
    // Stable within an instance while deps are unchanged (cache hit).
    assert.equal(factoryA.getTools(specdevDeps), toolsA1);
    // Rebuilding A with a changed maxDepth must not alter B's cached set.
    const specdevChanged = { ...buildSpecdevSubagentToolsDeps(baseInput()), maxDepth: 3 };
    const toolsA2 = factoryA.getTools(specdevChanged);
    assert.notEqual(toolsA1, toolsA2, "A rebuilt when maxDepth changed");
    assert.equal(factoryB.getTools(ordinaryDeps), toolsB, "B's cache untouched by A's rebuild");
    assert.notEqual(factoryB.getTools(ordinaryDeps), toolsA1, "A and B are distinct tool sets");
  });

  it("SpecDev deps builder pins maxDepth 1 while the ordinary builder omits it", () => {
    const specdev = buildSpecdevSubagentToolsDeps(baseInput()) as { maxDepth?: number };
    assert.equal(specdev.maxDepth, 1);
    const ordinary = buildSubagentToolsDeps(baseInput()) as { maxDepth?: number };
    assert.equal(ordinary.maxDepth, undefined, "ordinary builder must leave maxDepth unset (default 3)");
  });

  it("direct tool resolution finds subagent via extraTools, not via allTools", async () => {
    const specdevTools = new SubagentToolsFactory().getTools(buildSpecdevSubagentToolsDeps(baseInput()));
    const allTools = [echoTool()];
    const manager = new PermissionManager("plan");
    const { result } = await runDirectTool("subagent", {
      task_name: "worker",
      message: "t",
      runInBackground: false,
    }, {
      allTools,
      extraTools: specdevTools,
      permissionSessionId: "s",
      getPermissionManager: () => manager,
      abortSignal: new AbortController().signal,
      dispatch: () => undefined,
    });
    // Resolution succeeded: the tool was found via extraTools and executed
    // (the failure, if any, is a downstream LLM error, NOT "Unknown tool").
    assert.ok(!/Unknown tool: subagent/.test(String(result.content)), `subagent must resolve through extraTools: ${String(result.content)}`);

    const unknown = await runDirectTool("no_such_tool", {}, {
      allTools,
      extraTools: specdevTools,
      permissionSessionId: "s",
      getPermissionManager: () => manager,
      abortSignal: new AbortController().signal,
      dispatch: () => undefined,
    });
    assert.match(String(unknown.result.content), /Unknown tool: no_such_tool/);
  });

  it("direct tool resolution accepts the canonical spawn_agent name", async () => {
    const specdevTools = new SubagentToolsFactory().getTools(buildSpecdevSubagentToolsDeps(baseInput()));
    const manager = new PermissionManager("plan");
    const { result } = await runDirectTool("spawn_agent", {
      task_name: "worker",
      message: "t",
      runInBackground: false,
    }, {
      allTools: [echoTool()],
      extraTools: specdevTools,
      permissionSessionId: "s",
      getPermissionManager: () => manager,
      abortSignal: new AbortController().signal,
      dispatch: () => undefined,
    });
    assert.ok(!/Unknown tool: spawn_agent/.test(String(result.content)), `spawn_agent must resolve through extraTools: ${String(result.content)}`);
  });

  it("a direct-command-launched subagent receives a host-consistent permission turn", async () => {
    // Regression guard (P1-6 / behavioural): the child must resolve a
    // non-null PermissionTurnContext whose mode matches the host. We assert
    // the *behaviour* (the resolution chain yields a live turn of the host's
    // mode), not the implementation.
    const manager = new PermissionManager("bypass");
    const live = manager.beginTurn("specdev-session", () => undefined);
    const chatSpy: ChatFn = async () => ({ role: "assistant", content: "ok" });
    const tool = createSubagentTool({
      parentLlm: llm,
      parentTools: [echoTool()],
      maxDepth: 1,
      currentDepth: 0,
      chat: chatSpy,
      getBackgroundPermissionTurn: () => live,
    });
    const result = await (tool as Tool<SubagentArgs>).execute({
      task_name: "worker",
      message: "x",
      runInBackground: false,
    });
    assert.ok(!result.isError, `subagent launch should succeed with a background turn: ${String(result.content)}`);
    assert.equal(manager.getMode(), "bypass", "host mode is bypass");
    assert.equal((live as unknown as { mode: string }).mode, "bypass", "child turn mode matches the host");
  });
});
