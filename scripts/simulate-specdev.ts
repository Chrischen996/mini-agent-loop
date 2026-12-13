/**
 * End-to-end simulation of the `/specdev` flow through the refactored
 * executors: approval gate → coder binding → fresh run → gap report →
 * budget gate → successful continuation → error path.
 *
 * Runs entirely against a temp workspace with a scripted `subagent` stub, so
 * no provider key and no real sub-agent is needed.
 *
 *   node --import tsx scripts/simulate-specdev.ts
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

import { createAndSavePlan, loadPlanDocument, updatePlanDocument } from "../src/plan/index.ts";
import { PermissionManager } from "../src/permissions.ts";
import { makeLlmConfig } from "../src/llm/index.ts";
import type { CriterionJudgementSnapshot } from "../src/plan/document.ts";
import { runSpecCommand } from "../src/tui/requirement-commands.ts";
import { runSpecContinueCommand } from "../src/tui/requirement-continue.ts";
import type { SpecRunDeps } from "../src/tui/requirement-commands.ts";
import type { TuiAction } from "../src/tui/state.ts";
import type { AgentMessage } from "../src/types.ts";

const coderLlm = () =>
  makeLlmConfig({ apiKey: "k", baseUrl: "http://localhost/v1", model: "coder-faux" });

type Call = { profile?: string; task: string };

function verdict(criteria: string[], pass: boolean, evidence: string): string {
  return (
    "```json\n" +
    JSON.stringify(criteria.map((criterion) => ({ criterion, passed: pass, evidence }))) +
    "\n```"
  );
}

/** Partial verdict: pass the listed criteria, fail the rest. */
function partialVerdict(criteria: string[], passing: string[]): string {
  return (
    "```json\n" +
    JSON.stringify(
      criteria.map((criterion) => ({
        criterion,
        passed: passing.includes(criterion),
        evidence: passing.includes(criterion) ? "verified in src/a.ts" : "missing test coverage",
      })),
    ) +
    "\n```"
  );
}

const line = (char = "─") => char.repeat(78);
const heading = (text: string) => {
  console.log(`\n${line()}\n${text}\n${line()}`);
};

function printPlanState(label: string, requirement: Awaited<ReturnType<typeof loadPlanDocument>>["requirement"]) {
  console.log(`  ${label}`);
  if (!requirement) {
    console.log("    (no requirement state)");
    return;
  }
  console.log(`    phase    : ${requirement.phase}`);
  console.log(`    round    : ${requirement.round} / ${requirement.maxRounds}`);
  console.log(`    criteria : ${requirement.criteria.length}`);
  for (const judgement of requirement.judgements ?? []) {
    console.log(`      [${judgement.passed ? "PASS" : "FAIL"}] ${judgement.criterion} — ${judgement.evidence}`);
  }
}

function buildDeps(input: {
  cwd: string;
  actions: TuiAction[];
  calls: Call[];
  manager: PermissionManager;
  historyRef: { current: AgentMessage[] };
  respond: (call: Call) => { content: string; isError?: boolean };
  localRoleLlmConfigsRef?: SpecRunDeps["localRoleLlmConfigsRef"];
}): SpecRunDeps {
  return {
    cwd: input.cwd,
    dispatch: (action: TuiAction) => input.actions.push(action),
    setInput: () => {},
    historyRef: input.historyRef,
    localRoleLlmConfigsRef: input.localRoleLlmConfigsRef ?? { current: { coder: coderLlm() } },
    getPermissionManager: () => input.manager,
    runDirectToolRef: async (toolName, args) => {
      const call: Call = {
        profile: typeof args.profile === "string" ? args.profile : undefined,
        task: typeof args.task === "string" ? args.task : "",
      };
      input.calls.push(call);
      const reply = input.respond(call);
      return { result: { content: reply.content, isError: reply.isError === true } };
    },
    persistSessionSnapshot: async () => {},
  };
}

function drainNotices(actions: TuiAction[]): string[] {
  const out: string[] = [];
  for (const action of actions) {
    if (action.type === "ADD_NOTICE") {
      const body = action.text.split("\n").slice(0, 2).join(" / ");
      out.push(`  ▸ [${action.title ?? "notice"}] ${body}`);
    }
  }
  return out;
}

function drainModes(actions: TuiAction[]): string[] {
  const out: string[] = [];
  for (const action of actions) {
    if (action.type === "SET_PERMISSION_MODE") out.push(action.mode);
  }
  return out;
}

