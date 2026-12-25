import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import request from "supertest";
import { contentAsString } from "../src/content.ts";
import { makeLlmConfig, type ChatFn } from "../src/llm/index.ts";
import { clearProfileStoreSyncCache } from "../src/profile-store.ts";
import { inheritHistoryWithPrompt } from "../src/loop/prompt.ts";
import { runAgentLoop } from "../src/loop.ts";
import { createAgentServer } from "../src/server.ts";
import { createWebSubagentToolSet } from "../src/server/web-tools.ts";
import { createSubagentBatchTool, createSubagentTool, SubagentTaskRegistry } from "../src/subagent/index.ts";
import { createSubagentTaskTools } from "../src/subagent/task-tools.ts";
import { buildRoleLlmConfigs } from "../src/subagent/role-configs.ts";
import { PermissionManager, type PermissionTurnContext } from "../src/permissions.ts";
import type { Tool, ToolExecutionOptions, ToolResult } from "../src/tools/types.ts";
import type { AgentMessage, AssistantMessage } from "../src/types.ts";
import { analyzeRequirement } from "../src/orchestration/pipeline/splitter.ts";
import { PipelineOrchestrator } from "../src/orchestration/pipeline/orchestrator.ts";
import type { TaskSpec } from "../src/orchestration/pipeline/types.ts";
import { createSpecAgentTaskRunner } from "../src/tui/session/agent-execution.ts";
import { runAgentTurnInWorker } from "../src/tui/session/loop-worker-client.ts";
import { launchBackgroundResearchTask } from "../src/tui/background-task-launch.ts";
import { todosRunExecutors } from "../src/tui/tui-core/command-runners.ts";

const parentLlm = makeLlmConfig({
  apiKey: "parent-key",
  baseUrl: "http://127.0.0.1:1/v1",
  model: "parent-model",
});

function textOf(result: ToolResult): string {
  return contentAsString(result.content);
}

async function withTempDir<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function namedTool(name: string): Tool {
  return {
    name,
    description: name,
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: `${name}-ok` }),
  };
}

function permissionTurn(mode: "plan" | "bypass" = "bypass"): PermissionTurnContext {
  const controller = new AbortController();
  return {
    mode,
    revision: 1,
    signal: controller.signal,
    authorize: async () => undefined,
    execute: async (target, args, _signal, beforeExecute, options) => {
      await beforeExecute?.();
      return target.execute(args, controller.signal, options);
    },
    assertCurrent: () => undefined,
    close: () => undefined,
  };
}

