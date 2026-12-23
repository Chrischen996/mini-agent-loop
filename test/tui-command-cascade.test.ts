import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { Dispatch } from "react";
import { loadLlmConfigFromEnv, type LlmConfig } from "../src/llm/index.ts";
import { makeLlmConfig } from "../src/llm/index.ts";
import { createInitialState, type TuiAction } from "../src/tui/state.ts";
import { createAndSavePlan } from "../src/plan/index.ts";
import {
  runCommandCascade,
  type CommandCascadeContext,
} from "../src/tui/session/command-cascade.ts";
import { createTuiAgentHistory } from "../src/tui/system-prompt.ts";
import { buildRoleLlmConfigs } from "../src/tui/tui-core/bootstrap.ts";
import { PermissionManager } from "../src/permissions.ts";
import type { SessionManager } from "../src/session-manager.ts";
import { runSessionSwitchWhileForegroundIdle } from "../src/tui/session/session-switch-guard.ts";

type Harness = {
  ctx: CommandCascadeContext;
  actions: TuiAction[];
  notices: () => { title: string; text: string }[];
  input: () => string;
  acMode: () => string | null;
  opened: { modelPicker: number; effortPicker: number; addCustomModel: number; profileList: number; dashboard: number };
  cleanup: () => Promise<void>;
};

/**
 * Build a cascade context with spy callbacks. Command routing is pure enough to
 * exercise without Ink: every branch only dispatches actions or calls the
 * injected callbacks.
 */
async function makeHarness(overrides: Partial<CommandCascadeContext> = {}): Promise<Harness> {
  const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-cascade-"));
  const llm = loadLlmConfigFromEnv();
  const actions: TuiAction[] = [];
  let input = "";
  let acMode: string | null = null;
  const opened = { modelPicker: 0, effortPicker: 0, addCustomModel: 0, profileList: 0, dashboard: 0 };

  const dispatch: Dispatch<TuiAction> = (action) => {
    actions.push(action);
  };

  const ctx: CommandCascadeContext = {
    cwd,
    state: createInitialState(llm.model),
    dispatch,
    setInput: (value) => { input = value; },
    termWidth: 100,
    feedHeight: 30,
    getSealedStaticCount: () => 0,
    llm,
    llmRef: { current: llm } as { current: LlmConfig },
    historyRef: { current: createTuiAgentHistory("plan", {}) },
    activeTodosRef: { current: undefined },
    localRoleLlmConfigsRef: { current: {} },
    pendingImagesRef: { current: [] },
    skillNamesRef: { current: [] },
    thinkingPolicyModeRef: { current: "fixed" },
    sessionProvenanceRef: { current: {} },
    workspaceSnapshotRef: { current: undefined },
    planCaptureRef: { current: null },
    execCaptureRef: { current: null },
    diffFilesRef: { current: [] },
    foregroundCommandRunningRef: { current: false },
    specdevSelectionRef: { current: undefined },
    resizeRefreshRef: { current: 80 },
    sessionManagerRef: { current: null },
    acModeRef: { current: null },
    modelPickerSectionRef: { current: "catalog" },
    allToolsRef: { current: {} as CommandCascadeContext["allToolsRef"]["current"] },
    modelContextWindows: {},
    systemPromptContext: {},
    getBgManager: () => null,
    getPermissionManager: () => new PermissionManager("plan"),
    getSessionManager: () => {
      throw new Error("session manager should not be used by this command");
    },
    refreshBgTaskCount: async () => undefined,
    persistSessionSnapshot: async () => undefined,
    resumeSession: async () => false,
    importForeign: async () => undefined,
    copyResolvedText: async () => undefined,
    addPendingImageRef: () => true,
    handlePasteImageRef: async () => true,
    runDirectToolRef: async () => undefined,
    runTodosCommand: async () => undefined,
    selectModelRef: () => undefined,
    openProfileListRef: async () => {
      opened.profileList += 1;
    },
    openModelPicker: () => { opened.modelPicker += 1; },
    openEffortPicker: () => { opened.effortPicker += 1; },
    startAddCustomModel: () => { opened.addCustomModel += 1; },
    handleEffortConfirm: () => undefined,
    setSkillNames: () => undefined,
    setConversationId: () => undefined,
    getConversationId: () => "test-session",
    setAcMode: (mode) => { acMode = mode; },
    setAcIndex: () => undefined,
    setMcpDetails: () => undefined,
    setBgPanelOpen: () => undefined,
    setTasksPaneOpen: () => undefined,
    setThemeDialogOpen: () => undefined,
    setDiffFileCandidates: () => undefined,
    exit: () => undefined,
    ...overrides,
  };

  return {
    ctx,
    actions,
    notices: () =>
      actions.flatMap((action) =>
        action.type === "ADD_NOTICE"
          ? [{ title: action.title ?? "", text: action.text }]
          : [],
      ),
    input: () => input,
    acMode: () => acMode,
    opened,
    cleanup: () => rm(cwd, { recursive: true, force: true }),
  };
}

