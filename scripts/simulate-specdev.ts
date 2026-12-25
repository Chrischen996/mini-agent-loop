/**
 * End-to-end simulation of the `/specdev` flow through the refactored
 * executors: approval gate → coder binding → fresh run → gap report →
 * P1-2 repair-round grant → P1-4 deterministic gate → error path.
 *
 * P0-1: subagent tool resolution goes through `runDirectTool` with a real
 *       (depth-capped, faux-chat) subagent tool in `extraTools` — no wholesale
 *       `respond` stub.  The "Unknown tool: subagent" regression is proven by
 *       keeping `allTools` empty while `extraTools` carries the subagent.
 * P1-2: the post-budget repair round is granted by the state machine
 *       (round = maxRounds + 1, repairUsed reserved atomically), not by a
 *       hand-rolled `doc.requirement.round = 1` hack.
 * P1-4: the deterministic gate is proven — a reviewer "all passed" verdict is
 *       demoted to a gap report when a required host command failed.
 *
 * Runs entirely against a temp workspace with an injected faux chat, so no
 * provider key and no real sub-agent is needed.
 *
 *   node --import tsx scripts/simulate-specdev.ts
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

import { createAndSavePlan, loadPlanDocument } from "../src/plan/index.ts";
import { PermissionManager } from "../src/permissions.ts";
import { makeLlmConfig, type ChatFn, type LlmConfig } from "../src/llm/index.ts";
import type { AgentMessage, AssistantMessage } from "../src/types.ts";
import {
  runSpecCommand,
  SPECDEV_CODER_TOOLS,
  SPECDEV_REVIEWER_TOOLS,
  type SpecAgentTaskRequest,
  type SpecRunDeps,
} from "../src/tui/requirement-commands.ts";
import { runSpecContinueCommand } from "../src/tui/requirement-continue.ts";
import type { TuiAction } from "../src/tui/state.ts";
import { runDirectTool } from "../src/tui/direct-tool-runner.ts";
import { resolveSpecAgentAllowedTools } from "../src/tui/session/agent-execution.ts";
import { createSubagentTool } from "../src/subagent/index.ts";
import type { Tool, ToolProvider } from "../src/tools/types.ts";

// ── Faux LLM config ────────────────────────────────────────────────────────────
const coderLlm = (): LlmConfig =>
  makeLlmConfig({ apiKey: "k", baseUrl: "http://localhost/v1", model: "coder-faux" });

// ── Faux chat: routes by the dynamic task prompt ──────────────────────────────
type RespondFn = (agentType: "coder" | "reviewer", task: string) => string;

function makeFauxChat(respondRef: { current: RespondFn }): ChatFn {
  return async (_config, messages) => {
    const userMsg = messages.find((m) => m.role === "user");
    const task = typeof userMsg?.content === "string" ? userMsg.content : "";
    const agentType: "coder" | "reviewer" =
      task.includes("逐条判定下列验收标准") ? "reviewer" : "coder";
    const text = respondRef.current(agentType, task);
    return { role: "assistant", content: text } as AssistantMessage;
  };
}

// ── Verdict helpers ────────────────────────────────────────────────────────────
function verdict(criteria: string[], pass: boolean, evidence: string): string {
  return (
    "```json\n" +
    JSON.stringify(criteria.map((criterion) => ({ criterion, passed: pass, evidence }))) +
    "\n```"
  );
}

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

// ── P1-4 host-verification mocks (reused by every step that wires a host executor) ──
function passingHostVerification(): SpecRunDeps["runHostVerification"] {
  return async ({ cwd: c, permissionMode }) => ({
    cwd: c,
    results: [
      { command: "test", status: "passed", exitCode: 0, stdout: "ok", stderr: "", durationMs: 10 },
      { command: "typecheck", status: "passed", exitCode: 0, stdout: "", stderr: "", durationMs: 5 },
      { command: "build", status: "passed", exitCode: 0, stdout: "", stderr: "", durationMs: 3 },
    ],
    permissionMode,
    executed: true,
  });
}

function failingHostVerification(): SpecRunDeps["runHostVerification"] {
  return async ({ cwd: c, permissionMode }) => ({
    cwd: c,
    results: [
      { command: "test", status: "failed", exitCode: 1, stdout: "", stderr: "AssertionError: expected greet to return string", durationMs: 42 },
      { command: "typecheck", status: "passed", exitCode: 0, stdout: "", stderr: "", durationMs: 5 },
      { command: "build", status: "skipped", exitCode: null, stdout: "", stderr: "", durationMs: 0, reason: "no 'build' script in package.json" },
    ],
    permissionMode,
    executed: true,
  });
}

// ── Output helpers ─────────────────────────────────────────────────────────────
const line = (char = "─") => char.repeat(78);
const heading = (text: string) => {
  console.log(`\n${line()}\n${text}\n${line()}`);
};

function printPlanState(
  label: string,
  requirement: Awaited<ReturnType<typeof loadPlanDocument>>["requirement"],
) {
  console.log(`  ${label}`);
  if (!requirement) {
    console.log("    (no requirement state)");
    return;
  }
  console.log(`    phase      : ${requirement.phase}`);
  console.log(`    round      : ${requirement.round} / ${requirement.maxRounds}`);
  console.log(`    repairUsed : ${requirement.repairUsed ?? "n/a"}`);
  console.log(`    criteria   : ${requirement.criteria.length}`);
  for (const judgement of requirement.judgements ?? []) {
    console.log(`      [${judgement.passed ? "PASS" : "FAIL"}] ${judgement.criterion} — ${judgement.evidence}`);
  }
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

// ── P0-1: build deps that resolve subagent through the real tool-runner ──────
type SubagentCall = {
  taskName?: string;
  agentType?: string;
  message: string;
  tools: string[];
};

function buildDeps(input: {
  cwd: string;
  actions: TuiAction[];
  calls: SubagentCall[];
  manager: PermissionManager;
  historyRef: { current: AgentMessage[] };
  respondRef: { current: RespondFn };
  subagentTool: Tool;
  localRoleLlmConfigsRef?: SpecRunDeps["localRoleLlmConfigsRef"];
  runHostVerification?: SpecRunDeps["runHostVerification"];
}): SpecRunDeps {
  return {
    cwd: input.cwd,
    dispatch: (action: TuiAction) => input.actions.push(action),
    setInput: () => {},
    historyRef: input.historyRef,
    localRoleLlmConfigsRef: input.localRoleLlmConfigsRef ?? { current: { coder: coderLlm() } },
    getPermissionManager: () => input.manager,
    // P0-1: resolve through `runDirectTool` with a real (depth-capped,
    // faux-chat) subagent tool in `extraTools`.  `allTools` is intentionally
    // empty — it mirrors the real TUI where `allToolsForCwd` (createAllTools +
    // bg + MCP) does NOT contain the subagent tools.  The SpecDev-specific
    // subagent tool is in `extraTools`.  If the P0-1 fix (extraTools
    // resolution in runDirectTool) regressed, this would return
    // "Unknown tool: subagent" instead of executing the subagent.
    runDirectToolRef: async (toolName, args) => {
      const call: SubagentCall = {
        taskName: typeof args.task_name === "string" ? args.task_name : undefined,
        agentType: typeof args.agent_type === "string" ? args.agent_type : undefined,
        message: typeof args.message === "string"
          ? args.message
          : typeof args.task === "string" ? args.task : "",
        tools: Array.isArray(args.tools)
          ? args.tools.filter((tool): tool is string => typeof tool === "string")
          : [],
      };
      input.calls.push(call);
      const result = await runDirectTool(toolName, args, {
        allTools: [] as ToolProvider,
        extraTools: [input.subagentTool],
        permissionSessionId: "sim-session",
        getPermissionManager: () => input.manager,
        abortSignal: new AbortController().signal,
        dispatch: (action: TuiAction) => input.actions.push(action),
      });
      return result;
    },
    persistSessionSnapshot: async () => {},
    ...(input.runHostVerification ? { runHostVerification: input.runHostVerification } : {}),
  };
}

// ── Main ───────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-specdev-sim-"));
  const previousStore = process.env.MINI_AGENT_MODEL_CONFIG;
  process.env.MINI_AGENT_MODEL_CONFIG = path.join(cwd, "models.json");

  const criteria = [
    "src/a.ts 导出 greet(name)",
    "greet 有覆盖测试",
    "npm test 通过",
  ];

  // Mutable respond function: each step reassigns it before the call.
  const respondRef: { current: RespondFn } = { current: () => "should not run" };

  // P0-1: build the real (depth-capped, faux-chat) subagent tool ONCE.
  // `extraTools` carries it; `allTools` stays empty so "Unknown tool"
  // would fire if the P0-1 fix (extraTools resolution in runDirectTool)
  // were regressed.
  const subagentTool = createSubagentTool({
    parentLlm: coderLlm(),
    parentTools: [] as ToolProvider,
    chat: makeFauxChat(respondRef),
    permissionMode: "bypass",
    maxDepth: 1,
  }) as Tool;

  const manager = new PermissionManager("plan");
  const actions: TuiAction[] = [];
  const calls: SubagentCall[] = [];
  const historyRef: { current: AgentMessage[] } = { current: [] };

  try {
    heading("P0-1 · 真实工具解析（subagent in extraTools, allTools empty）");
    console.log("  allTools: [] (no subagent — mirrors the real TUI allToolsForCwd)");
    console.log("  extraTools: [subagent (depth-capped, faux-chat)]");
    console.log("  runDirectTool: resolves 'subagent' via extraTools — no 'Unknown tool' regression\n");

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

    heading("STEP 0a · 未批准 spec 必须被拦截");
    await createAndSavePlan(
      cwd,
      "pending spec",
      "## 验收标准\n- [ ] pending spec cannot execute",
      { autoApprove: false },
    );
    respondRef.current = () => "should not run";
    await runSpecCommand(
      buildDeps({ cwd, actions, calls, manager, historyRef, respondRef, subagentTool }),
    );
    assert.equal(calls.length, 0, "unapproved spec must not launch subagents");
    assert.match(noticeTexts(actions).join("\n"), /\/plan-approve/);
    report(actions, manager);

    // Restore the approved spec (the pending one overwrote it).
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

    // ── STEP 1: fresh run, 2 rounds, gap report ───────────────────────────────
    heading("STEP 1 · 首次运行 /specdev（2 轮后 1 条未通过 → gap report）");
    calls.length = 0;
    respondRef.current = (agentType) => {
      if (agentType === "reviewer") {
        // Both rounds: the third criterion still fails (test missing).
        return partialVerdict(criteria, criteria.slice(0, 2));
      }
      return "实现了 greet()，补了 2 个测试";
    };
    await runSpecCommand(
      buildDeps({ cwd, actions, calls, manager, historyRef, respondRef, subagentTool }),
    );
    report(actions, manager);
    console.log("  subagent 调用:", calls.map((c) => c.agentType).join(" → "));
    printPlanState("运行后：", (await loadPlanDocument(cwd))?.requirement);

    const step1 = (await loadPlanDocument(cwd))?.requirement;
    assert.equal(step1?.phase, "gap-report", "fresh run ended with a gap report");
    assert.equal(step1?.round, 2, "the loop ran until the round budget was exhausted");
    assert.equal(step1?.repairUsed, undefined, "the repair round has not been granted yet");

    // ── STEP 1a: missing coder model blocks execution ────────────────────────
    heading("STEP 1a · 缺 coder 模型不得覆盖 gap-report");
    calls.length = 0;
    respondRef.current = () => "should not run";
    await runSpecCommand(
      buildDeps({
        cwd, actions, calls, manager, historyRef, respondRef, subagentTool,
        localRoleLlmConfigsRef: { current: {} },
      }),
    );
    assert.equal(calls.length, 0, "missing coder model must not launch subagents");
    assert.equal((await loadPlanDocument(cwd))?.requirement?.phase, "gap-report");
    assert.match(noticeTexts(actions).join("\n"), /\/model-role coder/);
    report(actions, manager);

    // ── STEP 2: P1-2 natural continuation (repair round) ─────────────────────
    calls.length = 0;
    heading("STEP 2 · P1-2 续跑 /specdev（gap-report, round=2/2 → 授予 1 轮修复 → done）");
    respondRef.current = (agentType) => {
      if (agentType === "reviewer") return verdict(criteria, true, "all verified after repair round");
      return "补上了缺失的测试";
    };
    await runSpecContinueCommand(
      buildDeps({ cwd, actions, calls, manager, historyRef, respondRef, subagentTool }),
    );
    report(actions, manager);
    console.log("  subagent 调用:", calls.map((c) => c.agentType).join(" → "));
    const continued = (await loadPlanDocument(cwd))?.requirement;
    printPlanState("续跑后：", continued);
    assert.deepEqual(calls.map((c) => c.agentType), ["coder", "reviewer"], "one repair coder + one review");
    assert.deepEqual(calls.map((c) => c.taskName), ["specdev_coder", "specdev_reviewer"]);
    assert.ok(calls.every((c) => c.message.trim().length > 0), "dynamic message is populated");
    assert.deepEqual(calls[0]!.tools, [...SPECDEV_CODER_TOOLS], "coder receives the explicit write allowlist");
    assert.deepEqual(calls[1]!.tools, [...SPECDEV_REVIEWER_TOOLS], "reviewer receives the explicit read-only allowlist");
    assert.ok(!calls[1]!.tools.includes("write"), "reviewer allowlist cannot write");
    assert.equal(continued?.phase, "done", "the repair round completed the spec");
    assert.equal(continued?.repairUsed, true, "the repair round was consumed");
    assert.equal(continued?.round, 3, "the repair round is round 3 (maxRounds + 1)");

    // ── STEP 2a: the phase gate — a "done" spec has nothing to continue ─────
    calls.length = 0;
    heading("STEP 2a · 阶段门禁（phase=done → 无可续跑，不启动子代理）");
    respondRef.current = () => "should not run";
    await runSpecContinueCommand(
      buildDeps({ cwd, actions, calls, manager, historyRef, respondRef, subagentTool }),
    );
    assert.equal(calls.length, 0, "a done spec has nothing to continue");
    assert.match(noticeTexts(actions).join("\n"), /Nothing to continue/);
    report(actions, manager);

    // ── STEP 3: fresh run with P1-4 host verification passing ────────────────
    heading("STEP 3 · P1-4 新 spec（宿主验证全通过 → done）");
    manager.setMode("bypass");
    await createAndSavePlan(
      cwd,
      "给 a.ts 加一个 greet 函数（P1-4 验证版）",
      [
        "## 需求",
        "- 给 src/a.ts 加一个 greet(name) 函数",
        "",
        "## 验收标准",
        ...criteria.map((criterion) => `- [ ] ${criterion}`),
      ].join("\n"),
      { autoApprove: true, approvedBy: "sim" },
    );
    calls.length = 0;
    respondRef.current = (agentType) => {
      if (agentType === "reviewer") return verdict(criteria, true, "verified in fresh run");
      return "implemented and verified";
    };
    await runSpecCommand(
      buildDeps({
        cwd, actions, calls, manager, historyRef, respondRef, subagentTool,
        // P1-4: mock host verification — all commands passed
        runHostVerification: passingHostVerification(),
      }),
    );
    report(actions, manager);
    const fresh = (await loadPlanDocument(cwd))?.requirement;
    printPlanState("新运行后：", fresh);
    assert.equal(fresh?.phase, "done", "fresh run with passing host verification completed");
    assert.ok(fresh && fresh.round <= fresh.maxRounds, "round budget respected");

    // ── STEP 3a: P1-4 adversarial — reviewer passes but a host command failed ─
    calls.length = 0;
    heading("STEP 3a · P1-4 对抗验证（reviewer 全通过 + 宿主命令失败 → gap report）");
    await createAndSavePlan(
      cwd,
      "给 a.ts 加一个 greet 函数（P1-4 对抗版）",
      [
        "## 需求",
        "- 给 src/a.ts 加一个 greet(name) 函数",
        "",
        "## 验收标准",
        ...criteria.map((criterion) => `- [ ] ${criterion}`),
      ].join("\n"),
      { autoApprove: true, approvedBy: "sim" },
    );
    respondRef.current = (agentType) => {
      if (agentType === "reviewer") return verdict(criteria, true, "reviewer says all passed");
      return "implemented";
    };
    await runSpecCommand(
      buildDeps({
        cwd, actions, calls, manager, historyRef, respondRef, subagentTool,
        // P1-4: mock host verification — 'test' command FAILED
        runHostVerification: failingHostVerification(),
      }),
    );
    report(actions, manager);
    const adversarial = (await loadPlanDocument(cwd))?.requirement;
    printPlanState("对抗验证后：", adversarial);
    // P1-4: the reviewer's "all passed" verdict is demoted by the gate.
    assert.equal(adversarial?.phase, "gap-report", "the gate must force a gap report when a required command failed");
    assert.equal(adversarial?.round, 1, "the gate demoted round 1 — the loop stops retrying on its own");
    assert.equal(adversarial?.repairUsed, undefined, "no repair round reserved yet");
    // The gap report includes a synthetic "host verification" gap.
    const hostGap = adversarial?.judgements?.find((j) => j.criterion === "host verification");
    assert.ok(hostGap, "a 'host verification' gap must be present in the gap report");
    assert.equal(hostGap?.passed, false);
    assert.match(hostGap?.evidence ?? "", /test=failed/i, "the gap evidence must reference the failed command");

    // ── STEP 3b: P1-2 repair-round budget, walked through the gate ───────────
    // The adversarial spec sits at gap-report round 1/2 with no repair
    // reserved. Three continuations walk the whole budget lifecycle:
    //   3b.1 round 2 — inside the original budget; the gate demotes again.
    //   3b.2 round 3 = maxRounds+1 — the ONE granted repair round; its
    //        reservation (repairUsed=true) is persisted atomically BEFORE the
    //        coder; the gate demotes the reviewer's all-pass verdict again.
    //   3b.3 again  — rejected by the budget gate: "the one post-budget
    //        repair round has already been used"; zero subagent calls.
    heading("STEP 3b · P1-2 修复轮预算（授予修复轮 → 拒绝二次续跑）");

    calls.length = 0;
    respondRef.current = (agentType) =>
      agentType === "reviewer" ? verdict(criteria, true, "reviewer still says all passed") : "implemented";
    await runSpecContinueCommand(
      buildDeps({ cwd, actions, calls, manager, historyRef, respondRef, subagentTool, runHostVerification: failingHostVerification() }),
    );
    report(actions, manager);
    console.log("  3b.1 修复轮（round 3）subagent 调用:", calls.map((c) => c.agentType).join(" → "));
    const s3b1 = (await loadPlanDocument(cwd))?.requirement;
    printPlanState("修复轮后：", s3b1);
    assert.deepEqual(calls.map((c) => c.agentType), ["coder", "reviewer"], "exactly one repair coder + one review");
    assert.equal(s3b1?.phase, "gap-report", "the gate keeps demoting while a command fails");
    assert.equal(s3b1?.round, 2, "the in-budget retry round is round 2");
    assert.equal(s3b1?.repairUsed, undefined, "still inside the original budget — no reservation yet");

    calls.length = 0;
    await runSpecContinueCommand(
      buildDeps({ cwd, actions, calls, manager, historyRef, respondRef, subagentTool, runHostVerification: failingHostVerification() }),
    );
    report(actions, manager);
    console.log("  3b.2 修复轮（round 3，授予并预留）subagent 调用:", calls.map((c) => c.agentType).join(" → "));
    const s3b2 = (await loadPlanDocument(cwd))?.requirement;
    printPlanState("修复轮后：", s3b2);
    assert.deepEqual(calls.map((c) => c.agentType), ["coder", "reviewer"], "exactly one repair coder + one review");
    assert.equal(s3b2?.phase, "gap-report", "the gate keeps demoting while a command fails");
    assert.equal(s3b2?.round, 3, "the repair round is round 3 (maxRounds + 1)");
    assert.equal(s3b2?.repairUsed, true, "the atomic repair reservation was consumed");

    calls.length = 0;
    await runSpecContinueCommand(
      buildDeps({ cwd, actions, calls, manager, historyRef, respondRef, subagentTool, runHostVerification: failingHostVerification() }),
    );
    assert.equal(calls.length, 0, "an exhausted repair budget must not launch subagents");
    assert.match(noticeTexts(actions).join("\n"), /post-budget repair round.*already been used/i, "the second continuation must be rejected");
    report(actions, manager);

    // ── STEP 4: error path — on a FRESH spec so the P1-2 repair-guard ─────
    // (reject a fresh run whose lifecycle already spent its repair round)
    // cannot intercept before the coder launches. The adversarial spec from
    // STEP 3b has repairUsed=true and would now be refused, which is the
    // correct new behaviour, not the error path we want to exercise here.
    heading("STEP 4 · 错误路径（subagent 抛错 → cancelled，权限必须复原）");
    manager.setMode("plan");
    await createAndSavePlan(
      cwd,
      "给 a.ts 加一个 greet 函数（错误路径版）",
      [
        "## 需求",
        "- 给 src/a.ts 加一个 greet(name) 函数",
        "",
        "## 验收标准",
        ...criteria.map((criterion) => `- [ ] ${criterion}`),
      ].join("\n"),
      { autoApprove: true, approvedBy: "sim" },
    );
    calls.length = 0;
    const errActions: TuiAction[] = [];
    const errCalls: SubagentCall[] = [];
    respondRef.current = () => {
      throw new Error("provider exploded");
    };
    await runSpecCommand(
      buildDeps({
        cwd, actions: errActions, calls: errCalls, manager, historyRef, respondRef, subagentTool,
      }),
    );
    report(errActions, manager);
    const failed = (await loadPlanDocument(cwd))?.requirement;
    printPlanState("错误后：", failed);
    assert.equal(failed?.phase, "cancelled");
    assert.equal(failed?.judgements, undefined, "a crash must not carry stale judgements");
    assert.equal(manager.getMode(), "plan", "permission mode must be restored after a crash");

    // ── STEP 4a: direct mode uses the same role allowlists ─────────────────
    heading("STEP 4a · direct /specdev 使用同一 coder/reviewer 工具白名单");
    manager.setMode("plan");
    await createAndSavePlan(
      cwd,
      "给 a.ts 加一个 greet 函数（direct 版）",
      [
        "## 需求",
        "- 给 src/a.ts 加一个 greet(name) 函数",
        "",
        "## 验收标准",
        ...criteria.map((criterion) => `- [ ] ${criterion}`),
      ].join("\n"),
      { autoApprove: true, approvedBy: "sim" },
    );
    const directRequests: SpecAgentTaskRequest[] = [];
    const directActions: TuiAction[] = [];
    const directDeps = buildDeps({
      cwd,
      actions: directActions,
      calls: [],
      manager,
      historyRef,
      respondRef,
      subagentTool,
      localRoleLlmConfigsRef: { current: {} },
      runHostVerification: passingHostVerification(),
    });
    directDeps.runAgentTask = async (request) => {
      directRequests.push(request);
      return request.agentType === "reviewer"
        ? verdict(criteria, true, "direct reviewer verified")
        : "direct coder implemented";
    };
    await runSpecCommand(directDeps, { useSubagents: false });
    const direct = (await loadPlanDocument(cwd))?.requirement;
    assert.equal(direct?.phase, "done", "direct spec execution completes");
    assert.deepEqual(directRequests.map((request) => request.agentType), ["coder", "reviewer"]);
    assert.deepEqual(directRequests[0]?.tools, [...SPECDEV_CODER_TOOLS]);
    assert.deepEqual(directRequests[1]?.tools, [...SPECDEV_REVIEWER_TOOLS]);
    assert.equal(directRequests[0]?.permissionMode, "bypass");
    assert.equal(directRequests[1]?.permissionMode, "plan");
    const attemptedReviewerWidening = resolveSpecAgentAllowedTools({
      agentType: "reviewer",
      tools: [...SPECDEV_REVIEWER_TOOLS, "bash", "web_search"],
    });
    assert.equal(attemptedReviewerWidening.has("bash"), false, "direct reviewer cannot add bash");
    assert.equal(attemptedReviewerWidening.has("web_search"), false, "direct reviewer cannot add network tools");
    report(directActions, manager);

    // ── STEP 5: session history ────────────────────────────────────────────────
    heading("STEP 5 · 会话历史里的 verdict 事件");
    historyRef.current.forEach((message, index) => {
      const text = typeof message.content === "string" ? message.content : "(non-text)";
      const firstLines = text.split("\n").filter((l) => l.trim()).slice(0, 3);
      console.log(`  #${index + 1} role=${message.role}`);
      for (const l of firstLines) console.log(`      ${l.slice(0, 110)}`);
    });

    heading("SIMULATION COMPLETE");
    console.log(`  P0-1: subagent resolved via runDirectTool + extraTools ✓`);
    console.log(`  P1-2: natural repair grant (round=3, repairUsed reserved atomically) ✓`);
    console.log(`  P1-2: phase gate (done → nothing to continue) ✓`);
    console.log(`  P1-2: repair-budget lifecycle (3b.1 in-budget → 3b.2 repair grant → 3b.3 rejected) ✓`);
    console.log(`  P1-4: gate forced gap-report when host command failed ✓`);
    console.log(`  Error path: cancelled, mode restored ✓`);
    console.log(`  Direct mode: coder/reviewer allowlists enforced ✓`);
  } finally {
    if (previousStore === undefined) delete process.env.MINI_AGENT_MODEL_CONFIG;
    else process.env.MINI_AGENT_MODEL_CONFIG = previousStore;
    await rm(cwd, { recursive: true, force: true });
  }
}

await main();
