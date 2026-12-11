import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { planGrowthWaves, validateGrowthRequest } from "../src/subagent/growth.ts";
import type { SubagentBatchTask } from "../src/subagent/types.ts";
import { createSubagentBatchTool } from "../src/subagent/index.ts";
import { makeLlmConfig } from "../src/llm/index.ts";

const dummyLlm = makeLlmConfig({
  apiKey: "test-key",
  baseUrl: "http://localhost/v1",
  model: "faux",
});

describe("subagent growth planning", () => {
  it("compiles a bounded 1 -> 2 -> 4 wave DAG", () => {
    const result = planGrowthWaves({
      rootTask: "audit the repository",
      growthFactor: 2,
      maxWaves: 3,
      maxTotalChildren: 7,
    });

    assert.deepEqual(result, {
      tasks: [
        {
          label: "growth-root",
          task: "audit the repository",
          dependsOn: [],
          sharedContext: "Growth wave 1 of 3.",
        },
        {
          label: "growth-w2-n1",
          task: "audit the repository\n\nParent finding from growth-root:\n<growth-root result>",
          dependsOn: ["growth-root"],
          sharedContext: "Growth wave 2 of 3.",
        },
        {
          label: "growth-w2-n2",
          task: "audit the repository\n\nParent finding from growth-root:\n<growth-root result>",
          dependsOn: ["growth-root"],
          sharedContext: "Growth wave 2 of 3.",
        },
        {
          label: "growth-w3-n1",
          task: "audit the repository\n\nParent finding from growth-w2-n1:\n<growth-w2-n1 result>",
          dependsOn: ["growth-w2-n1"],
          sharedContext: "Growth wave 3 of 3.",
        },
        {
          label: "growth-w3-n2",
          task: "audit the repository\n\nParent finding from growth-w2-n1:\n<growth-w2-n1 result>",
          dependsOn: ["growth-w2-n1"],
          sharedContext: "Growth wave 3 of 3.",
        },
        {
          label: "growth-w3-n3",
          task: "audit the repository\n\nParent finding from growth-w2-n2:\n<growth-w2-n2 result>",
          dependsOn: ["growth-w2-n2"],
          sharedContext: "Growth wave 3 of 3.",
        },
        {
          label: "growth-w3-n4",
          task: "audit the repository\n\nParent finding from growth-w2-n2:\n<growth-w2-n2 result>",
          dependsOn: ["growth-w2-n2"],
          sharedContext: "Growth wave 3 of 3.",
        },
      ] satisfies SubagentBatchTask[],
      waves: [
        ["growth-root"],
        ["growth-w2-n1", "growth-w2-n2"],
        ["growth-w3-n1", "growth-w3-n2", "growth-w3-n3", "growth-w3-n4"],
      ],
      truncated: false,
    });
  });

  it("truncates the final wave to the total-child cap", () => {
    const result = planGrowthWaves({
      rootTask: "review",
      growthFactor: 3,
      maxWaves: 3,
      maxTotalChildren: 5,
    });

    assert.equal(result.tasks.length, 5);
    assert.deepEqual(result.waves, [["growth-root"], ["growth-w2-n1", "growth-w2-n2", "growth-w2-n3"], ["growth-w3-n1"]]);
    assert.equal(result.truncated, true);
  });

  it("rejects growth requests that exceed hard caps", () => {
    const rootTask = "audit";
    assert.match(validateGrowthRequest({ rootTask, growthFactor: 11, maxWaves: 2, maxTotalChildren: 20 })!, /growthFactor/);
    assert.match(validateGrowthRequest({ rootTask, growthFactor: 2, maxWaves: 7, maxTotalChildren: 20 })!, /maxWaves/);
    assert.match(validateGrowthRequest({ rootTask, growthFactor: 2, maxWaves: 3, maxTotalChildren: 11 })!, /maxTotalChildren/);
    assert.match(validateGrowthRequest({ rootTask, growthFactor: 1, maxWaves: 1, maxTotalChildren: 1 })!, /growthFactor/);
    assert.equal(validateGrowthRequest({ rootTask, growthFactor: 2, maxWaves: 3, maxTotalChildren: 7 }), undefined);
  });

  it("rejects an empty root task", () => {
    assert.match(validateGrowthRequest({
      rootTask: "   ",
      growthFactor: 2,
      maxWaves: 2,
      maxTotalChildren: 3,
    })!, /rootTask/);
  });

  it("propagates worktree isolation to every generated task", () => {
    const result = planGrowthWaves({
      rootTask: "implement feature",
      growthFactor: 2,
      maxWaves: 2,
      maxTotalChildren: 3,
      isolation: "worktree",
    });

    assert.deepEqual(result.tasks.map((task) => task.isolation), ["worktree", "worktree", "worktree"]);
  });
});