describe("runCommandCascade", () => {
  it("passes an ordinary prompt through to the agent turn", async () => {
    const h = await makeHarness();
    try {
      const result = await runCommandCascade(h.ctx, "fix the failing test");
      assert.equal(result.handled, false);
      assert.equal(result.handled === false ? result.planTurnOverride : "unset", undefined);
      assert.deepEqual(h.notices(), []);
    } finally {
      await h.cleanup();
    }
  });

  it("handles /help with the command catalog", async () => {
    const h = await makeHarness();
    try {
      const result = await runCommandCascade(h.ctx, "/help");
      assert.equal(result.handled, true);
      assert.equal(h.notices()[0]?.title, "Available commands");
      assert.match(h.notices()[0]?.text ?? "", /\/clear/);
      assert.equal(h.input(), "");
    } finally {
      await h.cleanup();
    }
  });

  it("notes unknown slash commands but lets them reach the model", async () => {
    const h = await makeHarness();
    try {
      const result = await runCommandCascade(h.ctx, "/definitely-not-a-command");
      assert.equal(result.handled, false);
      assert.equal(h.notices()[0]?.title, "Unknown command");
      assert.match(h.notices()[0]?.text ?? "", /sending it as a message/);
      // input was not consumed: the harness still holds its initial value
      assert.equal(h.input(), "");
    } finally {
      await h.cleanup();
    }
  });

  it("routes /model with no reference to the model picker", async () => {
    const h = await makeHarness();
    try {
      const result = await runCommandCascade(h.ctx, "/model");
      assert.equal(result.handled, true);
      assert.equal(h.opened.modelPicker, 1);
    } finally {
      await h.cleanup();
    }
  });

  it("routes custom-model sentinel references to the custom-model wizard", async () => {
    const h = await makeHarness();
    try {
      for (const reference of ["add-custom-model", "custom/add-custom-model"]) {
        const result = await runCommandCascade(h.ctx, `/model ${reference}`);
        assert.equal(result.handled, true);
      }
      assert.equal(h.opened.addCustomModel, 2);
      assert.equal(h.opened.modelPicker, 0);
    } finally {
      await h.cleanup();
    }
  });

  it("routes /effort with no level to the effort picker", async () => {
    const h = await makeHarness();
    try {
      const result = await runCommandCascade(h.ctx, "/effort");
      assert.equal(result.handled, true);
      assert.equal(h.opened.effortPicker, 1);
    } finally {
      await h.cleanup();
    }
  });

  it("routes /profiles to the profile list", async () => {
    const h = await makeHarness();
    try {
      const result = await runCommandCascade(h.ctx, "/profiles");
      assert.equal(result.handled, true);
      assert.equal(h.opened.profileList, 1);
    } finally {
      await h.cleanup();
    }
  });

  it("handles /clear by resetting the transcript and session", async () => {
    const h = await makeHarness({
      getSessionManager: () =>
        ({
          save: async () => undefined,
        }) as unknown as CommandCascadeContext["getSessionManager"] extends () => infer T ? T : never,
      setConversationId: () => undefined,
    });
    try {
      const result = await runCommandCascade(h.ctx, "/clear");
      assert.equal(result.handled, true);
      assert.ok(h.actions.some((action) => action.type === "RESET"));
    } finally {
      await h.cleanup();
    }
  });

  it("rejects session switches while a foreground command owns the session", async () => {
    let resumes = 0;
    let imports = 0;
    const h = await makeHarness({
      foregroundCommandRunningRef: { current: true },
      resumeSession: async () => { resumes += 1; return true; },
      importForeign: async () => { imports += 1; },
      getSessionManager: () => ({ save: async () => undefined }) as unknown as ReturnType<CommandCascadeContext["getSessionManager"]>,
    });
    try {
      const clear = await runCommandCascade(h.ctx, "/clear");
      const resume = await runCommandCascade(h.ctx, "/resume existing-session");
      const foreignResume = await runCommandCascade(h.ctx, "/resume-codex rollout-123");

      assert.equal(clear.handled, true);
      assert.equal(resume.handled, true);
      assert.equal(foreignResume.handled, true);
      assert.equal(resumes, 0);
      assert.equal(imports, 0);
      assert.equal(h.actions.some((action) => action.type === "RESET"), false);
      assert.equal(h.notices().filter((notice) => notice.title === "Session switch unavailable").length, 3);
    } finally {
      await h.cleanup();
    }
  });

  it("holds the foreground lock while a session-list selection restores", async () => {
    const h = await makeHarness();
    let finishRestore!: () => void;
    const restoreGate = new Promise<void>((resolve) => { finishRestore = resolve; });
    let restores = 0;
    try {
      const restoring = runSessionSwitchWhileForegroundIdle(
        h.ctx.foregroundCommandRunningRef,
        h.ctx.dispatch,
        h.ctx.setInput,
        async () => {
          restores += 1;
          await restoreGate;
          return true;
        },
      );

      assert.equal(h.ctx.foregroundCommandRunningRef.current, true);
      const specdev = await runCommandCascade(h.ctx, "/specdev-confirm");
      assert.equal(specdev.handled, true);
      assert.equal(restores, 1, "the in-flight selected-session restore remains the only switch");

      finishRestore();
      assert.equal(await restoring, true);
      assert.equal(h.ctx.foregroundCommandRunningRef.current, false);
    } finally {
      finishRestore();
      await h.cleanup();
    }
  });

  it("keeps /context a notice-only query", async () => {
    const h = await makeHarness();
    try {
      const result = await runCommandCascade(h.ctx, "/context");
      assert.equal(result.handled, true);
      assert.equal(h.notices()[0]?.title, "Context usage");
    } finally {
      await h.cleanup();
    }
  });

  it("clears todo items through /tasks clear", async () => {
    const h = await makeHarness();
    try {
      const result = await runCommandCascade(h.ctx, "/tasks clear");
      assert.equal(result.handled, true);
      assert.ok(h.actions.some((action) => action.type === "CLEAR_TODO_ITEMS"));
    } finally {
      await h.cleanup();
    }
  });

  it("reports a missing background-task manager for /bg-tasks", async () => {
    const h = await makeHarness();
    try {
      const result = await runCommandCascade(h.ctx, "/bg-tasks");
      assert.equal(result.handled, true);
      assert.equal(h.notices()[0]?.title, "Background tasks");
    } finally {
      await h.cleanup();
    }
  });

  it("returns the plan override for /plan <task> so a turn runs", async () => {
    const h = await makeHarness();
    try {
      const result = await runCommandCascade(h.ctx, "/plan add caching");
      assert.equal(result.handled, false);
      assert.equal(result.handled === false ? result.planTurnOverride?.forceMode : undefined, "plan");
      assert.equal(h.ctx.planCaptureRef.current?.prompt, "add caching");
    } finally {
      await h.cleanup();
    }
  });

  it("routes /specdev into a spec capture without running the executor", async () => {
    const h = await makeHarness();
    try {
      const result = await runCommandCascade(h.ctx, "/specdev ship the cache layer");
      assert.equal(result.handled, false);
      assert.equal(result.handled === false ? result.planTurnOverride?.forceMode : undefined, "plan");
      // The capture is tagged, and finalizePlanCapture uses that tag to refuse
      // saving a clarification-only answer.
      assert.deepEqual(h.ctx.planCaptureRef.current, { prompt: "ship the cache layer", kind: "spec" });
      assert.match(String(result.handled === false ? result.planTurnOverride?.prompt : ""), /SPEC MODE/);
      assert.equal(h.ctx.execCaptureRef.current, null);
    } finally {
      await h.cleanup();
    }
  });

  it("routes a custom /specdev shortcut with @file refs into a spec capture", async () => {
    const h = await makeHarness();
    try {
      await mkdir(path.join(h.ctx.cwd, ".mini-agent", "commands"), { recursive: true });
      await writeFile(path.join(h.ctx.cwd, "requirement.md"), "Build the cache layer.", "utf8");
      await writeFile(
        path.join(h.ctx.cwd, ".mini-agent", "commands", "dev.md"),
        "/specdev $ARGUMENTS\n",
        "utf8",
      );
      const result = await runCommandCascade(h.ctx, "/dev implement @requirement.md");
      assert.equal(result.handled, false);
      assert.equal(result.handled === false ? result.planTurnOverride?.forceMode : undefined, "plan");
      assert.match(String(result.handled === false ? result.planTurnOverride?.prompt : ""), /Build the cache layer\./);
      assert.match(String(h.ctx.planCaptureRef.current?.prompt ?? ""), /Build the cache layer\./);
      // The transcript row keeps the typed shortcut; only the model sees the
      // expanded document.
      assert.equal(
        result.handled === false ? result.planTurnOverride?.displayText : undefined,
        "/dev implement @requirement.md",
      );
    } finally {
      await h.cleanup();
    }
  });

  it("shows the typed /specdev @file line instead of the expanded document", async () => {
    const h = await makeHarness();
    try {
      await writeFile(path.join(h.ctx.cwd, "1.md"), "# Long document\n".repeat(200), "utf8");
      const result = await runCommandCascade(h.ctx, "/specdev @1.md add caching");
      assert.equal(result.handled, false);
      const override = result.handled === false ? result.planTurnOverride : undefined;
      assert.equal(override?.displayText, "/specdev @1.md add caching");
      assert.match(String(override?.prompt), /# Long document/);
    } finally {
      await h.cleanup();
    }
  });

  it("executes a confirmed /specdev when nothing is saved", async () => {
    const h = await makeHarness({
      localRoleLlmConfigsRef: { current: { coder: {} } as never },
      runSpecAgentTask: async () => "[]",
    });
    try {
      await runCommandCascade(h.ctx, "/specdev");
      await runCommandCascade(h.ctx, "/specdev-confirm direct");
      const result = await runCommandCascade(h.ctx, "/specdev-confirm");
      assert.equal(result.handled, true);
      assert.equal(h.ctx.planCaptureRef.current, null);
      const notice = h.notices().find((entry) => entry.title === "Spec");
      assert.match(notice?.text ?? "", /No saved spec/);
    } finally {
      await h.cleanup();
    }
  });

  it("asks for the coder model even when no spec is saved", async () => {
    const h = await makeHarness();
    try {
      const result = await runCommandCascade(h.ctx, "/specdev");
      assert.equal(result.handled, true);
      const question = h.actions.flatMap((action) =>
        action.type === "LOOP_EVENT" && action.event.type === "user_question" ? [action.event] : [],
      )[0];
      assert.ok(question);
      assert.match(question!.question, /How should \/specdev run/);
      assert.ok(question!.options?.includes("Run directly with the current session model"));
      assert.ok(question!.options?.includes("Use coder and reviewer subagents"));
    } finally {
      await h.cleanup();
    }
  });

  it("asks which coder subagent model a bare /specdev should use", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const planCwd = await mkdtemp(path.join(tmpdir(), "mini-agent-cascade-specdev-nocoder-"));
    await createAndSavePlan(
      planCwd,
      "ship it",
      "## 验收标准\n- [ ] writes src/a.ts",
      { autoApprove: true, approvedBy: "test" },
    );
    let toolCalls = 0;
    const h = await makeHarness({
      cwd: planCwd,
      getSessionManager: () => ({ sessionId: "specdev-role-test" }) as SessionManager,
      runDirectToolRef: async () => { toolCalls += 1; },
    });
    try {
      const result = await runCommandCascade(h.ctx, "/specdev");
      assert.equal(result.handled, true);
      assert.equal(toolCalls, 0);
      const question = h.actions.flatMap((action) =>
        action.type === "LOOP_EVENT" && action.event.type === "user_question" ? [action.event] : [],
      )[0];
      assert.ok(question);
      assert.match(question!.question, /How should \/specdev run/);
      assert.ok(question!.options?.includes("Run directly with the current session model"));
      assert.equal(h.ctx.foregroundCommandRunningRef.current, false);
    } finally {
      await h.cleanup();
      await rm(planCwd, { recursive: true, force: true });
    }
  });

  it("routes /specdev-model into the forced credential form with a resume target", async () => {
    const calls: Array<{
      reference: string;
      overrides: Record<string, unknown> | undefined;
      options: Record<string, unknown> | undefined;
    }> = [];
    const h = await makeHarness({
      selectModelRef: (reference, overrides, options) => {
        calls.push({ reference, overrides, options });
      },
    });
    try {
      const result = await runCommandCascade(
        h.ctx,
        "/specdev-model openai/gpt-5.2 https://gateway.example/v1 sk-test",
      );
      assert.equal(result.handled, true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.reference, "openai/gpt-5.2");
      assert.deepEqual(calls[0]!.overrides, {
        baseUrl: "https://gateway.example/v1",
        apiKey: "sk-test",
      });
      assert.deepEqual(calls[0]!.options, {
        forceSetup: true,
        onComplete: { kind: "specdev-coder" },
      });
      assert.equal(h.input(), "");
    } finally {
      await h.cleanup();
    }
  });

  it("opens clarification-stage coder setup for a free-form question without an execution resume target", async () => {
    const calls: Array<{ options: Record<string, unknown> | undefined }> = [];
    const h = await makeHarness({
      selectModelRef: (_reference, _overrides, options) => {
        calls.push({ options });
      },
    });
    try {
      h.ctx.state.pendingQuestion = {
        question: "Which cache?",
        title: "Requirement clarification",
        cursor: 0,
        selected: [],
        workflow: "specdev-clarification",
      };
      h.ctx.planCaptureRef.current = { prompt: "Add a cache", kind: "spec" };
      await runCommandCascade(h.ctx, "/specdev-model openai/gpt-5.2");
      assert.deepEqual(calls[0]?.options, {
        forceSetup: true,
        onComplete: { kind: "specdev-coder-clarification" },
      });
      assert.equal(h.ctx.state.pendingQuestion?.question, "Which cache?");
      assert.deepEqual(h.ctx.planCaptureRef.current, { prompt: "Add a cache", kind: "spec" });
    } finally {
      await h.cleanup();
    }
  });

  it("also asks before reusing an already bound coder model", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const planCwd = await mkdtemp(path.join(tmpdir(), "mini-agent-cascade-specdev-bound-"));
    await createAndSavePlan(
      planCwd,
      "ship it",
      "## 验收标准\n- [ ] writes src/a.ts",
      { autoApprove: true, approvedBy: "test" },
    );
    let toolCalls = 0;
    const h = await makeHarness({
      cwd: planCwd,
      localRoleLlmConfigsRef: { current: { coder: makeLlmConfig({ apiKey: "k", baseUrl: "http://localhost/v1", model: "coder-faux" }) } },
      runDirectToolRef: async () => {
        toolCalls += 1;
        return { result: { content: "ok", isError: false } };
      },
    });
    try {
      await runCommandCascade(h.ctx, "/specdev");
      const methodQuestion = h.actions.flatMap((action) =>
        action.type === "LOOP_EVENT" && action.event.type === "user_question" ? [action.event] : [],
      )[0];
      assert.ok(methodQuestion?.options?.includes("Use coder and reviewer subagents"));
      assert.equal(toolCalls, 0, "the method question must be answered before execution");
      await runCommandCascade(h.ctx, "/specdev-confirm subagent");
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if (h.actions.some((action) => action.type === "LOOP_EVENT" && action.event.type === "user_question" && /Which coder model/.test(action.event.question))) break;
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      }
      const modelQuestion = h.actions.flatMap((action) =>
        action.type === "LOOP_EVENT" && action.event.type === "user_question" ? [action.event] : [],
      ).at(-1);
      assert.ok(modelQuestion?.options?.includes("Continue with bound coder: custom/coder-faux"), JSON.stringify(h.actions.filter((action) => action.type === "LOOP_EVENT" && action.event.type === "user_question")));
      assert.ok(modelQuestion?.actions?.includes("/specdev-confirm model"));
    } finally {
      await h.cleanup();
      await rm(planCwd, { recursive: true, force: true });
    }
  });

  it("shows usage for a bare /specdev-model command", async () => {
    const h = await makeHarness();
    try {
      const result = await runCommandCascade(h.ctx, "/specdev-model");
      assert.equal(result.handled, true);
      assert.match(h.notices()[0]?.text ?? "", /Usage: \/specdev-model/);
      assert.equal(h.input(), "/specdev-model ");
    } finally {
      await h.cleanup();
    }
  });

  it("does not launch tools before a run-mode choice and cancels without keeping selection state", async () => {
    const planCwd = await mkdtemp(path.join(tmpdir(), "mini-agent-cascade-specdev-choice-"));
    await createAndSavePlan(planCwd, "ship it", "## 验收标准\n- [ ] writes src/a.ts", { autoApprove: true, approvedBy: "test" });
    let toolCalls = 0;
    const h = await makeHarness({ cwd: planCwd, runDirectToolRef: async () => { toolCalls += 1; } });
    try {
      await runCommandCascade(h.ctx, "/specdev");
      assert.equal(toolCalls, 0);
      assert.equal(h.ctx.specdevSelectionRef.current?.useSubagents, undefined as boolean | undefined);
      assert.equal(h.ctx.foregroundCommandRunningRef.current, false);
      await runCommandCascade(h.ctx, "/specdev-cancel");
      assert.equal(toolCalls, 0);
      assert.equal(h.ctx.specdevSelectionRef.current, undefined);
      await runCommandCascade(h.ctx, "/specdev");
      await runCommandCascade(h.ctx, "/specdev-confirm direct");
      assert.equal(toolCalls, 0);
      const selectedRun = h.ctx.specdevSelectionRef.current as { useSubagents?: boolean } | undefined;
      assert.equal(selectedRun?.useSubagents, false);
      const directRun = runCommandCascade(h.ctx, "/specdev-confirm");
      await directRun;
      assert.equal(h.ctx.foregroundCommandRunningRef.current, false);
      assert.equal(h.ctx.specdevSelectionRef.current, undefined);
    } finally {
      await h.cleanup();
      await rm(planCwd, { recursive: true, force: true });
    }
  });

  it("serialises bare /specdev while a foreground command is running", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let toolCalls = 0;
    const { mkdtemp } = await import("node:fs/promises");
    const planCwd = await mkdtemp(path.join(tmpdir(), "mini-agent-cascade-specdev-"));
    await createAndSavePlan(
      planCwd,
      "ship it",
      "## 验收标准\n- [ ] writes src/a.ts",
      { autoApprove: true, approvedBy: "test" },
    );
    const h = await makeHarness({
      cwd: planCwd,
      localRoleLlmConfigsRef: { current: { coder: makeLlmConfig({ apiKey: "k", baseUrl: "http://localhost/v1", model: "coder-faux" }) } },
      runDirectToolRef: async () => {
        toolCalls += 1;
        await gate;
        return { result: { content: "ok", isError: false } };
      },
    });
    try {
      await runCommandCascade(h.ctx, "/specdev-confirm subagent");
      const first = runCommandCascade(h.ctx, "/specdev-confirm model");
      for (let attempt = 0; attempt < 50 && toolCalls === 0; attempt += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      }
      assert.ok(toolCalls > 0, "the confirmed subagent run reached the coder before the second submit");
      const second = await runCommandCascade(h.ctx, "/specdev");
      assert.equal(second.handled, true);
      assert.ok(second.handled && "ownsForegroundCommand" in second && second.ownsForegroundCommand);
      release();
      await first;
      assert.equal(h.ctx.foregroundCommandRunningRef.current, false);
      assert.equal(toolCalls, 4, "only the first invocation drives coder/reviewer rounds");
    } finally {
      release();
      await h.cleanup();
      await rm(planCwd, { recursive: true, force: true });
    }
  });

  // ── P1-5: the model-selection card must not hold the foreground lock. Every
  //     path — cancel, dismiss, a chosen follow-up, or a thrown execution —
  //     must leave `foregroundCommandRunningRef` released so a re-typed
  //     /specdev passes the guard.
  it("leaves the foreground lock free after showing the coder model picker", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const planCwd = await mkdtemp(path.join(tmpdir(), "mini-agent-cascade-specdev-picker-"));
    await createAndSavePlan(planCwd, "ship it", "## 验收标准\n- [ ] writes src/a.ts", { autoApprove: true, approvedBy: "test" });
    let toolCalls = 0;
    const h = await makeHarness({ cwd: planCwd, runDirectToolRef: async () => { toolCalls += 1; } });
    try {
      const result = await runCommandCascade(h.ctx, "/specdev");
      assert.equal(result.handled, true);
      assert.equal(toolCalls, 0, "the picker is a display, not execution: no subagent launched");
      // The card is open but the execution lock must be released, so a
      // re-typed /specdev is not permanently swallowed by the guard.
      assert.equal(h.ctx.foregroundCommandRunningRef.current, false, "picker must not hold the foreground lock");
      const second = await runCommandCascade(h.ctx, "/specdev");
      assert.equal(second.handled, true);
      assert.ok(!(second.handled && "ownsForegroundCommand" in second && second.ownsForegroundCommand),
        "a re-typed /specdev must not be blocked by a stale lock");
    } finally {
      await h.cleanup();
      await rm(planCwd, { recursive: true, force: true });
    }
  });

  it("releases the foreground lock when the spec execution throws", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const planCwd = await mkdtemp(path.join(tmpdir(), "mini-agent-cascade-specdev-throw-"));
    await createAndSavePlan(planCwd, "ship it", "## 验收标准\n- [ ] writes src/a.ts", { autoApprove: true, approvedBy: "test" });
    const h = await makeHarness({
      cwd: planCwd,
      localRoleLlmConfigsRef: { current: { coder: makeLlmConfig({ apiKey: "k", baseUrl: "http://localhost/v1", model: "coder-faux" }) } },
      runDirectToolRef: async () => { throw new Error("provider exploded"); },
    });
    try {
      await runCommandCascade(h.ctx, "/specdev-confirm");
      // The execution branch acquired the lock; the thrown subagent error
      // must still flow through the finally and release it.
      assert.equal(h.ctx.foregroundCommandRunningRef.current, false, "a thrown execution must release the lock");
      const second = await runCommandCascade(h.ctx, "/specdev-confirm");
      assert.equal(second.handled, true);
      assert.ok(!(second.handled && "ownsForegroundCommand" in second && second.ownsForegroundCommand),
        "a re-typed /specdev-confirm must not be blocked after a thrown run");
    } finally {
      await h.cleanup();
      await rm(planCwd, { recursive: true, force: true });
    }
  });

  it("does not block model role selection before confirming the SpecDev run", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const planCwd = await mkdtemp(path.join(tmpdir(), "mini-agent-cascade-specdev-chain-"));
    await createAndSavePlan(planCwd, "ship it", "## 验收标准\n- [ ] writes src/a.ts", { autoApprove: true, approvedBy: "test" });
    let calls = 0;
    const h = await makeHarness({
      cwd: planCwd,
      getSessionManager: () => ({ sessionId: "specdev-role-test" }) as SessionManager,
      runDirectToolRef: async () => { calls += 1; return { result: { content: "ok", isError: false } }; },
    });
    try {
      const first = await runCommandCascade(h.ctx, "/specdev");
      assert.equal(first.handled, true);
      assert.equal(h.ctx.foregroundCommandRunningRef.current, false);
      await runCommandCascade(h.ctx, "/specdev-confirm subagent");
      assert.equal(calls, 0, "selecting subagents must ask for a model before execution");
      const second = await runCommandCascade(h.ctx, "/model-role coder test-profile");
      assert.equal(second.handled, true);
      assert.equal(calls, 0, "model binding alone must not bypass the explicit model confirmation");
      await h.cleanup();
      await rm(planCwd, { recursive: true, force: true });
    } finally {
      await h.cleanup();
      await rm(planCwd, { recursive: true, force: true });
    }
  });

  it("uses the explicit gateway protocol saved in a model role profile", async () => {
    const storeDir = await mkdtemp(path.join(tmpdir(), "mini-agent-role-protocol-"));
    const storePath = path.join(storeDir, "models.json");
    const previousStorePath = process.env.MINI_AGENT_MODEL_CONFIG;
    try {
      process.env.MINI_AGENT_MODEL_CONFIG = storePath;
      await writeFile(storePath, JSON.stringify({
        version: 1,
        activeProfile: null,
        profiles: {
          responses: {
            model: "openai/gpt-5.2",
            baseUrl: "https://gateway.example/v1",
            apiKey: "role-test-key",
            protocol: "openai-responses",
            thinkingLevel: "high",
            timeoutMs: 12_000,
            firstResponseTimeoutMs: 14_000,
            streamIdleTimeoutMs: 16_000,
          },
        },
        subagentRoles: { coder: "responses" },
      }), "utf8");

      const h = await makeHarness({
        getSessionManager: () => ({ sessionId: "clarification-role-test" }) as SessionManager,
      });
      try {
        h.ctx.state.pendingQuestion = {
          question: "Which cache?",
          title: "Requirement clarification",
          options: ["Redis", "SQLite"],
          cursor: 0,
          selected: [],
          workflow: "specdev-clarification",
        };
        h.ctx.planCaptureRef.current = { prompt: "Add a cache", kind: "spec" };

        const result = await runCommandCascade(h.ctx, "/model-role coder responses");
        assert.equal(result.handled, true);
        assert.deepEqual(h.ctx.state.pendingQuestion, {
          question: "Which cache?",
          title: "Requirement clarification",
          options: ["Redis", "SQLite"],
          cursor: 0,
          selected: [],
          workflow: "specdev-clarification",
        });
        assert.deepEqual(h.ctx.planCaptureRef.current, { prompt: "Add a cache", kind: "spec" });
        const localConfig = h.ctx.localRoleLlmConfigsRef.current.coder;
        assert.equal(localConfig?.piModel?.api, "openai-responses");
        assert.equal(localConfig?.thinkingLevel, "high");
        assert.equal(localConfig?.timeoutMs, 12_000);

        const globalConfig = buildRoleLlmConfigs(h.ctx.llm).coder;
        assert.equal(globalConfig?.piModel?.api, "openai-responses");
        assert.equal(globalConfig?.thinkingLevel, "high");
        assert.equal(globalConfig?.firstResponseTimeoutMs, 14_000);
        assert.equal(globalConfig?.streamIdleTimeoutMs, 16_000);
      } finally {
        await h.cleanup();
      }
    } finally {
      if (previousStorePath === undefined) delete process.env.MINI_AGENT_MODEL_CONFIG;
      else process.env.MINI_AGENT_MODEL_CONFIG = previousStorePath;
      await rm(storeDir, { recursive: true, force: true });
    }
  });

  // ── Behavior-lock tests for each command family, added before any split of
  // runCommandCascade into domain handlers. Each pins the observable effects
  // (dispatch, input, refs, callbacks) so a refactor cannot silently drop a
  // branch or reorder the cascade.

  it("routes /exit and /quit through exit()", async () => {
    for (const command of ["/exit", "/quit"]) {
      let exited = 0;
      const h = await makeHarness({ exit: () => { exited += 1; } });
      try {
        const result = await runCommandCascade(h.ctx, command);
        assert.equal(result.handled, true, command);
        assert.equal(exited, 1, command);
        assert.deepEqual(h.notices(), []);
      } finally {
        await h.cleanup();
      }
    }
  });

  it("routes /resume without a prefix back into the input for the overlay", async () => {
    const h = await makeHarness();
    try {
      let resumedWith = "";
      const ctx = { ...h.ctx, resumeSession: async (prefix: string) => { resumedWith = prefix; return true; } };
      const result = await runCommandCascade(ctx, "/resume");
      assert.equal(result.handled, true);
      assert.equal(h.input(), "/resume");
      assert.equal(resumedWith, "");
    } finally {
      await h.cleanup();
    }
  });

  it("resumes a session through /resume <prefix>", async () => {
    const h = await makeHarness();
    try {
      const resumed: string[] = [];
      const ctx = { ...h.ctx, resumeSession: async (prefix: string) => { resumed.push(prefix); return true; } };
      const result = await runCommandCascade(ctx, "/resume abc123");
      assert.equal(result.handled, true);
      assert.deepEqual(resumed, ["abc123"]);
      assert.equal(h.input(), "");
    } finally {
      await h.cleanup();
    }
  });

  it("imports a foreign transcript through /resume-claude <ref>", async () => {
    const h = await makeHarness();
    try {
      const imports: Array<{ source: string; reference: string }> = [];
      const ctx = { ...h.ctx, importForeign: async (source: "claude" | "codex", reference: string) => { imports.push({ source, reference }); } };
      const result = await runCommandCascade(ctx, "/resume-claude login-bug");
      assert.equal(result.handled, true);
      assert.deepEqual(imports, [{ source: "claude", reference: "login-bug" }]);
    } finally {
      await h.cleanup();
    }
  });

  it("opens missing MCP status as dismissible details, not a transcript notice", async () => {
    const details: Array<{ title: string; text: string } | null> = [];
    const h = await makeHarness({ setMcpDetails: (value) => details.push(value) });
    try {
      const result = await runCommandCascade(h.ctx, "/mcp");
      assert.equal(result.handled, true);
      assert.deepEqual(h.notices(), []);
      assert.equal(details[0]?.title, "MCP status");
      assert.match(details[0]?.text ?? "", /unavailable in this session/);
    } finally {
      await h.cleanup();
    }
  });

  it("copies the last response through /copy last", async () => {
    const h = await makeHarness();
    try {
      const targets: string[] = [];
      const ctx = { ...h.ctx, copyResolvedText: async (target?: string) => { targets.push(target ?? "auto"); } };
      const result = await runCommandCascade(ctx, "/copy last");
      assert.equal(result.handled, true);
      assert.deepEqual(targets, ["last"]);
    } finally {
      await h.cleanup();
    }
  });

  it("searches the in-memory transcript through /search and scrolls a unique hit", async () => {
    const h = await makeHarness();
    try {
      const messages = [
        { kind: "user" as const, text: "first question" },
        { kind: "assistant" as const, text: "an answer about widgets" },
        { kind: "assistant" as const, text: "a closing note" },
      ];
      const ctx = { ...h.ctx, state: { ...h.ctx.state, messages } };
      const result = await runCommandCascade(ctx, "/search widgets");
      assert.equal(result.handled, true);
      const notice = h.notices().find((entry) => entry.title === "Transcript search");
      assert.ok(notice);
      assert.match(notice.text, /1 match for "widgets"/);
      assert.match(notice.text, /#1 \[assistant\]/);
      assert.ok(h.actions.some((action) => action.type === "SCROLL_TO"));
      assert.equal(h.input(), "");
    } finally {
      await h.cleanup();
    }
  });

  it("does not scroll when /search has several hits, and reports none when empty", async () => {
    const h = await makeHarness();
    try {
      const messages = [
        { kind: "user" as const, text: "widgets here" },
        { kind: "assistant" as const, text: "more widgets" },
      ];
      const ctx = { ...h.ctx, state: { ...h.ctx.state, messages } };
      await runCommandCascade(ctx, "/search widgets");
      assert.ok(!h.actions.some((action) => action.type === "SCROLL_TO"), "ambiguous hits must not jump");

      await runCommandCascade(ctx, "/search absent-term");
      const notice = h.notices().find((entry) => entry.text.includes("No matches"));
      assert.ok(notice);
    } finally {
      await h.cleanup();
    }
  });

  it("queues a pending image through /image <path> and clears with /image clear", async () => {
    const added: string[] = [];
    let cleared = false;
    const missingPath = path.join(await (async () => {
      const h = await makeHarness();
      await h.cleanup();
      return h.ctx.cwd;
    })(), "does-not-exist.png");
    const h = await makeHarness({
      addPendingImageRef: () => { added.push("ok"); return true; },
      pendingImagesRef: { current: [] } as never,
    });
    try {
      const result = await runCommandCascade(h.ctx, "/image clear");
      assert.equal(result.handled, true);
      assert.ok(h.actions.some((action) => action.type === "CLEAR_PENDING_IMAGES"));
      // A missing file must produce an attachment error action, not a crash
      // (the action carries the message; ADD_NOTICE is not used here).
      const h2 = await makeHarness();
      try {
        const result2 = await runCommandCascade(h2.ctx, `/image ${missingPath}`);
        assert.equal(result2.handled, true);
        const attachmentError = h2.actions.find((action) => action.type === "ATTACHMENT_ERROR");
        assert.ok(attachmentError, "expected ATTACHMENT_ERROR action");
        assert.match(attachmentError.type === "ATTACHMENT_ERROR" ? attachmentError.message : "", /Unable to attach image/);
      } finally {
        await h2.cleanup();
      }
    } finally {
      await h.cleanup();
    }
  });

  it("reports no changed files for /diff in a clean workspace", async () => {
    const h = await makeHarness();
    try {
      const result = await runCommandCascade(h.ctx, "/diff");
      assert.equal(result.handled, true);
      assert.equal(h.notices()[0]?.title, "Git diff");
    } finally {
      await h.cleanup();
    }
  });

  it("opens the theme dialog for /theme without a name", async () => {
    const h = await makeHarness();
    try {
      let openCount = 0;
      const ctx = { ...h.ctx, setThemeDialogOpen: () => { openCount += 1; } };
      const result = await runCommandCascade(ctx, "/theme");
      assert.equal(result.handled, true);
      assert.equal(openCount, 1);
    } finally {
      await h.cleanup();
    }
  });

  it("rejects an unknown theme name with the catalog", async () => {
    const h = await makeHarness();
    try {
      const result = await runCommandCascade(h.ctx, "/theme not-a-theme");
      assert.equal(result.handled, true);
      const notice = h.notices()[0];
      assert.equal(notice?.title, "Theme");
      assert.match(notice?.text ?? "", /Unknown theme/);
    } finally {
      await h.cleanup();
    }
  });

  it("routes todos-run through runTodosCommand without dispatching a user message", async () => {
    const h = await makeHarness();
    try {
      const calls: string[] = [];
      const ctx = { ...h.ctx, runTodosCommand: async (input: string) => { calls.push(input); } };
      const result = await runCommandCascade(ctx, "/tasks run --parallel");
      assert.equal(result.handled, true);
      assert.deepEqual(calls, ["/tasks run --parallel"]);
      assert.ok(!h.actions.some((action) => action.type === "USER_MESSAGE"));
    } finally {
      await h.cleanup();
    }
  });

  it("dispatches direct tool calls for /read, /bash, /ls, /find, /grep", async () => {
    const cases: Array<[string, string, Record<string, unknown>]> = [
      ["/read package.json", "read", { path: "package.json" }],
      ["/bash echo hi", "bash", { command: "echo hi" }],
      ["/ls src", "ls", { path: "src" }],
      ["/find TODO src", "find", { pattern: "TODO", path: "src" }],
      ["/grep name src", "grep", { pattern: "name", path: "src" }],
    ];
    for (const [input, tool, args] of cases) {
      const h = await makeHarness();
      try {
        const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
        const ctx = { ...h.ctx, runDirectToolRef: async (toolName: string, callArgs: Record<string, unknown>) => { calls.push({ name: toolName, args: callArgs }); } };
        const result = await runCommandCascade(ctx, input);
        assert.equal(result.handled, true, input);
        assert.ok(h.actions.some((action) => action.type === "USER_MESSAGE"), input);
        assert.deepEqual(calls, [{ name: tool, args }], input);
        assert.ok(h.actions.some((action) => action.type === "LOOP_EVENT"), input);
      } finally {
        await h.cleanup();
      }
    }
  });

  it("keeps /tasks-pane open only the tasks pane", async () => {
    const h = await makeHarness();
    try {
      let tasksPane = 0;
      let bgPanel = 0;
      const ctx = {
        ...h.ctx,
        setTasksPaneOpen: () => { tasksPane += 1; },
        setBgPanelOpen: () => { bgPanel += 1; },
      };
      const result = await runCommandCascade(ctx, "/tasks-pane");
      assert.equal(result.handled, true);
      assert.equal(tasksPane, 1);
      assert.equal(bgPanel, 0);
      assert.equal(ctx.acModeRef.current ?? h.acMode(), null);
    } finally {
      await h.cleanup();
    }
  });

  it("sends input to an exact background-task match", async () => {
    const h = await makeHarness();
    try {
      const sent: Array<{ taskId: string; text: string }> = [];
      const manager = {
        initialize: async () => undefined,
        list: async () => [{ taskId: "task-abc12345", name: "watcher", status: "running", durationMs: 1000, exitCode: null }],
        send: async (taskId: string, payload: { text: string }) => { sent.push({ taskId, text: payload.text }); },
      };
      const ctx = { ...h.ctx, getBgManager: () => manager as never };
      // References are taskId prefixes: "abc12345" does NOT prefix "task-abc12345",
      // so use a prefix that matches from the start of the id.
      const result = await runCommandCascade(ctx, "/bg-tasks task-abc send check the logs");
      assert.equal(result.handled, true);
      assert.deepEqual(sent, [{ taskId: "task-abc12345", text: "check the logs" }]);
      assert.equal(h.notices()[0]?.title, "Background task");
    } finally {
      await h.cleanup();
    }
  });

  it("shows a usage hint for a bare /bg", async () => {
    const h = await makeHarness();
    try {
      const calls: string[] = [];
      const ctx = { ...h.ctx, launchBackgroundTask: async (task: string) => { calls.push(task); return {}; } };
      const result = await runCommandCascade(ctx, "/bg");
      assert.equal(result.handled, true);
      assert.match(h.notices()[0]?.text ?? "", /Usage: \/bg <task>/);
      assert.equal(h.input(), "");
      assert.deepEqual(calls, [], "a bare /bg must not start a task");
    } finally {
      await h.cleanup();
    }
  });

  it("starts a read-only background task through /bg <task>", async () => {
    const h = await makeHarness();
    try {
      const calls: string[] = [];
      const ctx = {
        ...h.ctx,
        launchBackgroundTask: async (task: string) => { calls.push(task); return { taskId: "sub_1234" }; },
      };
      const result = await runCommandCascade(ctx, "/bg explain the retry logic in src/llm");
      assert.equal(result.handled, true);
      assert.deepEqual(calls, ["explain the retry logic in src/llm"]);
      const notice = h.notices()[0];
      assert.equal(notice?.title, "Background task started");
      assert.match(notice?.text ?? "", /sub_1234/);
      assert.equal(h.input(), "");
    } finally {
      await h.cleanup();
    }
  });

  it("reports a failed /bg launch without starting a turn", async () => {
    const h = await makeHarness();
    try {
      const ctx = { ...h.ctx, launchBackgroundTask: async () => ({ error: "The subagent tool is not available." }) };
      const result = await runCommandCascade(ctx, "/bg do research");
      assert.equal(result.handled, true);
      const notice = h.notices()[0];
      assert.equal(notice?.title, "Background task failed");
      assert.match(notice?.text ?? "", /The subagent tool is not available/);
    } finally {
      await h.cleanup();
    }
  });

  it("reports ambiguous background-task references instead of guessing", async () => {
    const h = await makeHarness();
    try {
      let sentCount = 0;
      const manager = {
        initialize: async () => undefined,
        list: async () => [
          { taskId: "task-abc11111", name: "one", status: "running", durationMs: 1, exitCode: null },
          { taskId: "task-abc22222", name: "two", status: "running", durationMs: 1, exitCode: null },
        ],
        send: async () => { sentCount += 1; },
      };
      const ctx = { ...h.ctx, getBgManager: () => manager as never };
      const result = await runCommandCascade(ctx, "/bg-tasks task-abc send x");
      assert.equal(result.handled, true);
      assert.equal(sentCount, 0);
      assert.match(h.notices()[0]?.text ?? "", /ambiguous/);
    } finally {
      await h.cleanup();
    }
  });

  it("activates skill names through /skill <name>", async () => {
    const h = await makeHarness();
    try {
      const setNames: string[][] = [];
      const ctx = { ...h.ctx, setSkillNames: (names: string[]) => { setNames.push(names); } };
      const result = await runCommandCascade(ctx, "/skill test-driven-development");
      assert.equal(result.handled, true);
      const notice = h.notices()[0];
      assert.equal(notice?.title, "Skills");
      assert.ok(Array.isArray(setNames[0]));
    } finally {
      await h.cleanup();
    }
  });
});
