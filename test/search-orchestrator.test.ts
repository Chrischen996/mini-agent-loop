/**
 * Search-then-orchestrate workflow tests — faux-LLM conventions: a dummy LLM
 * config (model "faux") plus an injected faux `chat` that returns canned
 * replies in call order.
 *
 * The faux replies model the real sequence: the planner emits a task JSON
 * array, each dispatched subagent returns findings, and the last call
 * synthesizes. Only the planner and synthesis calls are text-only; worker
 * calls are indistinguishable from them at this level, so replies are keyed by
 * call order.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeLlmConfig, type ChatFn } from "../src/llm/index.ts";
import type { AgentMessage, AssistantMessage } from "../src/types.ts";
import type { Tool, ToolProvider, ToolResult } from "../src/tools/types.ts";
import {
  buildSearchPlanPrompt,
  parseSearchPlan,
  resolveTaskModel,
  runSearchOrchestration,
  type SearchOrchestrationEvent,
} from "../src/orchestration/search-orchestrator.ts";
import { createSubagentTool } from "../src/subagent/index.ts";
import type { SubagentArgs } from "../src/subagent/types.ts";
import { createWebAccessTools } from "../src/web-access/index.ts";

// ─── Fixtures ────────────────────────────────────────────────────────────────

const dummyLlm = makeLlmConfig({
  apiKey: "test-key",
  baseUrl: "http://localhost/v1",
  model: "faux",
});

/** A tool that records every call, standing in for `web_search`. */
function createRecordingSearchTool(calls: string[]): Tool {
  return {
    name: "web_search",
    description: "Search the web.",
    parameters: { type: "object", properties: { query: { type: "string" } } },
    execute: async (args: Record<string, unknown>): Promise<ToolResult> => {
      calls.push(String(args.query ?? ""));
      return { content: `result for ${args.query}` };
    },
  };
}

function planText(tasks: Array<Record<string, unknown>>): string {
  return "```json\n" + JSON.stringify(tasks, null, 2) + "\n```";
}

/** Answer the nth subagent call with the nth scripted reply (last repeats). */
function scriptedChat(replies: string[]): ChatFn {
  let call = 0;
  return async (): Promise<AssistantMessage> => {
    const reply = replies[Math.min(call, replies.length - 1)] ?? "";
    call += 1;
    return { role: "assistant", content: reply };
  };
}

/** Reply that depends on how many subagent calls have already happened. */
function chatByCall(fn: (call: number) => string): ChatFn {
  let call = 0;
  return async (): Promise<AssistantMessage> => {
    const reply = fn(call);
    call += 1;
    return { role: "assistant", content: reply };
  };
}

function makeOptions(overrides: Record<string, unknown> = {}) {
  return {
    query: "how do AI agents do web research",
    parentLlm: dummyLlm,
    parentTools: [] as ToolProvider,
    ...overrides,
  };
}

// ─── Plan prompt ─────────────────────────────────────────────────────────────