describe("subagent growth batch tool", () => {
  it("advertises growth caps in the batch tool schema", () => {
    const tool = createSubagentBatchTool({
      parentLlm: dummyLlm,
      parentTools: [],
    });
    const growthSchema = (tool.parameters.properties as Record<string, Record<string, unknown>>).growth;

    assert.equal(growthSchema?.type, "object");
    const properties = growthSchema.properties as Record<string, Record<string, unknown>>;
    assert.equal(properties.growthFactor?.minimum, 2);
    assert.equal(properties.growthFactor?.maximum, 10);
    assert.equal(properties.maxWaves?.minimum, 1);
    assert.equal(properties.maxWaves?.maximum, 5);
    assert.equal(properties.maxTotalChildren?.maximum, 10);
    assert.equal(properties.rootTask?.type, "string");
    assert.equal(properties.maxWaves?.type, "integer");
    assert.equal(properties.maxTotalChildren?.type, "integer");
    assert.deepEqual(properties.isolation?.enum, ["none", "worktree"]);
    assert.deepEqual(growthSchema.required, ["rootTask", "growthFactor", "maxWaves", "maxTotalChildren"]);
    assert.equal(growthSchema.additionalProperties, false);
  });

  it("runs planned growth DAG through the batch tool", async () => {
    const { contentAsString } = await import("../src/content.ts");
    const started: string[] = [];
    const tool = createSubagentBatchTool({
      parentLlm: dummyLlm,
      parentTools: [],
      chat: async (_config, messages) => {
        const userText = contentAsString(messages.find((message) => message.role === "user")?.content ?? "");
        started.push(userText);
        return { role: "assistant", content: `summary for ${started.length}` };
      },
    });

    const result = await tool.execute({
      growth: {
        rootTask: "audit repository",
        growthFactor: 2,
        maxWaves: 2,
        maxTotalChildren: 3,
      },
    });

    assert.equal(result.isError, undefined);
    assert.equal(started.length, 3);
    assert.match(String(result.content), /growth-root/);
    assert.match(String(result.content), /growth-w2-n1/);
    assert.match(String(result.content), /growth-w2-n2/);
    const structured = result.structuredContent as { growth?: { truncated?: boolean; waves?: string[][] } };
    assert.equal(structured.growth?.truncated, false);
    assert.deepEqual(structured.growth?.waves, [["growth-root"], ["growth-w2-n1", "growth-w2-n2"]]);
  });

  it("rejects invalid growth requests before any subagent starts", async () => {
    let starts = 0;
    const tool = createSubagentBatchTool({
      parentLlm: dummyLlm,
      parentTools: [],
      chat: async () => {
        starts += 1;
        return { role: "assistant", content: "should not start" };
      },
    });

    const result = await tool.execute({
      growth: { rootTask: "audit", growthFactor: 1, maxWaves: 2, maxTotalChildren: 3 },
    });

    assert.equal(result.isError, true);
    assert.equal(starts, 0);
    assert.match(String(result.content), /growthFactor/);
  });
});
