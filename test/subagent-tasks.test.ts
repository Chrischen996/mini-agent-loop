import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  createSubagentBatchTool,
  createSubagentTaskTools,
  createSubagentTool,
  restoreSubagentParentRuntime,
  SubagentTaskRegistry,
} from "../src/subagent/index.ts";
import type { SubagentTaskRecord } from "../src/subagent/task-registry.ts";
import type { SubagentBatchTask, SubagentEvent } from "../src/subagent/types.ts";
import { contentAsString } from "../src/content.ts";
import { makeLlmConfig, type ChatFn } from "../src/llm/index.ts";
import type { AgentMessage, AssistantMessage } from "../src/types.ts";

const llm = makeLlmConfig({ apiKey: "test-key", baseUrl: "http://localhost/v1", model: "faux" });

function makeRecord(taskId: string, ownerSessionId = "session-a"): SubagentTaskRecord {
  const now = new Date().toISOString();
  return {
    taskId,
    ownerSessionId,
    task: "inspect the project",
    taskName: "inspect_project",
    agentPath: "/root/inspect_project",
    args: { task_name: "inspect_project", message: "inspect the project" },
    status: "running",
    runInBackground: true,
    createdAt: now,
    startedAt: now,
    killed: false,
    blockWaited: false,
    completionConsumed: false,
    wakeDelivered: false,
  };
}

function taskIdFrom(content: string): string {
  const match = content.match(/sub_[a-f0-9-]{36}/i);
  assert.ok(match, `expected a sub-agent task id in: ${content}`);
  return match[0]!;
}

