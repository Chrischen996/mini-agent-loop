import assert from "node:assert/strict";
import { test } from "node:test";
import { makeLlmConfig } from "../src/llm/index.ts";
import { ToolExecutionBroker } from "../src/runtime/tool-execution-broker.ts";
import { shouldUseLoopWorker } from "../src/tui/session/loop-worker-eligibility.ts";

const llm = makeLlmConfig({ apiKey: "test", baseUrl: "http://localhost/v1", model: "faux" });
const base = {
  envValue: "1",
  goalSession: false,
  vision: false,
  autoCheckpoint: false,
  llm,
  runtimeRef: {},
};

test("enables the worker only for the explicit flag and serializable turn", () => {
  assert.equal(shouldUseLoopWorker(base), true);
  assert.equal(shouldUseLoopWorker({ ...base, envValue: undefined }), false);
  assert.equal(shouldUseLoopWorker({ ...base, envValue: "0" }), false);
});

test("falls back for turns with main-thread-only behavior", () => {
  assert.equal(shouldUseLoopWorker({ ...base, goalSession: true }), false);
  assert.equal(shouldUseLoopWorker({ ...base, vision: true }), false);
  assert.equal(shouldUseLoopWorker({ ...base, autoCheckpoint: true }), false);
  assert.equal(shouldUseLoopWorker({ ...base, permissionMode: "ask" }), false);
  assert.equal(shouldUseLoopWorker({ ...base, llm: { ...llm, getApiKey: () => "dynamic" } }), false);
  assert.equal(
    shouldUseLoopWorker({ ...base, runtimeRef: { toolExecutionBroker: new ToolExecutionBroker() } }),
    false,
  );
  assert.equal(
    shouldUseLoopWorker({ ...base, runtimeRef: { onToolExecutionAudit: () => undefined } }),
    false,
  );
  assert.equal(
    shouldUseLoopWorker({
      ...base,
      runtimeRef: { globalBudgetState: { used: 0, tokenLedger: { readTokens: async () => 0, consumeTokens: async () => 0 } } },
    }),
    false,
  );
  assert.equal(
    shouldUseLoopWorker({ ...base, runtimeRef: { globalBudgetState: { used: 0, limit: 100 } } }),
    false,
  );
});
