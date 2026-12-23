import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Dispatch } from "react";
import { handleGoalSubmit, type GoalSubmitDeps } from "../src/tui/session/goal-submit.ts";
import type { GoalSessionContext } from "../src/goal/index.ts";
import type { TuiAction } from "../src/tui/state.ts";
import type { SubagentTaskRegistry } from "../src/subagent/task-registry.ts";

type Harness = {
  deps: GoalSubmitDeps;
  notices: () => { title: string | undefined; text: string }[];
  input: () => string;
};

function makeHarness(overrides: {
  goalSession?: GoalSessionContext | null;
  enabled?: boolean;
} = {}): Harness {
  const actions: TuiAction[] = [];
  let input = "/goal ship it";
  const dispatch = ((action: TuiAction) => { actions.push(action); }) as Dispatch<TuiAction>;
  const deps: GoalSubmitDeps = {
    dispatch,
    setInput: (value) => { input = value; },
    goalConfig: { enabled: overrides.enabled ?? true },
    getGoalSession: () => (overrides.goalSession === undefined ? null : overrides.goalSession),
    projectCwd: "/tmp/ws",
    conversationId: () => "sess-1",
    registry: {} as SubagentTaskRegistry,
  };
  return {
    deps,
    input: () => input,
    notices: () => actions
      .filter((action): action is Extract<TuiAction, { type: "ADD_NOTICE" }> => action.type === "ADD_NOTICE")
      .map((action) => ({ title: action.title, text: action.text })),
  };
}

function fakeGoalSession(state: { raw?: { objective: string } } = {}): GoalSessionContext {
  return {
    sessionId: "sess-1",
    store: {},
    manager: {
      get: async () => (state.raw ? { raw: state.raw, snapshot: {} } : undefined),
      setFromUser: async () => ({ objective: "ship it", status: "active", tokensUsed: 0 }),
    },
    runtime: {},
    tools: [],
  } as unknown as GoalSessionContext;
}

describe("handleGoalSubmit", () => {
  it("clears the prompt before doing anything else", async () => {
    const h = makeHarness({ goalSession: fakeGoalSession() });
    await handleGoalSubmit({ kind: "status" }, h.deps);
    assert.equal(h.input(), "");
  });

  it("reports the disabled feature without touching the goal store", async () => {
    const h = makeHarness({ enabled: false });
    const outcome = await handleGoalSubmit({ kind: "status" }, h.deps);
    assert.deepEqual(outcome, { kind: "handled" });
    assert.equal(h.notices()[0]?.title, "Goals");
    assert.match(h.notices()[0]?.text ?? "", /MINI_AGENT_GOALS=0/);
  });

  it("stops quietly when the goal session cannot be created", async () => {
    const h = makeHarness({ goalSession: null });
    const outcome = await handleGoalSubmit({ kind: "status" }, h.deps);
    assert.deepEqual(outcome, { kind: "handled" });
    assert.deepEqual(h.notices(), []);
  });

  it("reports an invalid objective as a notice", async () => {
    const h = makeHarness({ goalSession: fakeGoalSession() });
    const outcome = await handleGoalSubmit({ kind: "invalid", message: "Goal objective must not be empty." }, h.deps);
    assert.deepEqual(outcome, { kind: "handled" });
    assert.equal(h.notices()[0]?.title, "Goal");
  });

  it("prints the current goal for /goal status", async () => {
    const h = makeHarness({ goalSession: fakeGoalSession({ raw: { objective: "ship it" } }) });
    const outcome = await handleGoalSubmit({ kind: "status" }, h.deps);
    assert.deepEqual(outcome, { kind: "handled" });
    assert.match(h.notices()[0]?.text ?? "", /Goal/);
  });

  it("returns the objective as a kickoff prompt for /goal <objective>", async () => {
    const h = makeHarness({ goalSession: fakeGoalSession() });
    const outcome = await handleGoalSubmit({ kind: "set", objective: "ship it" }, h.deps);
    assert.deepEqual(outcome, { kind: "kickoff", prompt: "ship it" });
  });

  it("neutralizes a self-referencing objective so it cannot re-parse as /goal", async () => {
    const h = makeHarness({ goalSession: fakeGoalSession() });
    const outcome = await handleGoalSubmit({ kind: "set", objective: "goal ship it" }, h.deps);
    assert.deepEqual(outcome, { kind: "kickoff", prompt: "Work on: goal ship it" });
  });

  it("surfaces a store failure as a notice and does not kick off a turn", async () => {
    const session = fakeGoalSession();
    (session.manager as unknown as { setFromUser: () => Promise<never> }).setFromUser = async () => {
      throw new Error("goal store locked");
    };
    const h = makeHarness({ goalSession: session });
    const outcome = await handleGoalSubmit({ kind: "set", objective: "ship it" }, h.deps);
    assert.deepEqual(outcome, { kind: "handled" });
    assert.match(h.notices()[0]?.text ?? "", /goal store locked/);
  });
});