describe("sub-agent background task lifecycle", () => {
  it("starts in the background by default and supports wait/output with consumed completion suppression", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-subagents-"));
    try {
      const registry = new SubagentTaskRegistry(workspace);
      const chat: ChatFn = async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return { role: "assistant", content: "background answer" } satisfies AssistantMessage;
      };
      const tool = createSubagentTool({ parentLlm: llm, parentTools: [], taskRegistry: registry, chat });
      const started = await tool.execute(
        { task_name: "research_task", message: "research something" },
        undefined,
        { sessionId: "session-a" },
      );
      const id = taskIdFrom(contentAsString(started.content));
      assert.match(contentAsString(started.content), /Started sub-agent task/);
      const startedRecord = await registry.get(id, "session-a");
      assert.equal(startedRecord?.taskName, "research_task");
      assert.equal(startedRecord?.agentPath, "/root/research_task");

      const waited = await registry.wait([id], "all", 2_000, undefined, "session-a");
      assert.equal(waited.timedOut, false);
      assert.equal(waited.completed[0]?.status, "completed");
      assert.equal(waited.completed[0]?.result, "background answer");
      assert.equal(await registry.claimAutoWake(id, "session-a", true, false), false);

      const outputTool = (await import("../src/subagent/index.ts")).createSubagentTaskTools(registry)
        .find((candidate) => candidate.name === "subagent_output")!;
      const output = await outputTool.execute({ taskIds: [id] }, undefined, { sessionId: "session-a" });
      assert.match(contentAsString(output.content), /background answer/);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("hands CLI-style background tasks to the launcher without running them in the parent", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-subagent-launch-"));
    try {
      const registry = new SubagentTaskRegistry(workspace);
      let launchedTaskId: string | undefined;
      let launchedTaskName: string | undefined;
      let launchedMessage: string | undefined;
      const tool = createSubagentTool({
        parentLlm: llm,
        parentTools: [],
        taskRegistry: registry,
        launchBackgroundTask: async ({ taskId, args }) => {
          launchedTaskId = taskId;
          launchedTaskName = args.task_name;
          launchedMessage = args.message;
          await registry.setWorkerPid(taskId, process.pid);
        },
        chat: async () => {
          throw new Error("background work must run in the detached worker");
        },
      });
      const started = await tool.execute(
        { task_name: "detached_worker", message: "run outside the parent" },
        undefined,
        { sessionId: "session-a" },
      );
      const id = taskIdFrom(contentAsString(started.content));
      const record = await registry.get(id, "session-a");
      assert.equal(launchedTaskId, id);
      assert.equal(launchedTaskName, "detached_worker");
      assert.equal(launchedMessage, "run outside the parent");
      assert.equal(record?.taskName, "detached_worker");
      assert.equal(record?.agentPath, "/root/detached_worker");
      assert.equal(record?.status, "queued");
      assert.equal(record?.workerPid, process.pid);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("persists fork_turns history for detached workers and clears it after completion", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-subagent-fork-"));
    try {
      const registry = new SubagentTaskRegistry(workspace);
      const parentHistory: AgentMessage[] = [
        { role: "system", content: "parent system" },
        { role: "user", content: "parent question" },
      ];
      const tool = createSubagentTool({
        parentLlm: llm,
        parentTools: [],
        taskRegistry: registry,
        parentRuntime: { history: parentHistory },
        launchBackgroundTask: async ({ taskId }) => {
          await registry.setWorkerPid(taskId, process.pid);
        },
        chat: async () => {
          throw new Error("detached work must run in the worker");
        },
      });
      const started = await tool.execute(
        { task_name: "forked_worker", message: "child task" },
        undefined,
        { sessionId: "session-a" },
      );
      const id = taskIdFrom(contentAsString(started.content));
      const queued = await registry.get(id, "session-a");
      assert.deepEqual(queued?.forkedHistory, parentHistory);

      let workerMessages: AgentMessage[] = [];
      const worker = createSubagentTool({
        parentLlm: llm,
        parentTools: [],
        taskRegistry: registry,
        workerTaskId: id,
        subagentAwaitBudgetMs: 0,
        chat: async (_config, messages) => {
          workerMessages = structuredClone(messages);
          return { role: "assistant", content: "forked result" } satisfies AssistantMessage;
        },
      });
      const result = await worker.execute(
        { ...queued!.args, runInBackground: false },
        undefined,
        { sessionId: "session-a" },
      );

      assert.equal(contentAsString(result.content), "forked result");
      assert.ok(workerMessages.some((message) => message.content === "parent question"));
      assert.ok(workerMessages.some((message) => message.content === "child task"));
      const completed = await registry.get(id, "session-a");
      assert.equal(completed?.status, "completed");
      assert.equal(completed?.forkedHistory, undefined);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("sanitizes unclosed tool-call turns in detached worker forked history", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-subagent-fork-clean-"));
    try {
      const registry = new SubagentTaskRegistry(workspace);
      const parentHistory: AgentMessage[] = [
        { role: "system", content: "parent system" },
        { role: "user", content: "parent question" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "detached_open_call", name: "echo", arguments: {} }],
        },
      ];
      const tool = createSubagentTool({
        parentLlm: llm,
        parentTools: [],
        taskRegistry: registry,
        parentRuntime: { history: parentHistory },
        launchBackgroundTask: async ({ taskId }) => {
          await registry.setWorkerPid(taskId, process.pid);
        },
        chat: async () => {
          throw new Error("detached work must run in the worker");
        },
      });
      const started = await tool.execute(
        { task_name: "fork_clean_worker", message: "child task" },
        undefined,
        { sessionId: "session-a" },
      );
      const id = taskIdFrom(contentAsString(started.content));
      const queued = await registry.get(id, "session-a");
      assert.ok(queued?.forkedHistory);
      assert.ok(!queued.forkedHistory.some((message) =>
        message.role === "assistant" && message.toolCalls?.some((call) => call.id === "detached_open_call")));
      assert.ok(queued.forkedHistory.some((message) => message.role === "user" && message.content === "parent question"));
      assert.equal(parentHistory.length, 3, "fork cleanup must not mutate parent history");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("sanitizes checkpoint messages when resuming a sub-agent transcript", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-subagent-resume-clean-"));
    try {
      const registry = new SubagentTaskRegistry(workspace);
      const id = "sub_31000000-0000-4000-8000-000000000001";
      const record = makeRecord(id);
      await registry.start(record);
      await registry.finish(id, {
        status: "completed",
        result: "Initial findings.",
        isError: false,
        messages: [
          { role: "system", content: "You are a focused sub-agent." },
          { role: "user", content: "inspect the project" },
          { role: "assistant", content: "Initial findings." },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "resume_open_call", name: "read", arguments: {} }],
          },
        ],
        runtime: undefined,
      });
      let chatMessages: AgentMessage[] = [];
      const tool = createSubagentTool({
        parentLlm: llm,
        parentTools: [],
        taskRegistry: registry,
        chat: async (_config, messages) => {
          chatMessages = structuredClone(messages);
          return { role: "assistant", content: "Resumed findings." } satisfies AssistantMessage;
        },
      });

      const resumed = await tool.execute(
        { message: "continue the review", resumeFrom: id, runInBackground: false },
        undefined,
        { sessionId: "session-a" },
      );

      assert.equal(contentAsString(resumed.content), "Resumed findings.");
      assert.ok(!chatMessages.some((message) =>
        message.role === "assistant" && message.toolCalls?.some((call) => call.id === "resume_open_call")));
      assert.ok(chatMessages.some((message) => message.role === "assistant" && message.content === "Initial findings."));
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("submits CLI batches to a detached worker by default", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-subagent-batch-launch-"));
    try {
      const registry = new SubagentTaskRegistry(workspace);
      let launchedJob: string | undefined;
      const parentHistory: AgentMessage[] = [
        { role: "system", content: "batch parent system" },
        { role: "user", content: "batch parent question" },
      ];
      const tool = createSubagentBatchTool({
        parentLlm: llm,
        parentTools: [],
        taskRegistry: registry,
        parentRuntime: { history: parentHistory },
        launchAsyncBatch: async ({ jobId }) => { launchedJob = jobId; },
      });
      const result = await tool.execute({ tasks: [{ label: "scan", task: "scan the workspace" }] }, undefined, { sessionId: "session-a" });
      const submitted = JSON.parse(contentAsString(result.content)) as { jobId: string; status: string };

      assert.equal(result.isError, undefined);
      assert.equal(submitted.status, "running");
      assert.equal(launchedJob, submitted.jobId);

      let workerMessages: AgentMessage[] = [];
      const worker = createSubagentBatchTool({
        parentLlm: llm,
        parentTools: [],
        batchWorkerJobId: submitted.jobId,
        chat: async (_config, messages) => {
          workerMessages = structuredClone(messages);
          return { role: "assistant", content: "batch fork result" };
        },
      });
      const waited = await worker.execute(
        { mode: "async", action: "wait", jobId: submitted.jobId, waitTimeoutMs: 5_000 },
        undefined,
        { sessionId: "session-a" },
      );
      assert.match(contentAsString(waited.content), /"status": "completed"/);
      assert.ok(workerMessages.some((message) => message.content === "batch parent question"));
      assert.ok(workerMessages.some((message) => message.content === "scan the workspace"));
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("restores nested parent runtime and agentPath for detached batches", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-subagent-batch-context-"));
    try {
      const registry = new SubagentTaskRegistry(workspace);
      let launchedJobId: string | undefined;
      let launchedOptions: Record<string, unknown> | undefined;
      const parentRuntime = {
        agentPath: "/root/lead",
        skillNames: ["repo-review"],
        thinkingMode: "adaptive" as const,
        maxThinkingEscalations: 3,
        context: { reserveTokens: 1200, keepRecentMessages: 4 },
        executionContext: {
          sessionId: "session-a",
          workspaceId: workspace,
          cwd: workspace,
          sandboxMode: "preferred" as const,
        },
        history: [
          { role: "user" as const, content: "lead parent context" },
          {
            role: "assistant" as const,
            content: "",
            toolCalls: [{ id: "batch_open_call", name: "echo", arguments: {} }],
          },
        ],
      };
      const events: SubagentEvent[] = [];
      const leadBatch = createSubagentBatchTool({
        parentLlm: llm,
        parentTools: [],
        taskRegistry: registry,
        parentRuntime,
        onSubagentEvent: (event) => events.push(event),
        launchAsyncBatch: async ({ jobId, workerOptions }) => {
          launchedJobId = jobId;
          launchedOptions = workerOptions;
        },
      });
      const submitted = await leadBatch.execute({
        tasks: [{ label: "Scan API", task_name: "scan_api", task: "inspect the API" }],
      }, undefined, { sessionId: "session-a" });
      assert.equal(submitted.isError, undefined);
      const { jobId } = JSON.parse(contentAsString(submitted.content)) as { jobId: string };
      assert.equal(launchedJobId, jobId);

      const restored = restoreSubagentParentRuntime(launchedOptions);
      assert.equal(restored?.agentPath, "/root/lead");
      assert.deepEqual(restored?.skillNames, ["repo-review"]);
      assert.equal(restored?.thinkingMode, "adaptive");
      assert.equal(restored?.maxThinkingEscalations, 3);
      assert.deepEqual(restored?.context, { reserveTokens: 1200, keepRecentMessages: 4 });
      assert.deepEqual(restored?.executionContext, {
        sessionId: "session-a",
        workspaceId: workspace,
        cwd: workspace,
        sandboxMode: "preferred",
      });

      let workerMessages: AgentMessage[] = [];
      const worker = createSubagentBatchTool({
        parentLlm: llm,
        parentTools: [],
        batchWorkerJobId: jobId,
        parentRuntime: restored,
        onSubagentEvent: (event) => events.push(event),
        chat: async (_config, messages) => {
          workerMessages = structuredClone(messages);
          return { role: "assistant", content: "batch worker result" };
        },
      });
      const waited = await worker.execute(
        { mode: "async", action: "wait", jobId, waitTimeoutMs: 5_000 },
        undefined,
        { sessionId: "session-a" },
      );

      assert.match(contentAsString(waited.content), /"status": "completed"/);
      const start = events.find((event) => event.type === "subagent_start" && event.taskName === "scan_api");
      assert.ok(start && start.type === "subagent_start");
      if (start?.type === "subagent_start") {
        assert.equal(start.agentPath, "/root/lead/scan_api");
        assert.equal(start.runtime.thinkingMode, "adaptive");
      }
      assert.ok(workerMessages.some((message) => contentAsString(message.content).includes("lead parent context")));
      assert.ok(workerMessages.some((message) => contentAsString(message.content).includes("inspect the API")));
      assert.ok(!workerMessages.some((message) =>
        message.role === "assistant" && (message.toolCalls ?? []).some((call) => call.id === "batch_open_call")));
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("refreshes completion written by an independent worker registry", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-subagent-cross-process-"));
    try {
      const parentRegistry = new SubagentTaskRegistry(workspace);
      const task = makeRecord("sub_30000000-0000-4000-8000-000000000001");
      task.status = "queued";
      await parentRegistry.start(task);
      await parentRegistry.setWorkerPid(task.taskId, process.pid);
      await parentRegistry.detach(task.taskId);

      const workerRegistry = new SubagentTaskRegistry(workspace);
      assert.equal((await workerRegistry.get(task.taskId, "session-a"))?.status, "queued");
      await workerRegistry.finish(task.taskId, {
        status: "completed",
        result: "written by another registry",
        isError: false,
        messages: [{ role: "assistant", content: "written by another registry" }],
        runtime: undefined,
      });

      const refreshed = await parentRegistry.get(task.taskId, "session-a");
      assert.equal(refreshed?.status, "completed");
      assert.equal(refreshed?.result, "written by another registry");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("delivers queued input messages across registries only while the task is active", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-subagent-input-"));
    try {
      const parentRegistry = new SubagentTaskRegistry(workspace);
      const task = makeRecord("sub_12000000-0000-4000-8000-000000000001");
      await parentRegistry.start(task);

      const sendTool = createSubagentTaskTools(parentRegistry).find((tool) => tool.name === "subagent_send")!;
      const sent = await sendTool.execute({ taskId: task.taskId, message: "Check the boundary case." }, undefined, { sessionId: "session-a" });
      assert.equal(sent.isError, undefined);
      assert.equal(await parentRegistry.sendInputMessage(task.taskId, "wrong owner", "session-b"), false);

      const workerRegistry = new SubagentTaskRegistry(workspace);
      assert.deepEqual(await workerRegistry.takeInputMessages(task.taskId), ["Check the boundary case."]);
      assert.deepEqual(await parentRegistry.takeInputMessages(task.taskId), []);

      await parentRegistry.finish(task.taskId, { status: "completed", result: "done", isError: false, messages: [], runtime: undefined });
      assert.equal(await workerRegistry.sendInputMessage(task.taskId, "too late", "session-a"), false);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("serializes token accounting across independent worker registries", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-subagent-budget-"));
    try {
      const first = new SubagentTaskRegistry(workspace);
      const second = new SubagentTaskRegistry(workspace);
      const budgetId = "32000000-0000-4000-8000-000000000001";
      const results = await Promise.all(Array.from({ length: 20 }, (_, index) =>
        (index % 2 ? first : second).consumeGlobalTokens(budgetId, 5)));

      assert.equal(await first.readGlobalTokenUsage(budgetId), 100);
      assert.equal(Math.max(...results), 100);
      assert.equal(await first.reserveGlobalCalls(budgetId, 2, 3), 2);
      assert.equal(await second.reserveGlobalCalls(budgetId, 2, 3), undefined);
      assert.equal(await second.readGlobalCallUsage(budgetId), 2);
      assert.equal(await second.releaseGlobalCalls(budgetId, 1), 1);
      assert.equal(await first.readGlobalCallUsage(budgetId), 1);
      assert.equal(await first.reserveGlobalCalls(budgetId, 2, 3), 3);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("shares concurrency slots across independent worker registries", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-subagent-semaphore-"));
    try {
      const first = new SubagentTaskRegistry(workspace);
      const second = new SubagentTaskRegistry(workspace);
      const scope = "33000000-0000-4000-8000-000000000001";
      await first.acquireGlobalConcurrencySlot(scope, "task-a", 1);
      let acquired = false;
      const waiting = second.acquireGlobalConcurrencySlot(scope, "task-b", 1).then(() => { acquired = true; });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(acquired, false);
      await first.releaseGlobalConcurrencySlot(scope, "task-a");
      await waiting;
      assert.equal(acquired, true);
      await second.releaseGlobalConcurrencySlot(scope, "task-b");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("keeps completion wake eligible after a wait timeout", async () => {
    const registry = new SubagentTaskRegistry();
    const task = makeRecord("sub_10000000-0000-4000-8000-000000000001");
    await registry.start(task);
    const timed = await registry.wait([task.taskId], "all", 5, undefined, "session-a");
    assert.equal(timed.timedOut, true);
    await registry.finish(task.taskId, {
      status: "completed",
      result: "finished after timeout",
      isError: false,
      partial: false,
      messages: [{ role: "assistant", content: "finished after timeout" }],
      runtime: undefined,
    });
    assert.equal(await registry.claimAutoWake(task.taskId, "session-a", true, false), true);
  });

  it("clears wait suppression when the parent aborts its wait", async () => {
    const registry = new SubagentTaskRegistry();
    const task = makeRecord("sub_15000000-0000-4000-8000-000000000001");
    await registry.start(task);
    const controller = new AbortController();
    const waiting = registry.wait([task.taskId], "all", 2_000, controller.signal, "session-a");
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort("send_now");
    await assert.rejects(waiting, { name: "AbortError" });
    await registry.finish(task.taskId, {
      status: "completed",
      result: "finished after parent moved on",
      isError: false,
      messages: [],
      runtime: undefined,
    });
    assert.equal(await registry.claimAutoWake(task.taskId, "session-a", true, false), true);
  });

  it("suppresses wake for killed, disabled, goal-active, and duplicate completions", async () => {
    const registry = new SubagentTaskRegistry();
    const completed = makeRecord("sub_20000000-0000-4000-8000-000000000001");
    await registry.start(completed);
    await registry.finish(completed.taskId, { status: "completed", result: "ok", isError: false, messages: [], runtime: undefined });
    assert.equal(await registry.claimAutoWake(completed.taskId, "session-a", true, true), false);

    const disabled = makeRecord("sub_20000000-0000-4000-8000-000000000002");
    await registry.start(disabled);
    await registry.finish(disabled.taskId, { status: "completed", result: "ok", isError: false, messages: [], runtime: undefined });
    assert.equal(await registry.claimAutoWake(disabled.taskId, "session-a", false, false), false);

    const killed = makeRecord("sub_20000000-0000-4000-8000-000000000003");
    const controller = new AbortController();
    await registry.start(killed, controller);
    await registry.kill(killed.taskId, "session-a");
    assert.equal(controller.signal.aborted, true);
    await registry.finish(killed.taskId, { status: "completed", result: "stopped", isError: true, messages: [], runtime: undefined });
    assert.equal((await registry.get(killed.taskId, "session-a"))?.status, "cancelled");
    assert.equal(await registry.claimAutoWake(killed.taskId, "session-a", true, false), false);

    const once = makeRecord("sub_20000000-0000-4000-8000-000000000004");
    await registry.start(once);
    await registry.finish(once.taskId, { status: "completed", result: "ok", isError: false, messages: [], runtime: undefined });
    assert.equal(await registry.claimAutoWake(once.taskId, "session-a", true, false), true);
    assert.equal(await registry.claimAutoWake(once.taskId, "session-a", true, false), false);
  });

  it("reconstructs queued but not yet delivered completion wakes after restart", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-subagent-wake-"));
    try {
      const firstRegistry = new SubagentTaskRegistry(workspace);
      const task = makeRecord("sub_25000000-0000-4000-8000-000000000001");
      await firstRegistry.start(task);
      await firstRegistry.finish(task.taskId, { status: "completed", result: "result", isError: false, messages: [], runtime: undefined });
      assert.equal(await firstRegistry.claimAutoWake(task.taskId, "session-a", true, false), true);
      assert.deepEqual(await firstRegistry.pendingWakeups("session-a"), []);

      const restartedRegistry = new SubagentTaskRegistry(workspace);
      const recovered = await restartedRegistry.pendingWakeups("session-a");
      assert.equal(recovered.length, 1);
      assert.equal(recovered[0]?.taskId, task.taskId);
      assert.equal(await restartedRegistry.claimAutoWake(task.taskId, "session-a", true, false), true);
      await restartedRegistry.markAutoWakeDelivered(task.taskId, "session-a");
      assert.deepEqual(await restartedRegistry.pendingWakeups("session-a"), []);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("rechecks wake suppression after restart and rejects a wake consumed while queued", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-subagent-wake-policy-"));
    try {
      const firstRegistry = new SubagentTaskRegistry(workspace);
      const task = makeRecord("sub_27000000-0000-4000-8000-000000000001");
      await firstRegistry.start(task);
      await firstRegistry.finish(task.taskId, { status: "completed", result: "result", isError: false, messages: [], runtime: undefined });
      assert.equal(await firstRegistry.claimAutoWake(task.taskId, "session-a", true, false), true);

      const restartedRegistry = new SubagentTaskRegistry(workspace);
      assert.equal(await restartedRegistry.claimAutoWake(task.taskId, "session-a", false, false), false);
      assert.equal(await restartedRegistry.markAutoWakeDelivered(task.taskId, "session-a"), false);
      assert.equal((await restartedRegistry.get(task.taskId, "session-a"))?.wakeSuppressed, "disabled");

      const readRegistry = new SubagentTaskRegistry();
      const readTask = makeRecord("sub_27000000-0000-4000-8000-000000000002");
      await readRegistry.start(readTask);
      await readRegistry.finish(readTask.taskId, { status: "completed", result: "read first", isError: false, messages: [], runtime: undefined });
      assert.equal(await readRegistry.claimAutoWake(readTask.taskId, "session-a", true, false), true);
      await readRegistry.readOutput(readTask.taskId, "session-a");
      assert.equal(await readRegistry.markAutoWakeDelivered(readTask.taskId, "session-a"), false);
      assert.equal((await readRegistry.get(readTask.taskId, "session-a"))?.completionConsumed, true);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("releases a claimed wake when its delivery job cannot start", async () => {
    const registry = new SubagentTaskRegistry();
    const task = makeRecord("sub_28000000-0000-4000-8000-000000000001");
    await registry.start(task);
    await registry.finish(task.taskId, { status: "completed", result: "retry wake", isError: false, messages: [], runtime: undefined });
    assert.equal(await registry.claimAutoWake(task.taskId, "session-a", true, false), true);
    assert.equal(await registry.markAutoWakeDelivered(task.taskId, "session-a"), true);
    await registry.releaseAutoWake(task.taskId, "session-a");
    assert.equal((await registry.pendingWakeups("session-a")).length, 1);
  });

  it("auto-backgrounds a foreground sub-agent after the configured await budget", async () => {
    const registry = new SubagentTaskRegistry();
    const events: string[] = [];
    let releaseChild!: () => void;
    const childResult = new Promise<void>((resolve) => { releaseChild = resolve; });
    const chat: ChatFn = async () => {
      await childResult;
      return { role: "assistant", content: "finished after backgrounding" } satisfies AssistantMessage;
    };
    const tool = createSubagentTool({
      parentLlm: llm,
      parentTools: [],
      taskRegistry: registry,
      chat,
      subagentAwaitBudgetMs: 5,
      onSubagentEvent: (event) => events.push(event.type),
    });

    const started = await tool.execute(
      { task_name: "focused_work", message: "slow focused work", runInBackground: false },
      undefined,
      { sessionId: "session-a" },
    );
    const id = taskIdFrom(contentAsString(started.content));
    assert.match(contentAsString(started.content), /continues in the background/);
    const backgrounded = await registry.get(id, "session-a");
    assert.equal(backgrounded?.taskName, "focused_work");
    assert.equal(backgrounded?.agentPath, "/root/focused_work");
    assert.equal(backgrounded?.runInBackground, true);
    assert.equal(backgrounded?.status, "running");
    assert.ok(events.includes("subagent_backgrounded"));

    releaseChild();
    const completed = await registry.wait([id], "all", 2_000, undefined, "session-a");
    assert.equal(completed.completed[0]?.result, "finished after backgrounding");
  });

  it("recovers interrupted tasks and resumes a completed transcript under the same ID", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-subagent-resume-"));
    try {
      const firstRegistry = new SubagentTaskRegistry(workspace);
      const first = makeRecord("sub_30000000-0000-4000-8000-000000000001");
      const checkpoint: AgentMessage[] = [
        { role: "system", content: "You are a focused sub-agent." },
        { role: "user", content: "inspect the project" },
        { role: "assistant", content: "Initial findings." },
      ];
      await firstRegistry.start(first);
      first.processPid = 2_147_483_647;
      await firstRegistry.checkpoint(first.taskId, checkpoint);

      const recoveredRegistry = new SubagentTaskRegistry(workspace);
      const interrupted = await recoveredRegistry.get(first.taskId, "session-a");
      assert.equal(interrupted?.status, "interrupted");
      assert.deepEqual(interrupted?.messages, checkpoint);

      await recoveredRegistry.finish(first.taskId, {
        status: "completed",
        result: "Initial findings.",
        isError: false,
        messages: checkpoint,
        runtime: undefined,
      });
      let chatMessages: AgentMessage[] = [];
      const chat: ChatFn = async (_config, messages) => {
        chatMessages = structuredClone(messages);
        return { role: "assistant", content: "Continued findings." } satisfies AssistantMessage;
      };
      const tool = createSubagentTool({ parentLlm: llm, parentTools: [], taskRegistry: recoveredRegistry, chat });
      const resumed = await tool.execute(
        {
          task_name: "inspect_project",
          message: "check the latest change",
          resumeFrom: first.taskId,
          runInBackground: false,
        },
        undefined,
        { sessionId: "session-a" },
      );
      assert.equal(contentAsString(resumed.content), "Continued findings.");
      assert.ok(chatMessages.some((message) => message.role === "assistant" && message.content === "Initial findings."));
      assert.ok(chatMessages.some((message) => message.role === "user" && message.content === "check the latest change"));
      const final = await recoveredRegistry.get(first.taskId, "session-a");
      assert.equal(final?.status, "completed");
      assert.equal(final?.taskName, "inspect_project");
      assert.equal(final?.agentPath, "/root/inspect_project");
      assert.ok(final?.messages?.some((message) => message.role === "assistant" && message.content === "Continued findings."));
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("migrates a legacy persisted profile to agent_type when resuming", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-subagent-legacy-profile-"));
    try {
      const registry = new SubagentTaskRegistry(workspace);
      const id = "sub_36000000-0000-4000-8000-000000000010";
      const legacy = makeRecord(id) as SubagentTaskRecord & { profile?: string };
      legacy.taskName = undefined;
      legacy.agentPath = undefined;
      legacy.profile = "coder";
      legacy.args = { task: "inspect the project", profile: "coder" } as SubagentTaskRecord["args"];
      const checkpoint: AgentMessage[] = [
        { role: "system", content: "You are a focused sub-agent." },
        { role: "user", content: "inspect the project" },
        { role: "assistant", content: "Initial findings." },
      ];
      await registry.start(legacy);
      await registry.finish(id, {
        status: "completed",
        result: "Initial findings.",
        isError: false,
        messages: checkpoint,
        runtime: undefined,
      });

      const roleLlm = makeLlmConfig({
        apiKey: "role-key",
        baseUrl: "http://role.example/v1",
        model: "role-coder-model",
      });
      let seenModel: string | undefined;
      const tool = createSubagentTool({
        parentLlm: llm,
        parentTools: [],
        taskRegistry: registry,
        sessionRoleLlmConfigs: { coder: roleLlm },
        chat: async (config) => {
          seenModel = config.model;
          return { role: "assistant", content: "Resumed findings." } satisfies AssistantMessage;
        },
      });
      const resumed = await tool.execute(
        { resumeFrom: id, message: "continue the review", runInBackground: false },
        undefined,
        { sessionId: "session-a" },
      );

      assert.equal(contentAsString(resumed.content), "Resumed findings.");
      assert.equal(seenModel, "role-coder-model");
      const final = await registry.get(id, "session-a");
      assert.equal(final?.agentType, "coder");
      assert.equal(final?.profile, undefined);
      assert.equal("profile" in (final?.args ?? {}), false);
      assert.match(final?.taskName ?? "", /^agent_[a-z0-9]+$/);
      assert.equal(final?.agentPath, `/root/${final?.taskName}`);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("recovers legacy async batch jobs and promotes profile to agent_type", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-legacy-async-job-"));
    const previousDataDir = process.env.AGENT_DATA_DIR;
    try {
      const jobsDir = join(workspace, "subagent-jobs");
      await mkdir(jobsDir, { recursive: true });
      const jobId = "saj_3f000000-0000-4000-8000-000000000001";
      await writeFile(join(jobsDir, `${jobId}.json`), JSON.stringify({
        id: jobId,
        createdAt: new Date().toISOString(),
        maxConcurrency: 1,
        ownerSessionId: "session-a",
        parentHistory: [
          { role: "system", content: "parent system" },
          { role: "user", content: "parent context" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "legacy_open_call", name: "echo", arguments: {} }],
          },
        ],
        tasks: [{
          label: "legacy",
          profile: "coder",
          task: "legacy async task",
          state: "pending",
          subagentTaskId: "sub_3f000000-0000-4000-8000-000000000011",
        }],
      }), "utf8");
      process.env.AGENT_DATA_DIR = workspace;

      const asyncBatch = await import(
        `../src/subagent/async-batch.ts?legacy-recovery=${Date.now()}`
      ) as typeof import("../src/subagent/async-batch.ts");
      let seenTask: SubagentBatchTask | undefined;
      let seenHistory: AgentMessage[] | undefined;
      await asyncBatch.resumeAsyncBatches(async (task, _deps, _taskId, parentHistory) => {
        seenTask = task;
        seenHistory = parentHistory;
        return { content: "recovered result" };
      }, jobId);

      assert.equal(seenTask?.agent_type, "coder");
      assert.equal("profile" in (seenTask ?? {}), false);
      assert.ok(seenHistory);
      assert.ok(!seenHistory.some((message) =>
        message.role === "assistant" && message.toolCalls?.some((call) => call.id === "legacy_open_call")));
      assert.ok(seenHistory.some((message) => message.role === "user" && message.content === "parent context"));

      const persisted = JSON.parse(await readFile(join(jobsDir, `${jobId}.json`), "utf8")) as {
        tasks: Array<Record<string, unknown>>;
      };
      assert.equal(persisted.tasks[0]?.agent_type, "coder");
      assert.equal("profile" in (persisted.tasks[0] ?? {}), false);
      assert.match(await asyncBatch.readAsyncBatch(jobId, false, "session-a"), /"status": "completed"/);
    } finally {
      if (previousDataDir === undefined) delete process.env.AGENT_DATA_DIR;
      else process.env.AGENT_DATA_DIR = previousDataDir;
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("claims an interrupted background task once for automatic restart", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "mini-agent-subagent-restart-"));
    try {
      const first = new SubagentTaskRegistry(workspace);
      const task = makeRecord("sub_34000000-0000-4000-8000-000000000001");
      task.status = "interrupted";
      task.messages = [{ role: "assistant", content: "checkpoint" }];
      task.workerOptions = { mode: "bypass", tools: ["read"] };
      await first.start(task);

      const restarted = new SubagentTaskRegistry(workspace);
      const claim = await restarted.claimInterruptedForRestart(task.taskId, "session-a");
      assert.equal(claim?.status, "queued");
      assert.deepEqual(claim?.messages, task.messages);
      assert.deepEqual(claim?.workerOptions, task.workerOptions);
      assert.equal(await first.claimInterruptedForRestart(task.taskId, "session-a"), undefined);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});
