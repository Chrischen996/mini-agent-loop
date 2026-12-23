import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Dispatch } from "react";
import { sendNowWhileBusy, type SendNowDeps } from "../src/tui/session/send-now.ts";
import { PromptQueue } from "../src/tui/prompt-queue.ts";
import type { TuiAction, TuiState } from "../src/tui/state.ts";

type Harness = {
  deps: SendNowDeps;
  queue: PromptQueue;
  input: () => string;
  aborts: string[];
  notices: string[];
};

function makeHarness(overrides: { busy?: boolean; foregroundWaiting?: boolean } = {}): Harness {
  const queue = new PromptQueue();
  let input = "";
  const aborts: string[] = [];
  const notices: string[] = [];
  const actions: TuiAction[] = [];

  const deps: SendNowDeps = {
    getState: () => ({ busy: overrides.busy ?? true } as TuiState),
    dispatch: ((action: TuiAction) => {
      actions.push(action);
      if (action.type === "ADD_NOTICE") notices.push(action.text);
    }) as Dispatch<TuiAction>,
    setInput: (value) => { input = value; },
    queue,
    getBgManager: () => overrides.foregroundWaiting
      ? ({
          isForegroundWaiting: () => true,
          backgroundForegroundTask: async () => "task-1",
        } as never)
      : undefined,
    abort: () => ({
      abort: (reason?: string) => { aborts.push(String(reason)); },
    }) as AbortController,
    sendNowPendingRef: { current: false },
  };
  void actions;
  return { deps, queue, input: () => input, aborts, notices };
}

describe("sendNowWhileBusy", () => {
  it("ignores the request while idle", () => {
    const h = makeHarness({ busy: false });
    assert.equal(sendNowWhileBusy(h.deps, "hello"), false);
    assert.equal(h.queue.isEmpty, true);
  });

  it("queues the message ahead of the running turn and aborts it", () => {
    const h = makeHarness();
    assert.equal(sendNowWhileBusy(h.deps, "  hello  "), true);
    assert.deepEqual(h.queue.list(), ["hello"]);
    assert.equal(h.input(), "");
    assert.deepEqual(h.aborts, ["send_now"]);
  });

  it("does nothing when there is no text and the queue is empty", () => {
    const h = makeHarness();
    assert.equal(sendNowWhileBusy(h.deps), false);
    assert.deepEqual(h.aborts, []);
  });

  it("appends instead of re-queueing while a handoff is already pending", () => {
    const h = makeHarness();
    h.deps.sendNowPendingRef.current = true;
    assert.equal(sendNowWhileBusy(h.deps, "second"), true);
    assert.deepEqual(h.queue.list(), ["second"]);
    assert.deepEqual(h.aborts, []);
  });

  it("moves a waiting foreground command to the background before aborting", async () => {
    const h = makeHarness({ foregroundWaiting: true });
    assert.equal(sendNowWhileBusy(h.deps, "hello"), true);
    assert.equal(h.deps.sendNowPendingRef.current, true);
    assert.deepEqual(h.aborts, [], "the abort waits for the handoff");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(h.aborts, ["send_now"]);
    assert.equal(h.notices.length, 1);
    assert.equal(h.deps.sendNowPendingRef.current, false);
  });
});
