/// <reference types="../ink-testing-library.d.ts" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { Text } from "ink";
import { useMcpFailureNotice, useMcpStatus } from "../src/tui/features/mcp-status/index.ts";
import { useTodoRunConfirmation } from "../src/tui/features/todo-run-confirm/index.ts";
import { useBgTaskBadge, type BgTaskBadge } from "../src/tui/features/bg-task-badge/index.ts";
import type { McpServerState, McpServerStatus } from "../src/mcp/types.ts";
import type { BgTaskManager } from "../src/bg-tasks/manager.js";
import type { PendingTodoRunPlan, TuiAction } from "../src/tui/state.ts";

const render = (await import("ink-testing-library")).render;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function server(id: string, state: McpServerState): McpServerStatus {
  return { id, transport: "stdio", required: false, state, toolCount: 0 };
}

describe("useMcpStatus", () => {
  it("follows the connecting to ready transition, then stops polling", async () => {
    let state: McpServerState = "connecting";
    let reads = 0;
    const source = () => {
      reads += 1;
      return [server("a", state)];
    };
    function Harness(): React.ReactElement {
      return React.createElement(Text, null, useMcpStatus(source) ?? "none");
    }
    const view = render(React.createElement(Harness));
    try {
      await sleep(50);
      assert.match(view.lastFrame() ?? "", /MCP 1 connecting/);
      state = "ready";
      await sleep(750);
      assert.match(view.lastFrame() ?? "", /MCP 1 ready/);
      const settledReads = reads;
      await sleep(1200);
      assert.equal(reads, settledReads, "polling must stop once no server is connecting");
    } finally {
      view.unmount();
    }
  });

  it("renders no segment without a status source", async () => {
    function Harness(): React.ReactElement {
      return React.createElement(Text, null, useMcpStatus(undefined) ?? "none");
    }
    const view = render(React.createElement(Harness));
    try {
      await sleep(30);
      assert.match(view.lastFrame() ?? "", /none/);
    } finally {
      view.unmount();
    }
  });
});

describe("useMcpFailureNotice", () => {
  it("raises a notice and exits when a required server failed", async () => {
    const actions: TuiAction[] = [];
    let exits = 0;
    const failure = { promise: Promise.resolve<Error | undefined>(new Error("boom")) };
    function Harness(): React.ReactElement {
      useMcpFailureNotice(failure, (action) => actions.push(action), () => {
        exits += 1;
      });
      return React.createElement(Text, null, "x");
    }
    const view = render(React.createElement(Harness));
    try {
      await sleep(40);
      assert.equal(exits, 1);
      const notice = actions[0] as Extract<TuiAction, { type: "ADD_NOTICE" }>;
      assert.equal(notice.type, "ADD_NOTICE");
      assert.equal(notice.title, "MCP unavailable");
      assert.match(notice.text, /boom/);
    } finally {
      view.unmount();
    }
  });

  it("stays silent when startup succeeded", async () => {
    const actions: TuiAction[] = [];
    let exits = 0;
    const ok = { promise: Promise.resolve<Error | undefined>(undefined) };
    function Harness(): React.ReactElement {
      useMcpFailureNotice(ok, (action) => actions.push(action), () => {
        exits += 1;
      });
      return React.createElement(Text, null, "x");
    }
    const view = render(React.createElement(Harness));
    try {
      await sleep(40);
      assert.equal(exits, 0);
      assert.equal(actions.length, 0);
    } finally {
      view.unmount();
    }
  });
});

describe("useTodoRunConfirmation", () => {
  const plan = { parsed: { raw: "/todos run" } } as unknown as PendingTodoRunPlan;

  function mount(options: { pending: PendingTodoRunPlan | undefined; active: boolean }) {
    const calls: string[] = [];
    const actions: TuiAction[] = [];
    function Harness(): React.ReactElement {
      useTodoRunConfirmation((action) => actions.push(action), {
        pending: options.pending,
        active: options.active,
        clear: () => calls.push("clear"),
        run: () => calls.push("run"),
      });
      return React.createElement(Text, null, "x");
    }
    return { view: render(React.createElement(Harness)), calls, actions };
  }

  it("accepts with A and runs the plan after clearing it", async () => {
    const { view, calls } = mount({ pending: plan, active: true });
    try {
      await sleep(30);
      view.stdin.write("a");
      await sleep(30);
      assert.deepEqual(calls, ["clear", "run"]);
    } finally {
      view.unmount();
    }
  });

  it("cancels with D and reports it", async () => {
    const { view, calls, actions } = mount({ pending: plan, active: true });
    try {
      await sleep(30);
      view.stdin.write("d");
      await sleep(30);
      assert.deepEqual(calls, ["clear"]);
      const notice = actions[0] as Extract<TuiAction, { type: "ADD_NOTICE" }>;
      assert.equal(notice.text, "Run cancelled.");
    } finally {
      view.unmount();
    }
  });

  it("ignores keys when the session is inactive or nothing is pending", async () => {
    const inactive = mount({ pending: plan, active: false });
    const idle = mount({ pending: undefined, active: true });
    try {
      await sleep(30);
      inactive.view.stdin.write("a");
      idle.view.stdin.write("a");
      await sleep(30);
      assert.deepEqual(inactive.calls, []);
      assert.deepEqual(idle.calls, []);
    } finally {
      inactive.view.unmount();
      idle.view.unmount();
    }
  });
});

describe("useBgTaskBadge", () => {
  it("counts running and starting tasks, and polls only while the count is non-zero", async () => {
    let tasks: { status: string }[] = [{ status: "running" }, { status: "starting" }, { status: "completed" }];
    let lists = 0;
    const manager = {
      initialize: async () => undefined,
      list: async () => {
        lists += 1;
        return tasks;
      },
    } as unknown as BgTaskManager;
    const getManager = () => manager;
    const holder: { badge?: BgTaskBadge } = {};
    function Harness(): React.ReactElement {
      holder.badge = useBgTaskBadge(getManager);
      return React.createElement(Text, null, `count=${holder.badge.count}`);
    }
    const view = render(React.createElement(Harness));
    try {
      await sleep(40);
      assert.match(view.lastFrame() ?? "", /count=0/);
      assert.equal(lists, 0, "an idle badge must not poll");

      await holder.badge!.refresh();
      await sleep(40);
      assert.match(view.lastFrame() ?? "", /count=2/);

      tasks = [];
      await sleep(1300);
      assert.match(view.lastFrame() ?? "", /count=0/);
      const readsAtZero = lists;
      await sleep(1300);
      assert.equal(lists, readsAtZero, "polling must stop once the count returns to zero");
    } finally {
      view.unmount();
    }
  });
});
