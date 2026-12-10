import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  missingCoderModelNotice,
  missingSpecNotice,
  parseRequirementCommand,
  runSpecCommand,
  specNotSavedNotice,
  specSavedNotice,
  specWithoutCriteriaNotice,
  type SpecRunDeps,
} from "../src/tui/requirement-commands.ts";
import { finalizePlanCapture } from "../src/tui/plan-commands.ts";
import { createAndSavePlan, loadPlanDocument } from "../src/plan/index.ts";
import { PermissionManager } from "../src/permissions.ts";
import { makeLlmConfig } from "../src/llm/index.ts";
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
  profile: string | undefined;
  task: string;
  runInBackground: unknown;
};

/** Record every direct `subagent` call and shape the reply like the real tool. */
function subagentStub(
  calls: SubagentCall[],
  respond: (call: SubagentCall) => { content: string; isError: boolean },
): (toolName: string, args: Record<string, unknown>) => Promise<unknown> {
  return async (toolName, args) => {
    const call: SubagentCall = {
      toolName,
      profile: typeof args.profile === "string" ? args.profile : undefined,
      task: typeof args.task === "string" ? args.task : "",
      runInBackground: args.runInBackground,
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
  it("parses /spec <task> into a spec command carrying the clarification prompt", () => {
    const parsed = parseRequirementCommand("/spec ship it");
    assert.equal(parsed?.kind, "spec");
    if (parsed?.kind !== "spec") return;
    assert.equal(parsed.task, "ship it");
    assert.match(parsed.prompt, /SPEC MODE/);
    assert.ok(parsed.prompt.startsWith("ship it"));
  });

  it("rejects a bare or whitespace-only /spec with the usage text", () => {
    for (const input of ["/spec", "/spec   "]) {
      const parsed = parseRequirementCommand(input);
      assert.equal(parsed?.kind, "invalid", `unexpected result for ${JSON.stringify(input)}`);
      if (parsed?.kind !== "invalid") continue;
      assert.match(parsed.text, /\/spec <requirement>|Usage/i);
    }
  });

  it("parses only the bare /spec-run form", () => {
    assert.equal(parseRequirementCommand("/spec-run")?.kind, "run");
    assert.equal(parseRequirementCommand("/spec-run extra arg"), undefined);
  });

  it("leaves /plan and /plan-run to the plan commands", () => {
    assert.equal(parseRequirementCommand("/plan ship it"), undefined);
    assert.equal(parseRequirementCommand("/plan-run"), undefined);
  });
});

describe("requirement notices", () => {
  it("points at /spec-run once a spec is saved", () => {
    assert.match(specSavedNotice(), /\/spec-run/);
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
});

describe("runSpecCommand", () => {
  it("stops with a notice when no coder model is bound", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-nocoder-"));
    const previousStore = process.env.MINI_AGENT_MODEL_CONFIG;
    process.env.MINI_AGENT_MODEL_CONFIG = path.join(cwd, "models.json");
    try {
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
      await createAndSavePlan(cwd, "ship it", ["## 需求", "- 做一个东西", "", "## 文件", "- src/a.ts"].join("\n"));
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
        "- 实现 ship it",
        "",
        "## 验收标准",
        ...criteria.map((criterion) => `- [ ] ${criterion}`),
      ].join("\n"));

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
          call.profile === "reviewer"
            ? { content: passingVerdict(criteria), isError: false }
            : { content: "implemented src/a.ts and added a test", isError: false }),
        persistSessionSnapshot: async (messages) => {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          persistedMessages = messages;
          persistResolved = true;
        },
      }));

      // Both roles ran through the direct subagent tool, in the foreground.
      const coderCall = calls.find((call) => call.profile === "coder");
      const reviewerCall = calls.find((call) => call.profile === "reviewer");
      assert.ok(coderCall, "coder sub-agent was called");
      assert.ok(reviewerCall, "reviewer sub-agent was called");
      assert.equal(coderCall!.toolName, "subagent");
      assert.equal(coderCall!.runInBackground, false);
      assert.equal(reviewerCall!.runInBackground, false);
      // The coder receives the saved requirement; the reviewer receives the
      // criteria plus the coder report and must answer with a JSON verdict.
      assert.match(coderCall!.task, /ship it/);
      assert.match(reviewerCall!.task, /```json/);
      for (const criterion of criteria) {
        assert.ok(reviewerCall!.task.includes(criterion), `review prompt lists ${criterion}`);
      }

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

  it("restores the original permission mode and records a failure when the coder errors", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-spec-fail-"));
    try {
      const criteria = ["writes src/a.ts"];
      await createAndSavePlan(cwd, "ship it", [
        "## 验收标准",
        ...criteria.map((criterion) => `- [ ] ${criterion}`),
      ].join("\n"));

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
      await createAndSavePlan(cwd, "ship it", ["## 验收标准", "- [ ] writes src/a.ts"].join("\n"));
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
      assert.match(noticeTexts(actions).join("\n"), /\/spec-run/);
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