describe("buildSearchPlanPrompt", () => {
  it("embeds the question, task cap and dynamic task_name rules", () => {
    const prompt = buildSearchPlanPrompt("compare sqlite and postgres", 4);
    assert.match(prompt, /compare sqlite and postgres/);
    assert.match(prompt, /at most 4 tasks/);
    assert.match(prompt, /dynamic `task_name`/);
    assert.match(prompt, /`root` is reserved/);
    assert.match(prompt, /"task_name": "gather_sources"/);
    assert.doesNotMatch(prompt, /profile MUST be one of|\"profile\":/);
    assert.match(prompt, /web_search/);
  });

  it("appends round feedback when the previous plan was rejected", () => {
    const prompt = buildSearchPlanPrompt(
      "q",
      2,
      '- task 1 ("t1") Invalid task_name "root": use lowercase letters, digits, and underscores only',
    );
    assert.match(prompt, /Previous round was rejected/);
    assert.match(prompt, /Invalid task_name "root"/);
  });
});

// ─── Plan parsing / validation ───────────────────────────────────────────────

describe("parseSearchPlan", () => {
  it("accepts a well-formed plan", () => {
    const outcome = parseSearchPlan(
      planText([
        { id: "t1", task_name: "gather_facts", instruction: "gather facts" },
        { id: "t2", task_name: "write_sample", instruction: "write sample", dependsOn: ["t1"], modelHint: "light" },
      ]),
      6,
    );
    assert.ok("tasks" in outcome);
    assert.equal(outcome.tasks.length, 2);
    assert.deepEqual(outcome.tasks.map((task) => task.taskName), ["gather_facts", "write_sample"]);
    assert.deepEqual(outcome.tasks[1]?.dependsOn, ["t1"]);
    assert.equal(outcome.tasks[1]?.modelHint, "light");
  });

  it("parses a bare (unfenced) JSON array", () => {
    const outcome = parseSearchPlan(
      'Here is the plan:\n[{"id":"t1","task_name":"gather_facts","instruction":"do it"}]',
      6,
    );
    assert.ok("tasks" in outcome);
    assert.equal(outcome.tasks.length, 1);
    assert.equal(outcome.tasks[0]?.taskName, "gather_facts");
  });

  it("rejects missing, reserved, invalid, and duplicate task names", () => {
    const missing = parseSearchPlan(
      planText([{ id: "t1", instruction: "do it" }]),
      6,
    );
    assert.ok("issues" in missing);
    assert.match(missing.issues.join("\n"), /task_name is required/);

    for (const badName of ["root", "team/research", ".", "..", "Mixed-Case"]) {
      const outcome = parseSearchPlan(
        planText([{ id: "t1", task_name: badName, instruction: "do it" }]),
        6,
      );
      assert.ok("issues" in outcome, `expected ${badName} to be rejected`);
      assert.match(outcome.issues.join("\n"), new RegExp(`Invalid task_name "${badName.replace(".", "\\.")}"`));
    }

    const duplicated = parseSearchPlan(
      planText([
        { id: "t1", task_name: "gather_facts", instruction: "x" },
        { id: "t2", task_name: "gather_facts", instruction: "y" },
      ]),
      6,
    );
    assert.ok("issues" in duplicated);
    assert.match(duplicated.issues.join("\n"), /duplicate task_name "gather_facts"/);
  });

  it("rejects a dependency on a task that does not exist", () => {
    const outcome = parseSearchPlan(
      planText([{ id: "t1", task_name: "gather_facts", instruction: "do it", dependsOn: ["ghost"] }]),
      6,
    );
    assert.ok("issues" in outcome);
    assert.match(outcome.issues.join("\n"), /unknown task "ghost"/);
  });

  it("rejects a self-dependency and a cycle", () => {
    const self = parseSearchPlan(
      planText([{ id: "t1", task_name: "gather_facts", instruction: "x", dependsOn: ["t1"] }]),
      6,
    );
    assert.ok("issues" in self);
    assert.match(self.issues.join("\n"), /depends on itself/);

    const cycle = parseSearchPlan(
      planText([
        { id: "a", task_name: "gather_a", instruction: "x", dependsOn: ["b"] },
        { id: "b", task_name: "gather_b", instruction: "y", dependsOn: ["a"] },
      ]),
      6,
    );
    assert.ok("issues" in cycle);
    assert.match(cycle.issues.join("\n"), /cycle/i);
  });

  it("rejects duplicate ids, missing instructions and oversized plans", () => {
    const duplicated = parseSearchPlan(
      planText([
        { id: "t1", task_name: "gather_a", instruction: "x" },
        { id: "t1", task_name: "gather_b", instruction: "y" },
      ]),
      6,
    );
    assert.ok("issues" in duplicated);
    assert.match(duplicated.issues.join("\n"), /duplicate task id "t1"/);

    const missing = parseSearchPlan(planText([{ id: "t1", task_name: "gather_facts" }]), 6);
    assert.ok("issues" in missing);
    assert.match(missing.issues.join("\n"), /no instruction/);

    const tooMany = parseSearchPlan(
      planText(Array.from({ length: 3 }, (_, i) => ({ id: `t${i}`, task_name: `gather_${i}`, instruction: "x" }))),
      2,
    );
    assert.ok("issues" in tooMany);
    assert.match(tooMany.issues.join("\n"), /at most 2 tasks, got 3/);
  });

  it("reports non-array output instead of throwing", () => {
    const outcome = parseSearchPlan("I could not produce a plan.", 6);
    assert.ok("issues" in outcome);
    assert.match(outcome.issues.join("\n"), /not a JSON array/);
  });
});

// ─── Model resolution ────────────────────────────────────────────────────────

describe("resolveTaskModel", () => {
  const models = [
    { id: "claude-sonnet-4-6", provider: "anthropic", name: "Claude Sonnet 4.6" },
    { id: "acme-reasoner-9", provider: "mythirdparty", name: "Acme Reasoner 9" },
  ];

  it("resolves a qualified provider/model reference", () => {
    assert.equal(resolveTaskModel("mythirdparty/acme-reasoner-9", models), "mythirdparty/acme-reasoner-9");
  });

  it("resolves by bare id and by fuzzy name", () => {
    assert.equal(resolveTaskModel("claude-sonnet-4-6", models), "anthropic/claude-sonnet-4-6");
    assert.equal(resolveTaskModel("Acme Reasoner 9", models), "mythirdparty/acme-reasoner-9");
  });

  it("returns undefined for an unknown reference", () => {
    assert.equal(resolveTaskModel("does-not-exist", models), undefined);
    assert.equal(resolveTaskModel(undefined, models), undefined);
  });
});

// ─── End-to-end workflow ─────────────────────────────────────────────────────

describe("runSearchOrchestration", () => {
  const plan = planText([
    { id: "t1", task_name: "gather_facts", instruction: "gather facts", modelHint: "light" },
    { id: "t2", task_name: "check_claim", instruction: "check the claim", dependsOn: ["t1"] },
  ]);

  it("plans, dispatches and synthesizes", async () => {
    const chat = scriptedChat([plan, "FINDINGS-T1", "FINDINGS-T2", "SYNTHESIZED-ANSWER"]);
    const result = await runSearchOrchestration(makeOptions({ chat }));

    assert.equal(result.planRounds, 1);
    assert.deepEqual(result.tasks.map((t) => t.id), ["t1", "t2"]);
    assert.equal(result.results.length, 2);
    assert.ok(result.results.every((r) => r.status === "done"));
    assert.match(result.answer, /SYNTHESIZED-ANSWER/);
  });

  it("passes a dependency's output to the dependent task", async () => {
    const seen: string[] = [];
    const chat: ChatFn = async (_config, messages: AgentMessage[]): Promise<AssistantMessage> => {
      const text = messages
        .map((message) => (typeof message.content === "string" ? message.content : ""))
        .join("\n");
      const reply = seen.length === 0 ? plan : `worker-${seen.length}`;
      seen.push(text);
      return { role: "assistant", content: reply };
    };
    const result = await runSearchOrchestration(makeOptions({ chat }));
    assert.ok(result.tasks.length === 2);
    // The t2 call carries t1's findings in its shared context.
    assert.match(seen.join("\n"), /worker-1/);
  });

  it("applies modelMapping for a modelHint and reports the model", async () => {
    const chat = scriptedChat([plan, "a", "b", "merged"]);
    const result = await runSearchOrchestration(makeOptions({
      chat,
      modelMapping: { light: "mythirdparty/acme-reasoner-9" },
    }));
    const withHint = result.results.find((entry) => entry.id === "t1");
    assert.equal(withHint?.model, "mythirdparty/acme-reasoner-9");
  });

  it("resolves a task's explicit model against the supplied catalog", async () => {
    const explicit = planText([
      { id: "t1", task_name: "gather_facts", instruction: "gather", model: "Acme Reasoner 9" },
    ]);
    const chat = scriptedChat([explicit, "findings", "merged"]);
    const result = await runSearchOrchestration(makeOptions({
      chat,
      models: [{ id: "acme-reasoner-9", provider: "mythirdparty", name: "Acme Reasoner 9" }],
    }));
    assert.equal(result.results[0]?.model, "mythirdparty/acme-reasoner-9");
  });

  it("does not forward an unresolvable model, and reports it", async () => {
    // An unresolved id would otherwise reach switchLlmModel and silently fall
    // back to the default OpenAI endpoint with an unrelated key.
    const explicit = planText([
      { id: "t1", task_name: "gather_facts", instruction: "gather", model: "hallucinated-9" },
    ]);
    const chat = scriptedChat([explicit, "findings", "merged"]);
    const events: Array<{ type: string; model?: string; modelUnresolved?: string }> = [];
    const result = await runSearchOrchestration(makeOptions({
      chat,
      models: [{ id: "acme-reasoner-9", provider: "mythirdparty" }],
      onEvent: (event: { type: string }) => events.push(event as { type: string }),
    }));

    assert.equal(result.results[0]?.model, undefined, "no model should be forwarded");
    const dispatch = events.find((event) => event.type === "dispatch");
    assert.equal(dispatch?.modelUnresolved, "hallucinated-9");
    assert.equal(dispatch?.model, undefined);
  });

  it("resolves model hints only through the supplied mapping", async () => {
    const chat = scriptedChat([plan, "a", "b", "merged"]);
    const result = await runSearchOrchestration(makeOptions({
      chat,
      // No modelMapping supplied: the "light" hint must not invent a model.
    }));
    assert.ok(result.results.every((entry) => entry.model === undefined));
  });

  it("retries planning once and feeds back the validation issues", async () => {
    const bad = planText([{ id: "t1", task_name: "root", instruction: "x" }]);
    const good = planText([{ id: "t1", task_name: "gather_facts", instruction: "x" }]);
    const prompts: string[] = [];
    const chat: ChatFn = async (_config, messages: AgentMessage[]): Promise<AssistantMessage> => {
      const text = messages
        .map((message) => (typeof message.content === "string" ? message.content : ""))
        .join("\n");
      prompts.push(text);
      if (prompts.length === 1) return { role: "assistant", content: bad };
      if (prompts.length === 2) return { role: "assistant", content: good };
      return { role: "assistant", content: "final" };
    };
    const result = await runSearchOrchestration(makeOptions({ chat }));

    assert.equal(result.planRounds, 2);
    assert.deepEqual(result.tasks.map((t) => t.id), ["t1"]);
    // The rejection reason is echoed into the second planning prompt.
    assert.match(prompts[1] ?? "", /Invalid task_name "root"/);
  });

  it("returns no answer when planning never produces a valid plan", async () => {
    const chat = scriptedChat(["not a plan at all"]);
    const result = await runSearchOrchestration(makeOptions({ chat }));
    assert.equal(result.tasks.length, 0);
    assert.equal(result.answer, "");
    assert.equal(result.planRounds, 2);
  });

  it("honors planOnly by skipping dispatch", async () => {
    const chat = scriptedChat([plan, "should-not-be-called"]);
    const result = await runSearchOrchestration(makeOptions({ chat, planOnly: true }));
    assert.equal(result.tasks.length, 2);
    assert.equal(result.results.length, 0);
    assert.equal(result.answer, "");
  });

  it("keeps other tasks running when one fails", async () => {
    const parallel = planText([
      { id: "ok", task_name: "fine_task", instruction: "fine" },
      { id: "bad", task_name: "boom_task", instruction: "boom" },
    ]);
    // A subagent call fails when its output is an error; simulate by having the
    // chat throw for the "bad" task.
    let call = 0;
    const chat: ChatFn = async (_config, messages: AgentMessage[]): Promise<AssistantMessage> => {
      call += 1;
      if (call === 1) return { role: "assistant", content: parallel };
      const text = messages
        .map((message) => (typeof message.content === "string" ? message.content : ""))
        .join("\n");
      if (text.includes("boom")) throw new Error("subagent exploded");
      return { role: "assistant", content: call === 4 ? "merged" : "fine-output" };
    };
    const result = await runSearchOrchestration(makeOptions({ chat }));

    const ok = result.results.find((entry) => entry.id === "ok");
    const bad = result.results.find((entry) => entry.id === "bad");
    assert.equal(ok?.status, "done");
    assert.equal(bad?.status, "failed");
    assert.match(bad?.error ?? "", /exploded/);
  });

  it("emits plan, dispatch with taskName, done and synthesize events", async () => {
    const events: SearchOrchestrationEvent[] = [];
    const chat = scriptedChat([plan, "a", "b", "merged"]);
    await runSearchOrchestration(makeOptions({
      chat,
      onEvent: (event: SearchOrchestrationEvent) => events.push(event),
    }));
    assert.ok(events.some((event) => event.type === "plan"));
    const dispatches = events.filter((event) => event.type === "dispatch");
    assert.deepEqual(dispatches.map((event) => event.id), ["t1", "t2"]);
    assert.deepEqual(dispatches.map((event) => event.taskName), ["gather_facts", "check_claim"]);
    assert.ok(events.some((event) => event.type === "done" && event.id === "t1"));
    assert.ok(events.some((event) => event.type === "synthesize"));
  });

  it("spawns planner, tasks, and synthesizer with task_name/message and no legacy fields", async () => {
    const calls: SubagentArgs[] = [];
    const subagent: Tool<SubagentArgs> = {
      name: "subagent",
      description: "fake dynamic subagent",
      parameters: {
        type: "object",
        properties: {
          task_name: { type: "string" },
          message: { type: "string" },
        },
        required: ["task_name", "message"],
      },
      execute: async (args) => {
        calls.push(args);
        const message = args.message ?? args.task ?? "";
        if (message.includes("Break the user's question")) return { content: plan };
        if (message.includes("Answer the question by merging")) return { content: "merged answer" };
        return { content: `finding for ${args.task_name}` };
      },
    };

    const result = await runSearchOrchestration(makeOptions({ subagent }));

    assert.equal(result.answer, "merged answer");
    assert.deepEqual(
      calls.map((call) => call.task_name),
      ["planner_1", "gather_facts", "check_claim", "synthesizer"],
    );
    for (const call of calls) {
      assert.equal(typeof call.message, "string");
      assert.equal(call.fork_turns, "none");
      assert.ok(call.tools?.includes("web_search"));
      assert.equal("profile" in call, false);
      assert.equal("maxTurns" in call, false);
    }
    assert.deepEqual(calls.map((call) => call.agent_type), ["planner", "researcher", "researcher", "synthesizer"]);
  });

  it("runs tasks in dependency order", async () => {
    const order: string[] = [];
    const chat: ChatFn = async (_config, messages: AgentMessage[]): Promise<AssistantMessage> => {
      const text = messages
        .map((message) => (typeof message.content === "string" ? message.content : ""))
        .join("\n");
      if (order.length === 0) {
        order.push("plan");
        return { role: "assistant", content: plan };
      }
      if (text.includes("gather facts")) order.push("t1");
      else if (text.includes("check the claim")) order.push("t2");
      else order.push("synthesize");
      return { role: "assistant", content: "out" };
    };
    await runSearchOrchestration(makeOptions({ chat }));
    assert.deepEqual(order, ["plan", "t1", "t2", "synthesize"]);
  });
});

// ─── Tool reachability (regression guard) ────────────────────────────────────

describe("explicit web allowlist reachability", () => {
  /**
   * The search workflow grants web access explicitly through SubagentArgs.tools.
   * Assert those tools reach the child loop without reintroducing profiles.
   */
  it("grants web_search to the subagent's tool set", async () => {
    const webTools = createWebAccessTools(process.cwd());
    const granted: string[][] = [];
    let call = 0;
    const chat: ChatFn = async (
      _config: unknown,
      _messages: AgentMessage[],
      tools?: Tool[],
    ): Promise<AssistantMessage> => {
      call += 1;
      granted.push((tools ?? []).map((tool) => tool.name));
      if (call === 1) {
        return {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "c1", name: "web_search", arguments: { query: "q" } }],
        };
      }
      return { role: "assistant", content: "findings with https://example.com" };
    };

    const tool = createSubagentTool({
      parentLlm: dummyLlm,
      parentTools: webTools,
      chat: chat as ChatFn,
    });
    const result = await tool.execute({
      task_name: "web_researcher",
      message: "research this",
      tools: ["web_search", "fetch_content"],
    });

    assert.notEqual(result.isError, true);
    assert.ok(granted.length > 0, "the subagent loop should have run");
    assert.ok(
      granted[0]?.includes("web_search"),
      `web_search must reach the subagent; got ${granted[0]?.join(", ")}`,
    );
    assert.ok(granted[0]?.includes("fetch_content"));
  });

  it("keeps write and command tools away from an explicit web allowlist", async () => {
    const parentTools: Tool[] = [
      ...createWebAccessTools(process.cwd()),
      {
        name: "bash",
        description: "run a command",
        parameters: { type: "object", properties: { command: { type: "string" } } },
        execute: async (): Promise<ToolResult> => ({ content: "ok" }),
      } as Tool,
      {
        name: "write",
        description: "write a file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
        execute: async (): Promise<ToolResult> => ({ content: "ok" }),
      } as Tool,
    ];

    const granted: string[][] = [];
    let call = 0;
    const chat: ChatFn = async (
      _config: unknown,
      _messages: AgentMessage[],
      tools?: Tool[],
    ): Promise<AssistantMessage> => {
      call += 1;
      granted.push((tools ?? []).map((tool) => tool.name));
      return { role: "assistant", content: "done" };
    };

    const tool = createSubagentTool({
      parentLlm: dummyLlm,
      parentTools,
      chat: chat as ChatFn,
    });
    await tool.execute({
      task_name: "web_researcher",
      message: "research this",
      tools: ["web_search", "fetch_content"],
    });

    const names = granted[0] ?? [];
    assert.ok(!names.includes("bash"), "bash must not be granted");
    assert.ok(!names.includes("write"), "write must not be granted");
    assert.ok(names.includes("web_search"), "web_search must still be granted");
  });
});