/** Print both channels, then clear the recorded actions. */
function report(actions: TuiAction[], manager: PermissionManager): void {
  const modes = drainModes(actions);
  const notices = drainNotices(actions);
  console.log("  权限模式变化:", modes.join(" → ") || "(none)");
  console.log("  当前权限模式:", manager.getMode());
  for (const notice of notices) console.log(notice);
  actions.length = 0;
}

function noticeTexts(actions: TuiAction[]): string[] {
  return actions.flatMap((action) =>
    action.type === "ADD_NOTICE" ? [action.text] : [],
  );
}

async function main(): Promise<void> {
  const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-specdev-sim-"));
  const previousStore = process.env.MINI_AGENT_MODEL_CONFIG;
  process.env.MINI_AGENT_MODEL_CONFIG = path.join(cwd, "models.json");

  const criteria = [
    "src/a.ts 导出 greet(name)",
    "greet 有覆盖测试",
    "npm test 通过",
  ];

  try {
    heading("STEP 0 · 保存 spec（/specdev <需求> 的产物）");
    await createAndSavePlan(
      cwd,
      "给 a.ts 加一个 greet 函数",
      [
        "## 需求",
        "- 给 src/a.ts 加一个 greet(name) 函数，返回问候语",
        "",
        "## 验收标准",
        ...criteria.map((criterion) => `- [ ] ${criterion}`),
        "",
        "## 文件",
        "- src/a.ts",
        "- test/a.test.ts",
      ].join("\n"),
      { autoApprove: true, approvedBy: "sim" },
    );
    printPlanState("保存后：", (await loadPlanDocument(cwd))?.requirement);

    const manager = new PermissionManager("plan");
    const actions: TuiAction[] = [];
    const calls: Call[] = [];
    const historyRef: { current: AgentMessage[] } = { current: [] };

    heading("STEP 0a · 未批准 spec 必须被拦截");
    await createAndSavePlan(
      cwd,
      "pending spec",
      "## 验收标准\n- [ ] pending spec cannot execute",
      { autoApprove: false },
    );
    await runSpecCommand(buildDeps({
      cwd,
      actions,
      calls,
      manager,
      historyRef,
      respond: () => ({ content: "should not run" }),
    }));
    assert.equal(calls.length, 0, "unapproved spec must not launch subagents");
    assert.match(noticeTexts(actions).join("\n"), /\/plan-approve/);
    report(actions, manager);

    await createAndSavePlan(
      cwd,
      "给 a.ts 加一个 greet 函数",
      [
        "## 需求",
        "- 给 src/a.ts 加一个 greet(name) 函数，返回问候语",
        "",
        "## 验收标准",
        ...criteria.map((criterion) => `- [ ] ${criterion}`),
        "",
        "## 文件",
        "- src/a.ts",
        "- test/a.test.ts",
      ].join("\n"),
      { autoApprove: true, approvedBy: "sim" },
    );

    // ── Round 1: coder runs, reviewer reports one failing criterion ────────
    heading("STEP 1 · 首次运行 /specdev（2 轮后 1 条未通过 → gap report）");
    let reviewRound = 0;
    await runSpecCommand(
      buildDeps({
        cwd,
        actions,
        calls,
        manager,
        historyRef,
        respond: (call) => {
          if (call.profile === "reviewer") {
            reviewRound += 1;
            // Round 1: the third criterion has no test yet.
            return { content: partialVerdict(criteria, criteria.slice(0, 2)) };
          }
          return { content: "实现了 greet()，补了 2 个测试" };
        },
      }),
    );
    report(actions, manager);
    console.log("  subagent 调用:", calls.map((c) => c.profile).join(" → "));
    printPlanState("运行后：", (await loadPlanDocument(cwd))?.requirement);

    calls.length = 0;
    heading("STEP 1a · 缺 coder 模型不得覆盖 gap-report");
    await runSpecCommand(buildDeps({
      cwd,
      actions,
      calls,
      manager,
      historyRef,
      localRoleLlmConfigsRef: { current: {} },
      respond: () => ({ content: "should not run" }),
    }));
    assert.equal(calls.length, 0, "missing coder model must not launch subagents");
    assert.equal((await loadPlanDocument(cwd))?.requirement?.phase, "gap-report");
    assert.match(noticeTexts(actions).join("\n"), /\/model-role coder/);
    report(actions, manager);

    calls.length = 0;
    heading("STEP 2 · 续跑 /specdev（gap-report 但预算已用尽 → 停止）");
    await runSpecContinueCommand(
      buildDeps({
        cwd,
        actions,
        calls,
        manager,
        historyRef,
        respond: () => ({ content: "should not run" }),
      }),
    );
    report(actions, manager);
    console.log("  subagent 调用:", calls.map((c) => c.profile).join(" → "));
    const blocked = (await loadPlanDocument(cwd))?.requirement;
    printPlanState("预算检查后：", blocked);
    assert.ok(blocked, "gap report is preserved");
    assert.equal(blocked!.phase, "gap-report");
    assert.equal(calls.length, 0, "spent budget must not launch subagents");

    calls.length = 0;
    heading("STEP 2a · 预算内续跑（gap-report → 1 轮修复 → done）");
    await updatePlanDocument(cwd, (doc) => {
      if (!doc.requirement) return;
      doc.requirement.round = 1;
    });
    await runSpecContinueCommand(
      buildDeps({
        cwd,
        actions,
        calls,
        manager,
        historyRef,
        respond: (call) => {
          if (call.profile === "reviewer") {
            return { content: verdict(criteria, true, "verified after gap retry") };
          }
          return { content: "补上了缺失的测试" };
        },
      }),
    );
    report(actions, manager);
    console.log("  subagent 调用:", calls.map((c) => c.profile).join(" → "));
    const continued = (await loadPlanDocument(cwd))?.requirement;
    printPlanState("续跑后：", continued);
    assert.deepEqual(calls.map((call) => call.profile), ["coder", "reviewer"]);
    assert.ok(continued, "continuation persisted requirement state");
    assert.equal(continued!.phase, "done");
    assert.ok(continued!.round <= continued!.maxRounds, "continuation must respect the original budget");

    calls.length = 0;
    heading("STEP 3 · 新 spec /specdev（fresh run → 全部通过）");
    await createAndSavePlan(
      cwd,
      "给 a.ts 加一个 greet 函数",
      [
        "## 需求",
        "- 给 src/a.ts 加一个 greet(name) 函数，返回问候语",
        "",
        "## 验收标准",
        ...criteria.map((criterion) => `- [ ] ${criterion}`),
      ].join("\n"),
      { autoApprove: true, approvedBy: "sim" },
    );
    await runSpecCommand(
      buildDeps({
        cwd,
        actions,
        calls,
        manager,
        historyRef,
        respond: (call) => {
          if (call.profile === "reviewer") {
            return { content: verdict(criteria, true, "verified after fresh run") };
          }
          return { content: "implemented and verified" };
        },
      }),
    );
    report(actions, manager);
    console.log("  subagent 调用:", calls.map((c) => c.profile).join(" → "));
    const fresh = (await loadPlanDocument(cwd))?.requirement;
    printPlanState("新运行后：", fresh);
    assert.ok(fresh, "fresh run persisted requirement state");
    assert.equal(fresh!.phase, "done");
    assert.ok(fresh!.round <= fresh!.maxRounds, "round budget must not be exceeded");

    heading("STEP 4 · 错误路径（coder 抛错 → cancelled，权限必须复原）");
    const errCalls: Call[] = [];
    const errActions: TuiAction[] = [];
    await runSpecCommand(
      buildDeps({
        cwd,
        actions: errActions,
        calls: errCalls,
        manager,
        historyRef,
        respond: () => ({ content: "boom: provider exploded", isError: true }),
      }),
    );
    report(errActions, manager);
    const failed = (await loadPlanDocument(cwd))?.requirement;
    printPlanState("错误后：", failed);
    assert.equal(failed?.phase, "cancelled");
    assert.equal(failed?.judgements, undefined, "a crash must not carry stale judgements");

    heading("STEP 5 · 会话历史里的 verdict 事件");
    historyRef.current.forEach((message, index) => {
      const text = typeof message.content === "string" ? message.content : "(non-text)";
      const firstLines = text.split("\n").filter((l) => l.trim()).slice(0, 3);
      console.log(`  #${index + 1} role=${message.role}`);
      for (const l of firstLines) console.log(`      ${l.slice(0, 110)}`);
    });

    heading("SIMULATION COMPLETE");
  } finally {
    if (previousStore === undefined) delete process.env.MINI_AGENT_MODEL_CONFIG;
    else process.env.MINI_AGENT_MODEL_CONFIG = previousStore;
    await rm(cwd, { recursive: true, force: true });
  }
}

await main();
