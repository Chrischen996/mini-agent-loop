import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import {
  JobManager,
  JobStore,
  PermissionManager,
  SubagentTaskRegistry,
  createAgentServer,
  createAllTools,
  createDefaultTools,
  createSubagentBatchTool,
  createSubagentTool,
  createSubagentTaskId,
  createSubagentTaskTools,
  createTools,
  makeLlmConfig,
  submitAsyncBatch,
  runAgentLoop,
  runAgentTurn,
} from "../src/index.ts";

describe("public SDK entry", () => {
  it("exports agent, tool, server, subagent, and orchestration entry points", () => {
    assert.equal(typeof runAgentLoop, "function");
    assert.equal(typeof runAgentTurn, "function");
    assert.equal(typeof createTools, "function");
    assert.equal(typeof createAllTools, "function");
    assert.equal(typeof createDefaultTools, "function");
    assert.equal(typeof createAgentServer, "function");
    assert.equal(typeof makeLlmConfig, "function");
    assert.equal(typeof createSubagentTool, "function");
    assert.equal(typeof createSubagentBatchTool, "function");
    assert.equal(typeof JobManager, "function");
    assert.equal(typeof JobStore, "function");
    assert.equal(typeof PermissionManager, "function");
    assert.equal(typeof SubagentTaskRegistry, "function");
    assert.equal(typeof createSubagentTaskId, "function");
    assert.equal(typeof createSubagentTaskTools, "function");
    assert.equal(typeof submitAsyncBatch, "function");
  });

  it("publishes an ESM root entry with generated TypeScript declarations", async () => {
    const packageJson = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as {
      main?: string;
      types?: string;
      exports?: Record<string, string | { import?: string; types?: string }>;
    };
    assert.equal(packageJson.main, "./dist/index.js");
    assert.equal(packageJson.types, "./dist/types/index.d.ts");
    assert.deepEqual(packageJson.exports?.["."], {
      types: "./dist/types/index.d.ts",
      import: "./dist/index.js",
    });
    assert.equal(packageJson.exports?.["./dist/*"], "./dist/*");
    assert.equal(packageJson.exports?.["./skills/*"], "./skills/*");
  });
});
