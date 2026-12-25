import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildSpecAgentRequest,
  describeResult,
  formatGaps,
  missingCoderModelNotice,
  missingSpecNotice,
  parseRequirementCommand,
  persistRequirementState,
  persistRequirementStateStrict,
  runSpecCommand,
  specNotApprovedNotice,
  specContinueNotReadyNotice,
  specRepairBudgetExhaustedNotice,
  specNotSavedNotice,
  specSavedNotice,
  specWithoutCriteriaNotice,
  SPECDEV_CODER_TOOLS,
  SPECDEV_REVIEWER_TOOLS,
  type SpecAgentTaskRequest,
  type SpecRunDeps,
} from "../src/tui/requirement-commands.ts";
import { resolveSpecAgentAllowedTools } from "../src/tui/session/agent-execution.ts";
import { runSpecContinueCommand } from "../src/tui/requirement-continue.ts";
import { finalizePlanCapture } from "../src/tui/plan-commands.ts";
import {
  approveCurrentPlan,
  createAndSavePlan,
  editCurrentPlan,
  loadPlanDocument,
  updatePlanDocument,
} from "../src/plan/index.ts";
import { PermissionManager } from "../src/permissions.ts";
import { makeLlmConfig } from "../src/llm/index.ts";
import { SessionManager } from "../src/session-manager.ts";
import { resumeSessionInTui } from "../src/tui/session/session-restore.ts";
import { createInitialState, tuiReducer, type TuiState } from "../src/tui/state.ts";
import type { CriterionJudgementSnapshot, PlanRequirementState } from "../src/plan/document.ts";
import type { TuiAction } from "../src/tui/state.ts";
import type { AgentMessage } from "../src/types.ts";

const coderLlm = () => makeLlmConfig({ apiKey: "k", baseUrl: "http://localhost/v1", model: "coder-faux" });

/** Fenced verdict that passes every criterion. */
function passingVerdict(criteria: string[]): string {
  return (
    "```json\n" +
    JSON.stringify(criteria.map((criterion) => ({ criterion, passed: true, evidence: "checked" }))) +
    "\n```"
  );
}

type SubagentCall = {
  toolName: string;
  taskName: string | undefined;
  agentType: string | undefined;
  message: string;
  tools: string[];
  runInBackground: unknown;
  args: Record<string, unknown>;
};

/** Record every direct `subagent` call and shape the reply like the real tool. */
function subagentStub(
  calls: SubagentCall[],
  respond: (call: SubagentCall) => { content: string; isError: boolean },
): (toolName: string, args: Record<string, unknown>) => Promise<unknown> {
  return async (toolName, args) => {
    const call: SubagentCall = {
      toolName,
      taskName: typeof args.task_name === "string" ? args.task_name : undefined,
      agentType: typeof args.agent_type === "string" ? args.agent_type : undefined,
      message: typeof args.message === "string" ? args.message : typeof args.task === "string" ? args.task : "",
      tools: Array.isArray(args.tools) ? args.tools.filter((tool): tool is string => typeof tool === "string") : [],
      runInBackground: args.runInBackground,
      args,
    };
    calls.push(call);
    return { result: respond(call) };
  };
}

type Notice = { title?: string; text: string };

const notices = (actions: TuiAction[]): Notice[] =>
  actions
    .filter((action): action is Extract<TuiAction, { type: "ADD_NOTICE" }> => action.type === "ADD_NOTICE")
    .map((action) => ({ title: action.title, text: action.text }));

const noticeTexts = (actions: TuiAction[]): string[] => notices(actions).map((notice) => notice.text);

/** Titles and bodies joined, for assertions that do not care which one says it. */
const noticeDump = (actions: TuiAction[]): string =>
  notices(actions).map((notice) => `${notice.title ?? ""}\n${notice.text}`).join("\n");

const modeDispatches = (actions: TuiAction[]): string[] =>
  actions
    .filter((action): action is Extract<TuiAction, { type: "SET_PERMISSION_MODE" }> =>
      action.type === "SET_PERMISSION_MODE")
    .map((action) => action.mode);

/** Build the full `/spec-run` dependency bag with recording stubs. */
function specRunDeps(overrides: Partial<SpecRunDeps> & { cwd: string; actions: TuiAction[] }): SpecRunDeps {
  const { cwd, actions, ...rest } = overrides;
  const deps: SpecRunDeps = {
    cwd,
    dispatch: (action: TuiAction) => {
      actions.push(action);
    },
    setInput: () => {},
    historyRef: { current: [] },
    localRoleLlmConfigsRef: { current: { coder: coderLlm() } },
    getPermissionManager: () => new PermissionManager("plan"),
    runDirectToolRef: async () => {
      throw new Error("runDirectToolRef must not be called in this test");
    },
    persistSessionSnapshot: async () => {},
  };
  return Object.assign(deps, rest);
}

describe("parseRequirementCommand", () => {
  it("parses /specdev <task> into a spec command carrying the clarification prompt", () => {
    const parsed = parseRequirementCommand("/specdev ship it");
    assert.equal(parsed?.kind, "spec");
    if (parsed?.kind !== "spec") return;
    assert.equal(parsed.task, "ship it");
    assert.match(parsed.prompt, /SPEC MODE/);
    assert.match(parsed.prompt, /ask_user/);
    assert.match(parsed.prompt, /recommended/);
    assert.ok(parsed.prompt.startsWith("ship it"));
  });

  it("treats a bare /specdev as execute, decided later from the saved state", () => {
    assert.deepEqual(parseRequirementCommand("/specdev"), { kind: "execute" });
    assert.deepEqual(parseRequirementCommand("/specdev   "), { kind: "execute" });
  });

  it("keeps the exact single-token run/continue forms as execute for muscle memory", () => {
    assert.deepEqual(parseRequirementCommand("/specdev run"), { kind: "execute" });
    assert.deepEqual(parseRequirementCommand("/specdev continue"), { kind: "execute" });
  });

  it("treats any other text after /specdev as the requirement", () => {
    const parsed = parseRequirementCommand("/specdev run the numbers");
    assert.equal(parsed?.kind, "spec");
    if (parsed?.kind !== "spec") return;
    assert.equal(parsed.task, "run the numbers");
  });

  it("no longer recognises the legacy dash forms", () => {
    assert.equal(parseRequirementCommand("/spec ship it"), undefined);
    assert.equal(parseRequirementCommand("/spec-run"), undefined);
    assert.equal(parseRequirementCommand("/spec-continue"), undefined);
  });

  it("leaves /plan and /plan-run to the plan commands", () => {
    assert.equal(parseRequirementCommand("/plan ship it"), undefined);
    assert.equal(parseRequirementCommand("/plan-run"), undefined);
  });
});