describe("subagent integration wiring", () => {
  it("fork_turns: all keeps child system prompt clean and strips only parent's leading system prompt", () => {
    const history: AgentMessage[] = [
      { role: "system", content: "You are the parent orchestrator.\n[MODE]\nmode=plan. Read-only." },
      { role: "user", content: "parent question" },
      { role: "assistant", content: "parent answer" },
    ];
    const merged = inheritHistoryWithPrompt(history, "CHILD_SYSTEM_PROMPT");
    assert.deepEqual(merged.map((message) => message.role), ["system", "user", "assistant"]);
    assert.equal(merged[0]?.content, "CHILD_SYSTEM_PROMPT");
    assert.ok(!contentAsString(merged[0]?.content ?? "").includes("[Inherited parent system context]"));
    assert.ok(!contentAsString(merged[0]?.content ?? "").includes("You are the parent orchestrator"));
    assert.equal(merged[1]?.content, "parent question");
  });

  it("child fork history loads workspace AGENTS.md and preserves later summary system messages", async () => {
    await withTempDir("mini-agent-fork-agentsmd-", async (dir) => {
      await writeFile(path.join(dir, "AGENTS.md"), "REPO_RULE_ALWAYS_RUN_TESTS\n", "utf8");
      let captured: AgentMessage[] = [];
      const tool = createSubagentTool({
        parentLlm,
        parentTools: [],
        runtimeContext: { cwd: dir, sessionId: "s1" },
        parentRuntime: {
          executionContext: { cwd: dir, sessionId: "s1" },
          history: [
            { role: "system", content: "PARENT_ORCHESTRATOR_IDENTITY\n[MODE]\nmode=bypass." },
            { role: "user", content: "earlier user prompt" },
            { role: "system", content: "COMPACTED_SUMMARY_KEEP_ME" },
            { role: "assistant", content: "earlier assistant" },
          ],
        },
        chat: async (_config, messages) => {
          captured = structuredClone(messages);
          return { role: "assistant", content: "done" };
        },
      });
      await tool.execute({
        task_name: "forker",
        message: "subtask",
        fork_turns: "all",
        runInBackground: false,
        systemPrompt: "CHILD_PROMPT_WITH_MARKER",
      }, undefined, { sessionId: "s1", cwd: dir });

      const systemText = contentAsString(captured[0]?.content ?? "");
      assert.ok(systemText.includes("CHILD_PROMPT_WITH_MARKER"));
      assert.ok(systemText.includes("REPO_RULE_ALWAYS_RUN_TESTS"));
      assert.ok(!systemText.includes("PARENT_ORCHESTRATOR_IDENTITY"));
      assert.ok(captured.some((message) => message.role === "system" && contentAsString(message.content) === "COMPACTED_SUMMARY_KEEP_ME"));
      assert.ok(captured.some((message) => message.role === "user" && contentAsString(message.content) === "earlier user prompt"));
    });
  });

  it("internal orchestrators (splitter, pipeline, server workflow, background research, todos) do not inherit unrelated parent history", async () => {
    await withTempDir("mini-agent-internal-fork-", async (dir) => {
      const marker = "UNRELATED_OLD_USER_SECRET";
      const chatHistories: AgentMessage[][] = [];
      const chat: ChatFn = async (_config, messages) => {
        chatHistories.push(structuredClone(messages));
        const text = messages.map((m) => contentAsString(m.content)).join("\n");
        if (text.includes("Task T-1:")) {
          return {
            role: "assistant",
            content: '```json\n{"id":"T-1","status":"done","message":"ok","changed_files":[],"summary":"done"}\n```',
          };
        }
        if (text.includes("Review")) {
          return { role: "assistant", content: '{"passed":true,"failed_items":[]}' };
        }
        return {
          role: "assistant",
          content: '```json\n[{"id":"T-1","title":"one","instruction":"do one","context":"","acceptance":["ok"],"files_hint":[]}]\n```',
        };
      };

      await analyzeRequirement("Build feature", {
        parentLlm,
        parentTools: [],
        chat,
        maxResplitRounds: 0,
      });

      const orchestrator = new PipelineOrchestrator({
        parentLlm,
        parentTools: [],
        chat,
        workspaceRoot: dir,
        validate: async () => ({ ok: true, report: "ok" }),
      });
      await orchestrator.run([{
        id: "T-1",
        title: "one",
        context: "ctx",
        instruction: "do one",
        acceptance: ["ok"],
        files_hint: [],
      } satisfies TaskSpec], { maxIter: 1 });

      const app = createAgentServer({
        llm: parentLlm,
        workspace: dir,
        dataDir: path.join(dir, "server-data"),
        permissionMode: "bypass",
        subagentEnabled: true,
        tools: [],
        chat: async (_config, messages) => {
          chatHistories.push(structuredClone(messages));
          const task = [...messages].reverse().find((m) => m.role === "user");
          const prompt = task ? contentAsString(task.content) : "";
          if (/Create a concise implementation plan/i.test(prompt)) return { role: "assistant", content: "inspect\nimplement\nvalidate" };
          if (/Review the worker result/i.test(prompt)) return { role: "assistant", content: "PASS: acceptance criteria met" };
          return { role: "assistant", content: "worker completed" };
        },
      });
      const created = await request(app).post("/api/sessions");
      const sessionId = (created.body as { id: string }).id;
      const started = await request(app).post(`/api/sessions/${sessionId}/jobs`).send({
        prompt: "Build an isolated pipeline feature",
        kind: "planner_worker_reviewer",
      });
      assert.equal(started.status, 202);
      const jobId = (started.body as { job: { id: string } }).job.id;
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        const current = await request(app).get(`/api/jobs/${jobId}`);
        const status = (current.body as { job: { status: string } }).job.status;
        if (status === "completed" || status === "failed") {
          assert.equal(status, "completed");
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }

      const sharedRegistry = new SubagentTaskRegistry(dir);
      const parentHistory: AgentMessage[] = [
        { role: "system", content: "parent sys" },
        { role: "user", content: marker },
      ];
      const direct = createSubagentTool({
        parentLlm,
        parentTools: [],
        taskRegistry: sharedRegistry,
        parentRuntime: { history: parentHistory, executionContext: { cwd: dir, sessionId: "sess-x" } },
        chat,
      });
      await launchBackgroundResearchTask("find papers", {
        getTools: () => [direct],
        sessionId: () => "sess-x",
        cwd: dir,
      } as never);
      const todosSubagent = todosRunExecutors({
        getBgManager: () => null,
        getSubagentTools: () => [direct],
        subagentFactory: {} as never,
      }).subagent;
      await todosSubagent({ label: "todo1", task: "todo work" } as never);
      await new Promise((resolve) => setTimeout(resolve, 100));

      assert.ok(chatHistories.length >= 6, `expected multiple subagent calls, got ${chatHistories.length}`);
      for (const history of chatHistories) {
        const userTexts = history
          .filter((message) => message.role === "user")
          .map((message) => contentAsString(message.content));
        assert.ok(!userTexts.some((text) => text.includes(marker)), `internal subagent inherited unrelated user history: ${userTexts.join(" | ")}`);
      }
    });
  });

  it("loop preflight subagent uses fork_turns: none when supported", async () => {
    const seenArgs: Record<string, unknown>[] = [];
    const subagentTool: Tool = {
      name: "subagent",
      description: "subagent",
      parameters: {
        type: "object",
        properties: {
          task_name: { type: "string" },
          message: { type: "string" },
          fork_turns: { type: "string" },
        },
        required: ["task_name", "message"],
      },
      execute: async (args) => {
        seenArgs.push(args);
        return { content: "preflight ok" };
      },
    };
    let modelCalls = 0;
    await runAgentLoop("please research and compare multiple modules across the codebase thoroughly", {
      llm: parentLlm,
      tools: [subagentTool, namedTool("read"), namedTool("grep"), namedTool("find"), namedTool("ls")],
      permissionMode: "bypass",
      autoSubagent: { enabled: true },
      chat: async () => {
        modelCalls += 1;
        return { role: "assistant", content: "final answer" };
      },
    });
    assert.equal(modelCalls, 1);
    assert.equal(seenArgs.length, 1);
    assert.equal(seenArgs[0]?.fork_turns, "none");
  });

  it("nested subagents get subagent + subagent_batch, respect tools allowlist, and only manage their own subtree", async () => {
    await withTempDir("mini-agent-nested-tools-", async (dir) => {
      const registry = new SubagentTaskRegistry(dir);
      const workspaceTools = [namedTool("read"), namedTool("write")];
      const parentRuntime: { agentPath?: string } = { agentPath: "/root" };
      const baseOptions = {
        parentLlm,
        taskRegistry: registry,
        parentRuntime: parentRuntime as never,
        chat: async () => ({ role: "assistant" as const, content: "child done" }),
      };
      const rootTools: Tool[] = [
        ...workspaceTools,
        createSubagentTool({ ...baseOptions, parentTools: workspaceTools }) as Tool,
        createSubagentBatchTool({ ...baseOptions, parentTools: workspaceTools }) as Tool,
        ...createSubagentTaskTools(registry),
      ];

      const siblingTaskId = "sub_11111111-1111-1111-1111-111111111111";
      await registry.start({
        taskId: siblingTaskId,
        ownerSessionId: "s1",
        task: "sibling work",
        taskName: "sibling_task",
        agentPath: "/root/sibling_task",
        args: { task_name: "sibling_task", message: "sibling work" },
        status: "running",
        runInBackground: true,
        createdAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
        killed: false,
        blockWaited: false,
        completionConsumed: false,
        wakeDelivered: false,
      }, new AbortController());

      let leadToolsSnapshot: string[] = [];
      let grandchildToolsSnapshot: string[] = [];
      let siblingKillResult = "";
      let listedOwnTasks: Array<{ agentPath?: string }> = [];

      const childChat: ChatFn = async (_config, messages, tools): Promise<AssistantMessage> => {
        const names = (tools ?? []).map((t) => t.name);
        const last = messages.at(-1);
        const userPrompt = contentAsString([...messages].reverse().find((m) => m.role === "user")?.content ?? "");
        if (userPrompt === "grandchild task") {
          grandchildToolsSnapshot = names;
          return { role: "assistant", content: "grandchild ok" };
        }
        if (last?.role === "tool" && last.name === "subagent") {
          return {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call-kill-sib", name: "subagent_kill", arguments: { taskIds: [siblingTaskId] } }],
          };
        }
        if (last?.role === "tool" && last.name === "subagent_kill") {
          siblingKillResult = contentAsString(last.content);
          return {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call-list", name: "subagent_tasks", arguments: {} }],
          };
        }
        if (last?.role === "tool" && last.name === "subagent_tasks") {
          listedOwnTasks = JSON.parse(contentAsString(last.content)) as Array<{ agentPath?: string }>;
          return { role: "assistant", content: "child finished inspection" };
        }
        leadToolsSnapshot = names;
        return {
          role: "assistant",
          content: "",
          toolCalls: [{
            id: "spawn-grandchild",
            name: "subagent",
            arguments: { task_name: "grandchild_one", message: "grandchild task", fork_turns: "none", runInBackground: false },
          }],
        };
      };

      const readerChat: ChatFn = async (_config, _messages, tools) => {
        readerTools = (tools ?? []).map((t) => t.name);
        return { role: "assistant", content: "reader done" };
      };
      let readerTools: string[] = [];

      const rootTool = createSubagentTool({
        parentLlm,
        parentTools: rootTools,
        taskRegistry: registry,
        chat: childChat,
        permissionMode: "bypass",
        parentRuntime: { agentPath: "/root", executionContext: { sessionId: "s1", cwd: dir } },
      });
      const execOpts: ToolExecutionOptions = { sessionId: "s1", cwd: dir };
      const result = await rootTool.execute({
        task_name: "lead",
        message: "inspect children",
        runInBackground: false,
        fork_turns: "none",
      }, undefined, execOpts);

      assert.notEqual(result.isError, true, textOf(result));
      const childTools = leadToolsSnapshot;
      assert.ok(childTools.includes("spawn_agent"), `child missing spawn_agent: ${childTools}`);
      assert.ok(childTools.includes("subagent_batch"), `child missing subagent_batch: ${childTools}`);
      assert.ok(childTools.includes("subagent_wait"));
      assert.ok(!childTools.includes("subagent_merge"), "child must not get subagent_merge");
      assert.ok(grandchildToolsSnapshot.includes("subagent_batch"), `grandchild missing subagent_batch: ${grandchildToolsSnapshot}`);
      assert.ok(siblingKillResult.includes("subtree"), `sibling kill must be refused with subtree scope error: ${siblingKillResult}`);
      assert.ok(!siblingKillResult!.includes('"killed": true'), `sibling kill must be refused: ${siblingKillResult}`);
      assert.ok(listedOwnTasks.every((item) => item.agentPath?.startsWith("/root/lead/")), `child saw non-descendant tasks: ${JSON.stringify(listedOwnTasks)}`);
      assert.ok(listedOwnTasks.some((item) => item.agentPath === "/root/lead/grandchild_one"), `child should see its own grandchild: ${JSON.stringify(listedOwnTasks)}`);
      assert.equal((await registry.get(siblingTaskId, "s1"))?.killed, false);

      const readerTool = createSubagentTool({
        parentLlm,
        parentTools: rootTools,
        taskRegistry: registry,
        chat: readerChat,
        permissionMode: "bypass",
        parentRuntime: { agentPath: "/root", executionContext: { sessionId: "s1", cwd: dir } },
      });
      await readerTool.execute({
        task_name: "reader",
        message: "read only",
        tools: ["read"],
        runInBackground: false,
        fork_turns: "none",
      }, undefined, execOpts);
      assert.deepEqual(readerTools, ["read"]);
    });
  });

  it("subagent_batch forwards per-task tools and systemPrompt and schema omits inheritContextHistory", async () => {
    const captured: Array<{ system: string; toolNames: string[] }> = [];
    const chat: ChatFn = async (_config, messages, tools) => {
      captured.push({
        system: contentAsString(messages[0]?.content ?? ""),
        toolNames: (tools ?? []).map((t) => t.name),
      });
      return { role: "assistant", content: "batch item done" };
    };
    const batch = createSubagentBatchTool({
      parentLlm,
      parentTools: [namedTool("read"), namedTool("write")],
      chat,
    });
    const params = batch.parameters as Record<string, any>;
    assert.equal(params.properties.inheritContextHistory, undefined);
    assert.equal(params.properties.tasks.items.properties.inheritContextHistory, undefined);
    assert.ok(params.properties.tasks.items.properties.tools);
    assert.ok(params.properties.tasks.items.properties.systemPrompt);
    const singleParams = createSubagentTool({ parentLlm, parentTools: [] }).parameters as Record<string, any>;
    assert.equal(singleParams.properties.inheritContextHistory, undefined);

    const result = await batch.execute({
      mode: "sync",
      tasks: [{ label: "a", task: "do a", fork_turns: "none", tools: ["read"], systemPrompt: "CUSTOM_SYS_A" }],
    });
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(captured.length, 1);
    assert.ok(captured[0]?.system.startsWith("CUSTOM_SYS_A"), captured[0]?.system);
    assert.deepEqual(captured[0]?.toolNames, ["read"]);
  });

  it("roleLlmConfigs resolve from profile store and wire into Web subagent toolset", async () => {
    await withTempDir("mini-agent-role-cfg-", async (dir) => {
      const storePath = path.join(dir, "models.json");
      await writeFile(storePath, JSON.stringify({
        version: 1,
        activeProfile: null,
        profiles: {
          fast: { model: "custom/fast-model", baseUrl: "https://fast.example/v1", apiKey: "fast-key" },
        },
        subagentRoles: { researcher: "fast" },
      }), "utf8");
      const prev = process.env.MINI_AGENT_MODEL_CONFIG;
      process.env.MINI_AGENT_MODEL_CONFIG = storePath;
      clearProfileStoreSyncCache();
      try {
        const configs = buildRoleLlmConfigs(parentLlm);
        assert.ok(configs.researcher?.model.includes("fast-model"));
        assert.equal(configs.researcher?.baseUrl, "https://fast.example/v1");
        const seenModels: string[] = [];
        const webSet = createWebSubagentToolSet({
          sessionId: "web-s1",
          parentLlm,
          parentTools: [],
          parentRuntime: { agentPath: "/root" },
          chat: async (config) => {
            seenModels.push(config.model);
            return { role: "assistant", content: "ok" };
          },
          subagentEnabled: true,
        });
        const sub = Array.from(typeof webSet.tools === "function" ? webSet.tools() : webSet.tools).find((t) => t.name === "spawn_agent")!;
        await sub.execute({ task_name: "res", message: "find", agent_type: "researcher", fork_turns: "none", runInBackground: false }, undefined, { sessionId: "web-s1" });
        assert.deepEqual(seenModels, ["custom/fast-model"]);
      } finally {
        if (prev === undefined) delete process.env.MINI_AGENT_MODEL_CONFIG;
        else process.env.MINI_AGENT_MODEL_CONFIG = prev;
        clearProfileStoreSyncCache();
      }
    });
  });

  it("HTTP server passes roleLlmConfigs into session subagents (agent_type model binding)", async () => {
    await withTempDir("mini-agent-http-role-", async (dir) => {
      const storePath = path.join(dir, "models.json");
      await writeFile(storePath, JSON.stringify({
        version: 1,
        activeProfile: null,
        profiles: {
          scoutProfile: { model: "custom/scout-model", baseUrl: "https://scout.example/v1", apiKey: "scout-key" },
        },
        subagentRoles: { researcher: "scoutProfile" },
      }), "utf8");
      const prev = process.env.MINI_AGENT_MODEL_CONFIG;
      process.env.MINI_AGENT_MODEL_CONFIG = storePath;
      clearProfileStoreSyncCache();
      const modelsSeen: string[] = [];
      try {
        const app = createAgentServer({
          llm: parentLlm,
          workspace: dir,
          dataDir: path.join(dir, "data"),
          modelConfigPath: storePath,
          permissionMode: "bypass",
          subagentEnabled: true,
          autoSubagent: { enabled: false },
          tools: [],
          chat: async (config, messages) => {
            modelsSeen.push(config.model);
            const hasTool = messages.some((m) => m.role === "tool");
            if (!hasTool && config.model === "parent-model") {
              return {
                role: "assistant",
                content: "",
                toolCalls: [{
                  id: "c1",
                  name: "subagent",
                  arguments: { task_name: "scout", message: "look up", agent_type: "researcher", fork_turns: "none", runInBackground: false },
                }],
              };
            }
            return { role: "assistant", content: "done" };
          },
        });
        const created = await request(app).post("/api/sessions");
        const sessionId = (created.body as { id: string }).id;
        const response = await request(app)
          .post(`/api/sessions/${sessionId}/messages`)
          .field("prompt", "delegate to researcher");
        assert.equal(response.status, 200, response.text);
        assert.ok(modelsSeen.some((m) => m.includes("scout-model")), `expected scout model to be called, saw: ${modelsSeen.join(", ")}`);
      } finally {
        if (prev === undefined) delete process.env.MINI_AGENT_MODEL_CONFIG;
        else process.env.MINI_AGENT_MODEL_CONFIG = prev;
        clearProfileStoreSyncCache();
      }
    });
  });

  it("loop-worker mode syncs parent history and agentPath back to main thread for subagent fork_turns=all", async () => {
    let requests = 0;
    const server: Server = createHttpServer((req, res) => {
      req.resume();
      req.on("end", () => {
        requests += 1;
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (requests === 1) {
          res.write(`data: ${JSON.stringify({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: "call_sub",
                  type: "function",
                  function: {
                    name: "subagent",
                    arguments: JSON.stringify({ task_name: "child_in_worker", message: "child prompt" }),
                  },
                }],
              },
              finish_reason: null,
            }],
          })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "worker final" }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        }
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const llm = makeLlmConfig({
      apiKey: "test",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "faux",
      timeoutMs: 15_000,
    });
    const runtimeRef: { agentPath?: string; history?: AgentMessage[] } = { agentPath: "/root/custom_root" };
    let childAgentPath: string | undefined;
    let childSawParentHistory = false;
    const subagentTool: Tool = {
      name: "subagent",
      description: "subagent",
      parameters: {
        type: "object",
        properties: { task_name: { type: "string" }, message: { type: "string" } },
        required: ["task_name", "message"],
      },
      execute: async (args) => {
        const forked = inheritHistoryWithPrompt(runtimeRef.history ?? [], "child sys");
        childSawParentHistory = forked.some((m) => contentAsString(m.content) === "LIVE_WORKER_USER_MESSAGE");
        childAgentPath = `${runtimeRef.agentPath}/${String(args.task_name)}`;
        return { content: "sub done" };
      },
    };
    try {
      await runAgentTurnInWorker({
        history: [{ role: "system", content: "sys" }],
        userText: "LIVE_WORKER_USER_MESSAGE",
        llm,
        tools: [subagentTool],
        permissionTurn: permissionTurn(),
        runtime: { permissionMode: "bypass", thinkingMode: "fixed", agentPath: runtimeRef.agentPath },
        runtimeRef,
        onEvent: () => undefined,
        onCheckpoint: async () => undefined,
      });
      assert.equal(childSawParentHistory, true, "subagent tool on main thread must see worker loop's live history");
      assert.equal(childAgentPath, "/root/custom_root/child_in_worker");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("SpecDev non-subagent runner uses getRoleLlm for coder/reviewer and falls back to session getLlm", async () => {
    await withTempDir("mini-agent-specdev-role-", async (dir) => {
      const seenRequestBodies: Array<{ model?: string }> = [];
      const server: Server = createHttpServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
          seenRequestBodies.push(JSON.parse(body) as { model?: string });
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "role reply" }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
          res.end("data: [DONE]\n\n");
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;
      try {
        const pm = new PermissionManager("plan");
        const runner = createSpecAgentTaskRunner({
          getParentSignal: () => new AbortController().signal,
          getPermissionManager: () => pm,
          permissionSessionId: "spec-s1",
          dispatch: () => undefined,
          getTools: () => [namedTool("read")],
          getLlm: () => makeLlmConfig({ apiKey: "k", baseUrl: `http://127.0.0.1:${port}/v1`, model: "session-planner" }),
          getRoleLlm: (role) => role === "coder"
            ? makeLlmConfig({ apiKey: "k", baseUrl: `http://127.0.0.1:${port}/v1`, model: "bound-coder" })
            : undefined,
          getSystemPromptContext: () => ({ agentsMd: undefined }),
          getRuntimeContext: () => ({ cwd: dir, sessionId: "spec-s1" }),
        });
        await runner({ agentType: "coder", taskName: "specdev_coder", message: "write code", permissionMode: "bypass", tools: ["read"] });
        await runner({ agentType: "reviewer", taskName: "specdev_reviewer", message: "review code", permissionMode: "plan", tools: ["read"] });
        assert.equal(seenRequestBodies[0]?.model, "bound-coder");
        assert.equal(seenRequestBodies[1]?.model, "session-planner");
        assert.equal(pm.getMode(), "plan", "permission mode must be restored");
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  it("bundled subagent-driven-development and requesting-code-review skills have valid local references and scripts", async () => {
    const sddDir = path.resolve("skills/subagent-driven-development");
    const skillText = await readFile(path.join(sddDir, "SKILL.md"), "utf8");
    for (const rel of [
      "implementer-prompt.md",
      "task-reviewer-prompt.md",
      "re-review-prompt.md",
      "scripts/sdd-workspace",
      "scripts/task-brief",
      "scripts/review-package",
      "../requesting-code-review/code-reviewer.md",
    ]) {
      await access(path.join(sddDir, rel));
    }
    assert.match(skillText, /fork_turns: "none"/);
    assert.match(skillText, /resumeFrom/);
    assert.doesNotMatch(skillText, /superpowers:/);

    const implementer = await readFile(path.join(sddDir, "implementer-prompt.md"), "utf8");
    assert.match(implementer, /fork_turns: "none"/);
    assert.doesNotMatch(implementer, /Subagent \(general-purpose\)/);
  });
});
