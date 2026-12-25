/**
 * Tests for subagent delegation improvements:
 * 1. Execution summary is included in subagent result
 * 2. System prompt contains clear delegation guidelines
 * 3. Auto-preflight scoring covers new patterns
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildCoordinatorPromptFragment,
  buildPreflightTask,
  decideAutoSubagent,
} from "../src/subagent/auto.ts";
import { buildSystemPrompt } from "../src/loop.ts";

describe("subagent delegation improvements", () => {
  describe("auto-preflight decision triggers", () => {
    it("scores high for multi-step code tasks", () => {
      const text = "请帮我分析这个项目的代码结构，然后创建一个新组件，最后运行测试";
      const decision = decideAutoSubagent(text);
      assert.ok(decision.shouldDelegate, "should delegate multi-step code task");
      assert.ok(decision.coordinatorMode, "should enter coordinator mode");
      assert.ok(decision.score >= 2, `score ${decision.score} should be >= 2`);
      assert.equal(decision.taskName, "preflight");
      assert.match(decision.task, /preflight child agent/i);
      assert.doesNotMatch(decision.task, /researcher subagent|coder subagent/i);
    });

    it("scores high for investigation/review tasks", () => {
      // Must hit enough patterns to reach minScore=2: investigation + code + multi-step
      const text = "请帮我分析这个项目的主模块，然后排查潜在的 bugs 并给出改进建议";
      const decision = decideAutoSubagent(text);
      assert.ok(decision.shouldDelegate, `should delegate investigation task, got score=${decision.score} reasons=${JSON.stringify(decision.reasons)}`);
      assert.equal(decision.taskName, "preflight");
    });

    it("keeps review requests on the generic preflight task name", () => {
      const text = "请对这个项目的主模块做代码审查，检查潜在问题并给出建议";
      const decision = decideAutoSubagent(text);
      assert.ok(decision.shouldDelegate, `score=${decision.score} reasons=${JSON.stringify(decision.reasons)}`);
      assert.equal(decision.taskName, "preflight");
      assert.doesNotMatch(decision.task, /reviewer subagent/i);
    });

    it("does not trigger for simple single-step tasks", () => {
      const text = "读一下 package.json";
      const decision = decideAutoSubagent(text);
      assert.ok(!decision.shouldDelegate, "should NOT delegate simple read task");
    });

    it("scores high for long prompts with code context", () => {
      // Long text alone is +1; add code keyword to reach threshold
      const longText = "A".repeat(501) + " 请分析这个项目的代码结构";
      const decision = decideAutoSubagent(longText);
      assert.ok(decision.shouldDelegate, `should delegate long code prompt, got score=${decision.score}`);
    });

    it("scores highest for explicit delegation signals", () => {
      const text = "请用一个子agent来处理这个任务：分析项目结构";
      const decision = decideAutoSubagent(text);
      assert.ok(decision.shouldDelegate);
      assert.ok(decision.score >= 2, "explicit delegation should score >= 2");
    });
  });

  describe("system prompt encourages orchestration", () => {
    it("mentions orchestrator preference and subagent tools", () => {
      const prompt = buildSystemPrompt("bypass");
      assert.match(prompt, /orchestrator/i);
      assert.match(prompt, /spawn_agent/);
      assert.match(prompt, /subagent_batch/);
      assert.match(prompt, /Delegate when/i);
      assert.match(prompt, /Handle directly only/i);
    });

    it("builds an active coordinator fragment with exploration budget", () => {
      const fragment = buildCoordinatorPromptFragment({
        preflightExecuted: true,
        maxDirectExploration: 2,
      });
      assert.match(fragment, /Coordinator Mode/);
      assert.match(fragment, /preflight child agent already ran/i);
      assert.match(fragment, /At most 2 direct exploration/);
      assert.match(fragment, /spawn_agent/);
      assert.match(fragment, /subagent_batch/);
      assert.doesNotMatch(fragment, /coder|researcher|reviewer/i);
    });

    it("builds one focused generic preflight task", () => {
      const preflight = buildPreflightTask("分析这个仓库结构并总结关键模块");
      assert.match(preflight, /preflight child agent/i);
      assert.match(preflight, /plain-text findings summary/i);
      assert.match(preflight, /分析这个仓库结构并总结关键模块/);
      assert.doesNotMatch(preflight, /researcher subagent|coder subagent|reviewer subagent/i);
    });
  });
});