describe("requirement notices", () => {
  it("points at /plan-approve then a bare /specdev once a spec is saved", () => {
    assert.match(specSavedNotice(), /\/plan-approve[\s\S]*\/specdev/);
  });

  it("explains that a missing acceptance-criteria section blocked the save", () => {
    const notice = specNotSavedNotice();
    assert.match(notice, /No plan saved/);
    assert.match(notice, /验收标准/);
    assert.match(notice, /acceptance criteria/i);
  });

  it("lists the saved profiles and the /model-role coder hint", () => {
    const notice = missingCoderModelNotice(["alpha", "beta"]);
    assert.match(notice, /alpha/);
    assert.match(notice, /beta/);
    assert.match(notice, /\/model-role coder/);
  });

  it("stays readable with no saved profiles", () => {
    const notice = missingCoderModelNotice([]);
    assert.match(notice, /\/model-role coder/);
    assert.match(notice, /no saved model profiles/i);
    assert.ok(notice.trim().length > 0);
  });

  it("names what is missing when no spec or no criteria exist", () => {
    assert.match(missingSpecNotice(), /\/spec/);
    assert.match(specWithoutCriteriaNotice(), /验收标准/);
  });

  it("explains that a continuation needs a prior gap report", () => {
    const notice = specContinueNotReadyNotice();
    assert.match(notice, /gap report|failing criteria/i);
    assert.match(notice, /\/specdev/);
  });

  it("explains approval and round-budget blockers", () => {
    assert.match(specNotApprovedNotice("pending"), /\/plan-approve/);
    assert.match(specRepairBudgetExhaustedNotice(), /repair/);
  });
});

describe("gap verdict formatting", () => {
  const criteria = ["first criterion", "second criterion", "third criterion"];

  it("lists only failing criteria in a gap report", () => {
    const described = describeResult({
      kind: "gap-report",
      rounds: 2,
      gaps: [
        { criterion: criteria[0]!, passed: true, evidence: "ok" },
        { criterion: criteria[1]!, passed: false, evidence: "missing" },
      ],
    }, criteria);

    assert.match(described.summary, /1 acceptance criterion/);
    assert.deepEqual(described.detail.split("\n"), ["2. [FAIL] second criterion — missing"]);
    assert.doesNotMatch(described.detail, /first criterion/);
    assert.equal(formatGaps(criteria, []), "");
  });
});

describe("SpecDev agent tool boundaries", () => {
  it("attaches the coder and reviewer allowlists to dynamic subagent requests", () => {
    const coder = buildSpecAgentRequest("coder", "implement the spec");
    const reviewer = buildSpecAgentRequest("reviewer", "review the result");

    assert.equal(coder.taskName, "specdev_coder");
    assert.equal(coder.agentType, "coder");
    assert.deepEqual(coder.tools, [...SPECDEV_CODER_TOOLS]);
    assert.equal(reviewer.taskName, "specdev_reviewer");
    assert.equal(reviewer.agentType, "reviewer");
    assert.deepEqual(reviewer.tools, [...SPECDEV_REVIEWER_TOOLS]);
  });

  it("uses the role allowlist as both default and ceiling for the direct runner", () => {
    const coder = resolveSpecAgentAllowedTools({ agentType: "coder" });
    const reviewer = resolveSpecAgentAllowedTools({ agentType: "reviewer" });
    const narrowedCoder = resolveSpecAgentAllowedTools({
      agentType: "coder",
      tools: ["read", "bash", "write"],
    });
    const widenedReviewer = resolveSpecAgentAllowedTools({
      agentType: "reviewer",
      tools: ["read", "bash", "web_search"],
    });

    assert.deepEqual([...coder].sort(), [...SPECDEV_CODER_TOOLS].sort());
    assert.deepEqual([...reviewer].sort(), [...SPECDEV_REVIEWER_TOOLS].sort());
    assert.deepEqual([...narrowedCoder].sort(), ["read", "write"]);
    assert.deepEqual([...widenedReviewer], ["read"]);
    assert.equal(widenedReviewer.has("web_search"), false);
  });
});

describe("runSpecCommand", () => {
  it("stops with a notice when no coder model is bound", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-nocoder-"));
    const previousStore = process.env.MINI_AGENT_MODEL_CONFIG;
    process.env.MINI_AGENT_MODEL_CONFIG = path.join(cwd, "models.json");
    try {
      await createAndSavePlan(cwd, "ship it", "## 验收标准\n- [ ] writes src/a.ts", { autoApprove: true });
      const actions: TuiAction[] = [];
      const inputs: string[] = [];
      let toolCalls = 0;
      await runSpecCommand(specRunDeps({
        cwd,
        actions,
        localRoleLlmConfigsRef: { current: {} },
        setInput: (value) => inputs.push(value),
        runDirectToolRef: async () => {
          toolCalls++;
          return { result: { content: "should not run", isError: false } };
        },
      }));

      assert.equal(toolCalls, 0, "the executor must never run without a coder model");
      const texts = noticeTexts(actions);
      assert.equal(texts.length, 1, `expected exactly one notice, got ${texts.length}`);
      assert.match(texts[0]!, /\/specdev-model/);
      assert.match(texts[0]!, /\/model-role coder/);
      assert.deepEqual(inputs, [""], "the command input is cleared");
    } finally {
      if (previousStore === undefined) delete process.env.MINI_AGENT_MODEL_CONFIG;
      else process.env.MINI_AGENT_MODEL_CONFIG = previousStore;
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("stops with the missing-spec notice when nothing is saved", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-noplan-"));
    try {
      const actions: TuiAction[] = [];
      let toolCalls = 0;
      await runSpecCommand(specRunDeps({
        cwd,
        actions,
        runDirectToolRef: async () => {
          toolCalls++;
          return { result: { content: "should not run", isError: false } };
        },
      }));

      assert.equal(toolCalls, 0);
      const texts = noticeTexts(actions);
      assert.equal(texts.length, 1);
      assert.equal(texts[0], missingSpecNotice());
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("stops with the no-criteria notice when the saved plan has no 验收标准", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-nocriteria-"));
    try {
      await createAndSavePlan(cwd, "ship it", ["## 需求", "- 做一个东西", "", "## 文件", "- src/a.ts"].join("\n"), { autoApprove: true });
      const actions: TuiAction[] = [];
      let toolCalls = 0;
      await runSpecCommand(specRunDeps({
        cwd,
        actions,
        runDirectToolRef: async () => {
          toolCalls++;
          return { result: { content: "should not run", isError: false } };
        },
      }));

      assert.equal(toolCalls, 0);
      const texts = noticeTexts(actions);
      assert.equal(texts.length, 1);
      assert.equal(texts[0], specWithoutCriteriaNotice());
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("runs coder under bypass, reviews in plan mode and records a passing verdict", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-happy-"));
    try {
      const criteria = ["writes src/a.ts", "adds a covering test"];
      await createAndSavePlan(cwd, "ship it", [
        "## 需求",
        "- 实现 ship it（排除项：不改动 src/legacy/，不做性能调优）",
        "",
        "## 验收标准",
        ...criteria.map((criterion) => `- [ ] ${criterion}`),
      ].join("\n"), { autoApprove: true });

      const actions: TuiAction[] = [];
      const calls: SubagentCall[] = [];
      const manager = new PermissionManager("plan");
      const historyRef: { current: AgentMessage[] } = { current: [] };
      let persistedMessages: AgentMessage[] | undefined;
      let persistResolved = false;

      await runSpecCommand(specRunDeps({
        cwd,
        actions,
        historyRef,
        getPermissionManager: () => manager,
        runDirectToolRef: subagentStub(calls, (call) =>
          call.agentType === "reviewer"
            ? { content: passingVerdict(criteria), isError: false }
            : { content: "implemented src/a.ts and added a test", isError: false }),
        persistSessionSnapshot: async (messages) => {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          persistedMessages = messages;
          persistResolved = true;
        },
      }));

      // Both roles ran through the canonical spawn_agent tool, in the foreground.
      const coderCall = calls.find((call) => call.agentType === "coder");
      const reviewerCall = calls.find((call) => call.agentType === "reviewer");
      assert.ok(coderCall, "coder sub-agent was called");
      assert.ok(reviewerCall, "reviewer sub-agent was called");
      assert.equal(coderCall!.toolName, "spawn_agent");
      assert.equal(coderCall!.runInBackground, false);
      assert.equal(reviewerCall!.runInBackground, false);
      assert.equal(coderCall!.taskName, "specdev_coder");
      assert.equal(coderCall!.agentType, "coder");
      assert.equal(reviewerCall!.taskName, "specdev_reviewer");
      assert.equal(reviewerCall!.agentType, "reviewer");
      assert.deepEqual(coderCall!.tools, [...SPECDEV_CODER_TOOLS]);
      assert.equal("profile" in coderCall!.args, false);
      assert.equal("maxTurns" in coderCall!.args, false);
      assert.ok(reviewerCall!.tools.includes("read"));
      for (const forbidden of ["bash", "write", "edit", "patch", "delete"]) {
        assert.ok(!reviewerCall!.tools.includes(forbidden), `reviewer tools must not include ${forbidden}`);
      }
      // The coder receives the saved requirement; the reviewer receives the
      // criteria plus the coder report and must answer with a JSON verdict.
      assert.match(coderCall!.message, /ship it/);
      // P1-3: the round-1 coder prompt carries the full rawMarkdown spec —
      // the 排除项 boundary text — not just the one-line document.prompt.
      assert.match(coderCall!.message, /排除项/);
      assert.match(reviewerCall!.message, /```json/);
      for (const criterion of criteria) {
        assert.ok(reviewerCall!.message.includes(criterion), `review prompt lists ${criterion}`);
      }
      // P1-3: the reviewer's verify prompt also carries the full spec markdown.
      assert.match(reviewerCall!.message, /排除项/, "reviewer prompt carries the full spec markdown");

      // Permission modes: elevated once for the coder, read-only for the review,
      // and back to the original mode at the end.
      const modes = modeDispatches(actions);
      assert.equal(modes.filter((mode) => mode === "bypass").length, 1, `modes=${modes.join(",")}`);
      assert.ok(modes.filter((mode) => mode === "plan").length >= 1, `modes=${modes.join(",")}`);
      assert.equal(modes.at(-1), "plan");
      assert.equal(manager.getMode(), "plan");

      // The verdict landed in the session history as a model-visible event.
      const last = historyRef.current.at(-1);
      assert.ok(last, "history has a verdict message");
      assert.equal(last!.role, "user");
      const verdictText = String(last!.content);
      assert.match(verdictText, /PASS/);
      for (const criterion of criteria) {
        assert.ok(verdictText.includes(criterion), `verdict mentions ${criterion}`);
      }

      // Persistence was awaited, not fire-and-forget, and saw the verdict.
      assert.equal(persistResolved, true);
      assert.equal(persistedMessages, historyRef.current);

      const dump = noticeDump(actions);
      assert.match(dump, /Spec complete/);
      assert.match(dump, /Every acceptance criterion passed/);
      assert.doesNotMatch(dump, /\[FAIL\]/);
      for (const criterion of criteria) {
        assert.ok(dump.includes(`[PASS] ${criterion}`), `notice reports PASS for ${criterion}`);
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("discards a completed verdict after the owning session changes", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-session-switch-"));
    try {
      const criteria = ["writes src/a.ts"];
      await createAndSavePlan(cwd, "ship it", [
        "## 验收标准",
        ...criteria.map((criterion) => `- [ ] ${criterion}`),
      ].join("\n"), { autoApprove: true });

      let isCurrent = true;
      let beginReview!: () => void;
      let finishReview!: (value: string) => void;
      const reviewStarted = new Promise<void>((resolve) => { beginReview = resolve; });
      const reviewResult = new Promise<string>((resolve) => { finishReview = resolve; });
      const newSessionPrompt: AgentMessage = { role: "user", content: "new session prompt" };
      const historyRef: { current: AgentMessage[] } = { current: [] };
      const actions: TuiAction[] = [];
      let persisted = 0;
      const requests: SpecAgentTaskRequest[] = [];

      const run = runSpecCommand(specRunDeps({
        cwd,
        actions,
        historyRef,
        isCurrentSession: () => isCurrent,
        runAgentTask: async (request) => {
          requests.push(request);
          if (request.agentType === "coder") return "implemented the criterion";
          beginReview();
          return reviewResult;
        },
        persistSessionSnapshot: async () => { persisted += 1; },
      }), { useSubagents: false });

      await reviewStarted;
      isCurrent = false;
      historyRef.current = [newSessionPrompt];
      finishReview(passingVerdict(criteria));
      await run;

      assert.deepEqual(historyRef.current, [newSessionPrompt], "the completed verdict is not appended to the new session");
      assert.equal(persisted, 0, "the stale run does not persist a snapshot under the new session ID");
      assert.doesNotMatch(noticeDump(actions), /Spec complete/);
      const coderRequest = requests.find((request) => request.agentType === "coder");
      const reviewerRequest = requests.find((request) => request.agentType === "reviewer");
      assert.deepEqual(coderRequest?.tools, [...SPECDEV_CODER_TOOLS]);
      assert.deepEqual(reviewerRequest?.tools, [...SPECDEV_REVIEWER_TOOLS]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("restores the original permission mode and records a failure when the coder errors", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-fail-"));
    try {
      const criteria = ["writes src/a.ts"];
      await createAndSavePlan(cwd, "ship it", [
        "## 验收标准",
        ...criteria.map((criterion) => `- [ ] ${criterion}`),
      ].join("\n"), { autoApprove: true });

      const actions: TuiAction[] = [];
      const manager = new PermissionManager("plan");
      const historyRef: { current: AgentMessage[] } = { current: [] };
      let persisted = 0;

      await runSpecCommand(specRunDeps({
        cwd,
        actions,
        historyRef,
        getPermissionManager: () => manager,
        runDirectToolRef: async () => ({ result: { content: "boom", isError: true } }),
        persistSessionSnapshot: async () => {
          persisted++;
        },
      }));

      const modes = modeDispatches(actions);
      assert.equal(modes.filter((mode) => mode === "bypass").length, 1, `modes=${modes.join(",")}`);
      assert.equal(modes.at(-1), "plan", "the session never stays elevated");
      assert.equal(manager.getMode(), "plan");

      const dump = noticeDump(actions);
      assert.match(dump, /Spec failed/);
      assert.match(dump, /boom/);
      assert.match(dump, /\[FAIL\]/);
      assert.doesNotMatch(dump, /Spec complete/);
      assert.doesNotMatch(dump, /Every acceptance criterion passed/);

      const last = historyRef.current.at(-1);
      assert.ok(last);
      assert.equal(last!.role, "user");
      const verdictText = String(last!.content);
      assert.match(verdictText, /FAIL/);
      assert.doesNotMatch(verdictText, /Every acceptance criterion passed/);
      assert.equal(persisted, 1);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("restores the original permission mode when the tool call throws", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-throw-"));
    try {
      await createAndSavePlan(cwd, "ship it", ["## 验收标准", "- [ ] writes src/a.ts"].join("\n"), { autoApprove: true });
      const actions: TuiAction[] = [];
      const manager = new PermissionManager("plan");
      const historyRef: { current: AgentMessage[] } = { current: [] };

      await runSpecCommand(specRunDeps({
        cwd,
        actions,
        historyRef,
        getPermissionManager: () => manager,
        runDirectToolRef: async () => {
          throw new Error("sub-agent exploded");
        },
      }));

      assert.equal(manager.getMode(), "plan");
      assert.equal(modeDispatches(actions).at(-1), "plan");
      assert.match(noticeDump(actions), /Spec failed/);
      assert.match(noticeDump(actions), /sub-agent exploded/);
      assert.match(String(historyRef.current.at(-1)?.content), /FAIL/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("finalizePlanCapture for /spec", () => {
  it("keeps the capture when the turn asks a clarification card", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-capture-question-"));
    try {
      const actions: TuiAction[] = [];
      const capture = { prompt: "ship it", kind: "spec" as const };
      const planCaptureRef: { current: typeof capture | null } = { current: capture };
      const history: AgentMessage[] = [
        { role: "user", content: "/specdev ship it" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "ask-1", name: "ask_user", arguments: { question: "Which cache?" } }],
        },
        {
          role: "tool",
          toolCallId: "ask-1",
          name: "ask_user",
          content: "Asked the user: Which cache?",
        },
      ];

      await finalizePlanCapture({
        cwd,
        planCaptureRef,
        history,
        succeeded: true,
        dispatch: (action: TuiAction) => {
          actions.push(action);
        },
      });

      assert.equal(planCaptureRef.current, capture, "the capture survives a card question");
      assert.deepEqual(actions, [], "nothing is saved or announced while the card is pending");
      assert.equal(await loadPlanDocument(cwd), null);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("resumes a persisted clarification and saves the spec after the answer", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-capture-answer-"));
    try {
      const actions: TuiAction[] = [];
      const clarificationHistory: AgentMessage[] = [
        { role: "user", content: "/specdev ship it" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "ask-1", name: "ask_user", arguments: { question: "Which cache?" } }],
        },
        { role: "tool", toolCallId: "ask-1", name: "ask_user", content: "Asked the user: Which cache?" },
      ];
      const sessionDataDir = path.join(cwd, "sessions");
      const sessionManager = new SessionManager({ dataDir: sessionDataDir, workspaceId: cwd });
      await sessionManager.save({
        id: "spec-clarification-resume",
        createdAt: Date.now(),
        pendingQuestion: { question: "Which cache?" },
        pendingSpecCapture: { prompt: "ship it" },
        messages: clarificationHistory,
      });
      const planCaptureRef: { current: { prompt: string; kind?: "plan" | "spec" } | null } = { current: null };
      const stateRef: { current: TuiState } = { current: createInitialState("test-model") };
      const historyRef: { current: AgentMessage[] } = { current: [] };
      const permissionManager = new PermissionManager("plan");
      const restored = await resumeSessionInTui({
        cwd,
        projectCwd: cwd,
        agentId: "test-agent",
        dispatch: (action) => {
          actions.push(action);
          stateRef.current = tuiReducer(stateRef.current, action);
        },
        systemPromptContext: {},
        stateRef,
        llmRef: { current: makeLlmConfig({ apiKey: "test", baseUrl: "http://localhost/v1", model: "test-model" }) },
        historyRef,
        activeTodosRef: { current: [] },
        planCaptureRef,
        localRoleLlmConfigsRef: { current: {} },
        skillNamesRef: { current: [] },
        thinkingPolicyModeRef: { current: "fixed" },
        sessionProvenanceRef: { current: {} },
        getSessionManager: () => new SessionManager({ dataDir: sessionDataDir, workspaceId: cwd }),
        getPermissionManager: () => permissionManager,
        setConversationId: () => {},
        setWorkspaceSnapshot: () => {},
        setLlm: () => {},
        setSkillNames: () => {},
        onWorkspaceChange: () => {},
      }, "spec-clarification-resume");
      assert.equal(restored, true, "the TUI resumes the pending clarification session");
      assert.deepEqual(planCaptureRef.current, { prompt: "ship it", kind: "spec" });
      assert.equal(stateRef.current.pendingQuestion?.workflow, "specdev-clarification");

      const answer = ["## 需求", "- 实现 ship it", "", "## 验收标准", "- [ ] writes src/a.ts"].join("\n");
      const history: AgentMessage[] = [
        ...clarificationHistory,
        { role: "user", content: "<answer>Redis</answer>" },
        { role: "assistant", content: answer },
      ];

      await finalizePlanCapture({
        cwd,
        planCaptureRef,
        history,
        succeeded: true,
        dispatch: (action: TuiAction) => {
          actions.push(action);
        },
      });

      assert.equal(planCaptureRef.current, null);
      const saved = await loadPlanDocument(cwd);
      assert.ok(saved, "the spec is saved once the answer carries criteria");
      assert.match(saved!.rawMarkdown, /writes src\/a\.ts/);
      assert.match(noticeDump(actions), /Spec saved/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("does not save a clarification-only answer", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-capture-no-"));
    try {
      const actions: TuiAction[] = [];
      const planCaptureRef: { current: { prompt: string; kind?: "plan" | "spec" } | null } = {
        current: { prompt: "ship it", kind: "spec" },
      };
      const history: AgentMessage[] = [
        { role: "user", content: "/spec ship it" },
        {
          role: "assistant",
          content: "1. 哪个目录？\n2. 需要兼容旧格式吗？",
        },
      ];

      await finalizePlanCapture({
        cwd,
        planCaptureRef,
        history,
        succeeded: true,
        dispatch: (action: TuiAction) => {
          actions.push(action);
        },
      });

      assert.equal(planCaptureRef.current, null, "the capture is consumed");
      assert.ok(
        !actions.some((action) => action.type === "SET_TODO_PLAN"),
        "no plan is published to the Todo state",
      );
      const notices = noticeTexts(actions);
      assert.equal(notices.length, 1);
      assert.equal(notices[0], specNotSavedNotice());
      assert.equal(await loadPlanDocument(cwd), null);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("saves a spec answer that carries acceptance criteria", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-capture-yes-"));
    try {
      const actions: TuiAction[] = [];
      const planCaptureRef: { current: { prompt: string; kind?: "plan" | "spec" } | null } = {
        current: { prompt: "ship it", kind: "spec" },
      };
      const answer = ["## 需求", "- 实现 ship it", "", "## 验收标准", "- [ ] writes src/a.ts"].join("\n");
      const history: AgentMessage[] = [
        { role: "user", content: "/spec ship it" },
        { role: "assistant", content: answer },
      ];

      await finalizePlanCapture({
        cwd,
        planCaptureRef,
        history,
        succeeded: true,
        dispatch: (action: TuiAction) => {
          actions.push(action);
        },
      });

      const saved = await loadPlanDocument(cwd);
      assert.ok(saved, "the spec was saved");
      assert.match(saved!.rawMarkdown, /## 验收标准/);
      assert.match(saved!.rawMarkdown, /writes src\/a\.ts/);

      const todoAction = actions.find(
        (action): action is Extract<TuiAction, { type: "SET_TODO_PLAN" }> =>
          action.type === "SET_TODO_PLAN",
      );
      assert.ok(todoAction, "the saved spec is published to the Todo state");
      assert.equal(todoAction!.plan?.id, saved!.id);
      assert.match(noticeTexts(actions).join("\n"), /\/specdev/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("still saves a capture without a kind (regression guard)", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-capture-plain-"));
    try {
      const actions: TuiAction[] = [];
      const planCaptureRef: { current: { prompt: string; kind?: "plan" | "spec" } | null } = {
        current: { prompt: "task" },
      };
      const history: AgentMessage[] = [
        { role: "assistant", content: "1. Read the file\n2. Summarize it" },
      ];

      await finalizePlanCapture({
        cwd,
        planCaptureRef,
        history,
        succeeded: true,
        dispatch: (action: TuiAction) => {
          actions.push(action);
        },
      });

      const saved = await loadPlanDocument(cwd);
      assert.ok(saved, "a plain plan answer is saved without criteria");
      assert.match(saved!.rawMarkdown, /Read the file/);
      assert.ok(actions.some((action) => action.type === "SET_TODO_PLAN"));
      assert.match(noticeTexts(actions).join("\n"), /\/plan-approve/);
      assert.doesNotMatch(noticeTexts(actions).join("\n"), /No plan saved/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("runSpecCommand plan persistence", () => {
  /** Save a plan carrying the given acceptance criteria. */
  async function saveSpecPlan(
    cwd: string,
    criteria: string[],
    opts: { autoApprove?: boolean } = {},
  ): Promise<void> {
    await createAndSavePlan(cwd, "ship it", [
      "## 需求",
      "- 实现 ship it",
      "",
      "## 验收标准",
      ...criteria.map((criterion) => `- [ ] ${criterion}`),
    ].join("\n"), { autoApprove: opts.autoApprove ?? true });
  }

  it("refuses to execute a spec that has not been approved", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-unapproved-"));
    try {
      await saveSpecPlan(cwd, ["writes src/a.ts"], { autoApprove: false });
      const actions: TuiAction[] = [];
      let toolCalls = 0;

      await runSpecCommand(specRunDeps({
        cwd,
        actions,
        runDirectToolRef: async () => {
          toolCalls++;
          return { result: { content: "should not run", isError: false } };
        },
      }));

      assert.equal(toolCalls, 0, "an unapproved spec must not run coder subagents");
      assert.match(noticeTexts(actions).join("\n"), /\/plan-approve/);
      assert.equal((await loadPlanDocument(cwd))?.requirement, undefined);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("persists phase 'running' before the loop and 'done' with all judgements after a full pass", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-persist-done-"));
    try {
      const criteria = ["writes src/a.ts", "adds a covering test"];
      await saveSpecPlan(cwd, criteria);

      const calls: SubagentCall[] = [];
      await runSpecCommand(specRunDeps({
        cwd,
        actions: [],
        runDirectToolRef: subagentStub(calls, (call) =>
          call.agentType === "reviewer"
            ? { content: passingVerdict(criteria), isError: false }
            : { content: "implemented", isError: false }),
      }));

      const doc = await loadPlanDocument(cwd);
      assert.ok(doc?.requirement, "the plan document carries a requirement state");
      const state = doc!.requirement!;
      assert.equal(state.phase, "done");
      assert.equal(state.task, "ship it");
      assert.deepEqual(state.criteria, criteria);
      assert.equal(state.maxRounds, 2);
      assert.equal(state.round, 1, "one round was enough for a full pass");
      assert.ok(state.judgements, "a done run stores the reviewer judgements");
      assert.equal(state.judgements!.length, criteria.length);
      for (const criterion of criteria) {
        const judgement: CriterionJudgementSnapshot | undefined = state.judgements!.find((item) => item.criterion === criterion);
        assert.ok(judgement, `judgement stored for ${criterion}`);
        assert.equal(judgement!.passed, true);
        assert.equal(judgement!.evidence, "checked");
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("runs host verification during the coder bypass phase when the session starts in plan", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-verify-mode-"));
    try {
      const criteria = ["writes src/a.ts"];
      await saveSpecPlan(cwd, criteria);
      const actions: TuiAction[] = [];
      const permissionManager = new PermissionManager("plan");
      const verificationModes: string[] = [];

      await runSpecCommand(specRunDeps({
        cwd,
        actions,
        getPermissionManager: () => permissionManager,
        runDirectToolRef: subagentStub([], (call) =>
          call.agentType === "reviewer"
            ? { content: passingVerdict(criteria), isError: false }
            : { content: "implemented", isError: false }),
        runHostVerification: async (options) => {
          verificationModes.push(options.permissionMode);
          return {
            cwd,
            permissionMode: options.permissionMode,
            executed: true,
            results: (["test", "typecheck", "build"] as const).map((command) => ({
              command,
              status: "passed" as const,
              exitCode: 0,
              stdout: "passed",
              stderr: "",
              durationMs: 1,
            })),
          };
        },
      }));

      assert.deepEqual(verificationModes, ["bypass"]);
      assert.equal(permissionManager.getMode(), "plan", "the original permission mode is restored after the run");
      assert.equal((await loadPlanDocument(cwd))?.requirement?.phase, "done");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("persists phase 'gap-report' with only the failing criteria after the rounds run out", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-persist-gaps-"));
    try {
      const criteria = ["writes src/a.ts", "adds a covering test"];
      await saveSpecPlan(cwd, criteria);

      const verdict =
        "```json\n" +
        JSON.stringify([
          { criterion: criteria[0], passed: true, evidence: "file exists" },
          { criterion: criteria[1], passed: false, evidence: "no test found" },
        ]) +
        "\n```";
      await runSpecCommand(specRunDeps({
        cwd,
        actions: [],
        runDirectToolRef: subagentStub([], () => ({ content: verdict, isError: false })),
      }));

      const doc = await loadPlanDocument(cwd);
      assert.ok(doc?.requirement);
      const state = doc!.requirement!;
      assert.equal(state.phase, "gap-report");
      assert.equal(state.round, 2, "the loop ran until the round budget was exhausted");
      assert.ok(state.judgements);
      // Only the failing criteria are stored as gaps, each marked not passed.
      assert.deepEqual(
        state.judgements!.map((item) => item.criterion),
        [criteria[1]],
      );
      assert.equal(state.judgements![0]!.passed, false);
      assert.equal(state.judgements![0]!.evidence, "no test found");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("persists phase 'needs-coder-model' on an existing plan, but creates no plan when none exists", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-persist-nocoder-"));
    const previousStore = process.env.MINI_AGENT_MODEL_CONFIG;
    process.env.MINI_AGENT_MODEL_CONFIG = path.join(cwd, "models.json");
    try {
      const criteria = ["writes src/a.ts"];
      await saveSpecPlan(cwd, criteria);

      let toolCalls = 0;
      await runSpecCommand(specRunDeps({
        cwd,
        actions: [],
        localRoleLlmConfigsRef: { current: {} },
        runDirectToolRef: async () => {
          toolCalls++;
          return { result: { content: "should not run", isError: false } };
        },
      }));

      assert.equal(toolCalls, 0, "the loop must not run without a coder model");
      const doc = await loadPlanDocument(cwd);
      assert.ok(doc?.requirement);
      assert.equal(doc!.requirement!.phase, "needs-coder-model");

      // Without a saved plan there is nothing to persist — and no plan is
      // fabricated just to record the missing model.
      const emptyCwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-persist-nocoder-none-"));
      try {
        await runSpecCommand(specRunDeps({
          cwd: emptyCwd,
          actions: [],
          localRoleLlmConfigsRef: { current: {} },
        }));
        assert.equal(await loadPlanDocument(emptyCwd), null, "no plan document is created");
      } finally {
        await rm(emptyCwd, { recursive: true, force: true });
      }
    } finally {
      if (previousStore === undefined) delete process.env.MINI_AGENT_MODEL_CONFIG;
      else process.env.MINI_AGENT_MODEL_CONFIG = previousStore;
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("persists phase 'cancelled' when the loop throws", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-persist-cancel-"));
    try {
      const criteria = ["writes src/a.ts"];
      await saveSpecPlan(cwd, criteria);

      await runSpecCommand(specRunDeps({
        cwd,
        actions: [],
        runDirectToolRef: async () => {
          throw new Error("sub-agent exploded");
        },
      }));

      const doc = await loadPlanDocument(cwd);
      assert.ok(doc?.requirement);
      assert.equal(doc!.requirement!.phase, "cancelled");
      assert.equal(doc!.requirement!.judgements, undefined, "a crash must not keep stale judgements");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("runSpecCommand P1 state-machine adversarial", () => {
  /** Save an approved spec plan, then overwrite its stored requirement state. */
  async function saveSpecPlanWithRequirement(
    cwd: string,
    requirement: Partial<PlanRequirementState>,
  ): Promise<void> {
    await createAndSavePlan(
      cwd,
      "ship it",
      [
        "## 需求",
        "- 实现 ship it",
        "",
        "## 验收标准",
        "- [ ] writes src/a.ts",
      ].join("\n"),
      { autoApprove: true },
    );
    await updatePlanDocument(cwd, (doc) => {
      doc.requirement = {
        task: "ship it",
        criteria: ["writes src/a.ts"],
        round: 2,
        maxRounds: 2,
        phase: "gap-report",
        judgements: [{ criterion: "writes src/a.ts", passed: false, evidence: "missing" }],
        ...requirement,
      };
    });
  }

  /** Save an approved spec plan with the given acceptance criteria. */
  async function saveApprovedSpec(cwd: string, criteria: string[]): Promise<void> {
    await createAndSavePlan(cwd, "ship it", [
      "## 需求",
      "- 实现 ship it",
      "",
      "## 验收标准",
      ...criteria.map((criterion) => `- [ ] ${criterion}`),
    ].join("\n"), { autoApprove: true });
  }

  it("P1-2: a fresh /specdev on a spec that already spent its repair round is refused", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-p1-repair-spent-"));
    try {
      await saveSpecPlanWithRequirement(cwd, { repairUsed: true });
      let coderLaunches = 0;
      const actions: TuiAction[] = [];
      await runSpecCommand(specRunDeps({
        cwd,
        actions,
        runDirectToolRef: async () => {
          coderLaunches += 1;
          return { result: { content: "should not run", isError: false } };
        },
      }));
      assert.equal(coderLaunches, 0, "the exhausted repair budget must not be re-granted by the fresh path");
      assert.match(noticeTexts(actions).join("\n"), /repair round has already been used/i);
      // The stored state is untouched: the guard stops before any run bookkeeping.
      const state = (await loadPlanDocument(cwd))?.requirement;
      assert.equal(state?.phase, "gap-report");
      assert.equal(state?.repairUsed, true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("P1-6: an in-flight spec edit makes the run discard its outcome instead of polluting the new spec", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-p1-stale-"));
    try {
      const criteria = ["writes src/a.ts"];
      await saveApprovedSpec(cwd, criteria);
      const revisionBefore = (await loadPlanDocument(cwd))?.revision ?? 0;

      // Custom async runDirectToolRef so the edit is awaited inside the
      // coder branch before the loop continues — this is the in-flight race
      // that P1-6 guards against.
      await runSpecCommand(specRunDeps({
        cwd,
        actions: [],
        runDirectToolRef: async (toolName, args) => {
          if (args.task_name === "specdev_coder") {
            // The edit bumps the spec revision WHILE the run is in flight;
            // the run must detect the revision mismatch and discard its
            // outcome instead of writing it back onto the new document.
            await editCurrentPlan(
              cwd,
              [
                "## 需求",
                "- edited requirement",
                "",
                "## 验收标准",
                "- [ ] NEW criterion",
              ].join("\n"),
            );
            return { result: { content: "revised", isError: false } };
          }
          return { result: { content: passingVerdict(criteria), isError: false } };
        },
      }));

      const after = await loadPlanDocument(cwd);
      assert.equal(after?.status, "pending", "the edited spec is back to needing approval");
      assert.equal(after?.requirement, undefined, "the stale outcome must not resurrect requirement state");
      assert.ok(
        (after?.revision ?? 0) > revisionBefore,
        "the edit bumped the spec revision",
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("runSpecContinueCommand guards", () => {
  /**
   * Save a plan plus a stored gap-report requirement state. `repairUsed` is
   * left absent by default so the state reads as "repair not yet reserved"
   * (the legacy shape: an initial gap report still gets its one repair round).
   */
  async function saveGapState(
    cwd: string,
    round: number,
    maxRounds: number,
    extra?: Partial<PlanRequirementState>,
  ): Promise<void> {
    await createAndSavePlan(cwd, "ship it", [
      "## 需求",
      "- 实现 ship it（排除项：不改动 src/legacy/，不做性能调优）",
      "",
      "## 验收标准",
      "- [ ] writes src/a.ts",
    ].join("\n"), { autoApprove: true });
    await updatePlanDocument(cwd, (doc) => {
      doc.requirement = {
        task: "ship it",
        criteria: ["writes src/a.ts"],
        round,
        maxRounds,
        phase: "gap-report",
        judgements: [{ criterion: "writes src/a.ts", passed: false, evidence: "missing" }],
        ...extra,
      };
    });
  }

  /** Coder+reviewer stub: the reviewer answers with the given verdict JSON. */
  function verdictStub(
    calls: SubagentCall[],
    verdict: string,
  ): (toolName: string, args: Record<string, unknown>) => Promise<unknown> {
    return subagentStub(calls, (call) =>
      call.agentType === "reviewer"
        ? { content: verdict, isError: false }
        : { content: "repair done", isError: false });
  }

  it("grants exactly one repair round (round 3) for an initial gap report at round=maxRounds", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-continue-repair-"));
    try {
      // An initial gap report lives at round=maxRounds with repairUsed
      // absent (false): the continuation must grant the single repair round.
      await saveGapState(cwd, 2, 2);
      const calls: SubagentCall[] = [];
      const actions: TuiAction[] = [];

      await runSpecContinueCommand(specRunDeps({
        cwd,
        actions,
        runDirectToolRef: verdictStub(calls, passingVerdict(["writes src/a.ts"])),
      }));

      // Both sub-agents ran in the repair round.
      assert.equal(calls.filter((call) => call.agentType === "coder").length, 1);
      assert.equal(calls.filter((call) => call.agentType === "reviewer").length, 1);

      // P1-3: the repair coder prompt carries the full spec markdown — the
      // 排除项 boundary text from rawMarkdown, not just the one-line prompt.
      const coderCall = calls.find((call) => call.agentType === "coder")!;
      assert.match(coderCall.message, /排除项/);
      assert.match(coderCall.message, /writes src\/a\.ts/);
      const reviewerCall = calls.find((call) => call.agentType === "reviewer")!;
      assert.match(reviewerCall.message, /排除项/);

      // The reservation was persisted before the coder launched: the post-run
      // state records round 3 with repairUsed=true.
      const state = (await loadPlanDocument(cwd))?.requirement;
      assert.equal(state?.round, 3, "the repair round is maxRounds + 1");
      assert.equal(state?.repairUsed, true, "the repair budget is consumed");
      assert.equal(state?.phase, "done");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("rejects a second gap report with repairUsed=true (repair not replayable)", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-continue-repair-used-"));
    try {
      // A second gap report at round=maxRounds+1 with the reservation already
      // consumed: the budget is spent, nothing may launch.
      await saveGapState(cwd, 3, 2, { repairUsed: true });
      const actions: TuiAction[] = [];
      let toolCalls = 0;

      await runSpecContinueCommand(specRunDeps({
        cwd,
        actions,
        runDirectToolRef: async () => {
          toolCalls++;
          return { result: { content: "should not run", isError: false } };
        },
      }));

      assert.equal(toolCalls, 0, "no sub-agent may run once the repair round is spent");
      const dump = noticeTexts(actions).join("\n");
      assert.equal(dump, specRepairBudgetExhaustedNotice());
      const state = (await loadPlanDocument(cwd))?.requirement;
      assert.equal(state?.phase, "gap-report", "the state is left untouched");
      assert.equal(state?.repairUsed, true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("rejects a continuation when the stored phase is 'done'", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-continue-done-"));
    try {
      await createAndSavePlan(cwd, "ship it", "## 验收标准\n- [ ] writes src/a.ts", { autoApprove: true });
      await updatePlanDocument(cwd, (doc) => {
        doc.requirement = {
          task: "ship it",
          criteria: ["writes src/a.ts"],
          round: 1,
          maxRounds: 2,
          phase: "done",
          judgements: [{ criterion: "writes src/a.ts", passed: true, evidence: "ok" }],
        };
      });
      const actions: TuiAction[] = [];
      let toolCalls = 0;

      await runSpecContinueCommand(specRunDeps({
        cwd,
        actions,
        runDirectToolRef: async () => {
          toolCalls++;
          return { result: { content: "should not run", isError: false } };
        },
      }));

      assert.equal(toolCalls, 0);
      assert.equal(noticeTexts(actions).join("\n"), specContinueNotReadyNotice());
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("keeps a gap report when the coder model is not bound", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-continue-nocoder-"));
    const previousStore = process.env.MINI_AGENT_MODEL_CONFIG;
    process.env.MINI_AGENT_MODEL_CONFIG = path.join(cwd, "models.json");
    try {
      await saveGapState(cwd, 2, 2);
      const actions: TuiAction[] = [];
      await runSpecContinueCommand(specRunDeps({
        cwd,
        actions,
        localRoleLlmConfigsRef: { current: {} },
      }));

      const state = (await loadPlanDocument(cwd))?.requirement;
      assert.equal(state?.phase, "gap-report");
      assert.match(noticeTexts(actions).join("\n"), /\/model-role coder/);
    } finally {
      if (previousStore === undefined) delete process.env.MINI_AGENT_MODEL_CONFIG;
      else process.env.MINI_AGENT_MODEL_CONFIG = previousStore;
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("requires the unified approval gate: a pending plan rejects the continuation", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-continue-unapproved-"));
    try {
      await saveGapState(cwd, 2, 2);
      // Even with a surviving gap report, a pending plan must be rejected by
      // the unified approval gate — the continuation no longer bypasses it.
      await updatePlanDocument(cwd, (doc) => {
        doc.status = "pending";
        doc.approvedBy = undefined;
      });
      const actions: TuiAction[] = [];
      let toolCalls = 0;

      await runSpecContinueCommand(specRunDeps({
        cwd,
        actions,
        runDirectToolRef: async () => {
          toolCalls++;
          return { result: { content: "should not run", isError: false } };
        },
      }));

      assert.equal(toolCalls, 0);
      assert.equal(noticeTexts(actions).join("\n"), specNotApprovedNotice("pending"));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("/plan-edit clears doc.requirement; the next /specdev takes the fresh path and re-requires approval", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-plannedit-"));
    try {
      await saveGapState(cwd, 2, 2);
      assert.ok((await loadPlanDocument(cwd))?.requirement, "a gap report is stored");

      await editCurrentPlan(cwd, "## 需求\n- 实现 ship it v2\n\n## 验收标准\n- [ ] writes src/b.ts");
      const edited = await loadPlanDocument(cwd);
      assert.equal(edited?.status, "pending");
      assert.equal(edited?.requirement, undefined, "the edit cleared the requirement state");

      // A bare /specdev on the edited, pending plan must not execute at all
      // until the plan is approved again.
      const actions: TuiAction[] = [];
      let toolCalls = 0;
      await runSpecCommand(specRunDeps({
        cwd,
        actions,
        runDirectToolRef: async () => {
          toolCalls++;
          return { result: { content: "should not run", isError: false } };
        },
      }));

      assert.equal(toolCalls, 0, "the fresh path stops at the approval gate");
      assert.equal(noticeTexts(actions).join("\n"), specNotApprovedNotice("pending"));

      // Approving again lets the fresh run proceed from round 1.
      await approveCurrentPlan(cwd, "user");
      const calls: SubagentCall[] = [];
      await runSpecCommand(specRunDeps({
        cwd,
        actions: [],
        runDirectToolRef: verdictStub(calls, passingVerdict(["writes src/b.ts"])),
      }));
      assert.equal(calls.filter((call) => call.agentType === "coder").length, 1);
      const state = (await loadPlanDocument(cwd))?.requirement;
      assert.equal(state?.phase, "done");
      assert.equal(state?.round, 1, "a fresh lifecycle starts at round 1");
      assert.equal(state?.repairUsed, undefined, "no repair round was needed");

      // P1-3 fresh-path assertion: the round-1 coder prompt carries the
      // EDITED full spec markdown (实现 ship it v2), not just document.prompt
      // ("ship it").
      const freshCoderCall = calls.find((call) => call.agentType === "coder")!;
      assert.match(freshCoderCall.message, /实现 ship it v2/);
      assert.match(freshCoderCall.message, /writes src\/b\.ts/);
      const freshReviewerCall = calls.find((call) => call.agentType === "reviewer")!;
      assert.match(freshReviewerCall.message, /实现 ship it v2/, "the reviewer verify prompt also carries the full spec");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("persistRequirementStateStrict throws when no plan exists (all-or-nothing reservation)", async () => {
    const empty = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-strict-noplan-"));
    try {
      await assert.rejects(
        persistRequirementStateStrict(empty, (state) => state),
        /No plan found/,
      );
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it("persistRequirementStateStrict persists the reservation and the best-effort variant does not throw", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-strict-ok-"));
    try {
      await createAndSavePlan(cwd, "ship it", "## 验收标准\n- [ ] writes src/a.ts", { autoApprove: true });
      await persistRequirementStateStrict(cwd, (state) => ({
        ...state,
        phase: "running",
        round: 3,
        repairUsed: true,
      }));
      const state = (await loadPlanDocument(cwd))?.requirement;
      assert.equal(state?.phase, "running");
      assert.equal(state?.round, 3);
      assert.equal(state?.repairUsed, true);

      // The strict variant wrote; the best-effort one must not throw here.
      await persistRequirementState(cwd, (s) => ({ ...s, phase: "running" }));
      assert.equal((await loadPlanDocument(cwd))?.requirement?.phase, "running");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("an interrupted repair round is not replayable (repairUsed stays true)", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-repair-interrupt-"));
    try {
      await saveGapState(cwd, 2, 2);
      // First repair attempt: the strict reservation lands, then the coder
      // call throws — the run is cancelled and repairUsed stays true.
      const actions1: TuiAction[] = [];
      await runSpecContinueCommand(specRunDeps({
        cwd,
        actions: actions1,
        runDirectToolRef: async (_toolName: string, args: Record<string, unknown>) => {
          if (args.task_name === "specdev_coder") throw new Error("repair crashed");
          throw new Error("reviewer must not run");
        },
      }));
      const afterCrash = (await loadPlanDocument(cwd))?.requirement;
      assert.equal(afterCrash?.repairUsed, true, "a crash after reservation still consumes the budget");
      assert.equal(afterCrash?.phase, "cancelled");
      assert.match(noticeDump(actions1), /Spec failed/, "the interrupted repair is reported as a run failure");

      // The phase moved away from gap-report, so nothing can continue.
      const actions2: TuiAction[] = [];
      let toolCalls = 0;
      await runSpecContinueCommand(specRunDeps({
        cwd,
        actions: actions2,
        runDirectToolRef: async () => {
          toolCalls++;
          return { result: { content: "should not run", isError: false } };
        },
      }));
      assert.equal(toolCalls, 0);
      assert.equal(noticeTexts(actions2).join("\n"), specContinueNotReadyNotice());

      // Even if a new gap report appears in the same lifecycle (round 3), the
      // already-reserved repair round cannot be replayed.
      await updatePlanDocument(cwd, (doc) => {
        if (doc.requirement) doc.requirement.phase = "gap-report";
      });
      const actions3: TuiAction[] = [];
      let toolCalls3 = 0;
      await runSpecContinueCommand(specRunDeps({
        cwd,
        actions: actions3,
        runDirectToolRef: async () => {
          toolCalls3++;
          return { result: { content: "should not run", isError: false } };
        },
      }));
      assert.equal(toolCalls3, 0, "the repair round cannot be replayed");
      assert.equal(noticeTexts(actions3).join("\n"), specRepairBudgetExhaustedNotice());
      const finalState = (await loadPlanDocument(cwd))?.requirement;
      assert.equal(finalState?.repairUsed, true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("strict-persist failure stops the repair round before the Coder launches", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-strict-fail-"));
    try {
      await saveGapState(cwd, 2, 2);
      // Make the strict reservation write fail deterministically: the store
      // dual-writes to current.json and the legacy .mini-agent-plan.json
      // sidecar. Turn the legacy sidecar into a directory of the same name,
      // so its write throws (EISDIR) — root-safe and deterministic. The
      // repair round must stop BEFORE launching the coder: when the
      // reservation write fails, the Coder never runs.
      const legacy = path.join(cwd, ".mini-agent-plan.json");
      await rm(legacy);
      await mkdir(legacy, { recursive: true });

      const calls: SubagentCall[] = [];
      const actions: TuiAction[] = [];
      await runSpecContinueCommand(specRunDeps({
        cwd,
        actions,
        runDirectToolRef: subagentStub(calls, (call) =>
          call.agentType === "reviewer"
            ? { content: passingVerdict(["writes src/a.ts"]), isError: false }
            : { content: "should not run", isError: false }),
      }));

      assert.equal(calls.length, 0, "the coder never launches when the reservation write fails");
      const dump = noticeDump(actions);
      assert.match(dump, /Spec failed/, "the reservation failure is reported as a run failure");
      assert.doesNotMatch(dump, /repair round has already been used/);
      // The store dual-writes: the reservation's primary write (current.json)
      // succeeded before the legacy sidecar threw, so the budget IS consumed
      // and the crashed round is recorded as cancelled in the primary store.
      // (The fail-safe direction: an uncertain reservation counts as spent,
      // so the repair round cannot be replayed.)
      const state = (await loadPlanDocument(cwd))?.requirement;
      assert.equal(state?.repairUsed, true, "the partial reservation consumed the budget");
      assert.equal(state?.phase, "cancelled", "the failed repair round is recorded as cancelled, not as a verdict");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
