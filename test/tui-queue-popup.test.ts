/// <reference types="../ink-testing-library.d.ts" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { PromptQueue } from "../src/tui/prompt-queue.ts";
import { SteeringQueue } from "../src/tui/steering-queue.ts";
import { QueuePopup } from "../src/tui/components/QueuePopup.tsx";

let render: typeof import("ink-testing-library").render | undefined;
try {
  ({ render } = await import("ink-testing-library"));
} catch (error: unknown) {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "MODULE_NOT_FOUND") throw error;
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 60));
const plain = (text: string | undefined): string => (text ?? "").replace(/\x1b\[[0-9;:]*m/g, "");

describe("PromptQueue snapshot and removal", () => {
  it("keeps the list reference stable until the next mutation", () => {
    const queue = new PromptQueue();
    queue.push("a", "b");
    const first = queue.list();
    assert.equal(queue.list(), first);
    queue.push("c");
    assert.notEqual(queue.list(), first);
    assert.deepEqual(first, ["a", "b"]);
    assert.deepEqual(queue.list(), ["a", "b", "c"]);
  });

  it("removes by index, keeps order and notifies once", () => {
    const queue = new PromptQueue();
    queue.push("a", "b", "c");
    let notified = 0;
    queue.subscribe(() => { notified += 1; });
    assert.equal(queue.remove(1), "b");
    assert.deepEqual(queue.list(), ["a", "c"]);
    assert.equal(notified, 1);
  });

  it("ignores out-of-range removal without notifying", () => {
    const queue = new PromptQueue();
    queue.push("a");
    let notified = 0;
    queue.subscribe(() => { notified += 1; });
    assert.equal(queue.remove(5), undefined);
    assert.equal(queue.remove(-1), undefined);
    assert.equal(notified, 0);
    assert.deepEqual(queue.list(), ["a"]);
  });

  it("SteeringQueue.peek does not drain", () => {
    const steering = new SteeringQueue();
    steering.push("x");
    assert.deepEqual(steering.peek(), ["x"]);
    assert.equal(steering.size, 1);
  });
});

describe("QueuePopup", { skip: !render }, () => {
  const mount = (queue: PromptQueue, steer: string[] = [], wake: string[] = []) =>
    render!(React.createElement(QueuePopup, { queue, steering: () => steer, wakeups: () => wake }));

  it("shows an explicit empty state", async () => {
    const app = mount(new PromptQueue());
    await tick();
    assert.match(plain(app.lastFrame()), /Queue is empty/);
    app.unmount();
  });

  it("renders all three sections and collapses long messages to one line", async () => {
    const queue = new PromptQueue();
    queue.push("first\nsecond line", "x".repeat(500));
    const app = mount(queue, ["steer me"], ["research done"]);
    await tick();
    const frame = plain(app.lastFrame());
    assert.match(frame, /2 waiting · 1 steering · 1 wakeups/);
    assert.match(frame, /Queued/);
    assert.match(frame, /first second line/);
    assert.match(frame, /Steering/);
    assert.match(frame, /Subagent wakeups/);
    assert.doesNotMatch(frame, /Queue is empty/);
    app.unmount();
  });

  it("moves the selection with arrows and removes it with d", async () => {
    const queue = new PromptQueue();
    queue.push("a", "b", "c");
    const app = mount(queue);
    await tick();
    app.stdin.write("\u001b[B");
    await tick();
    app.stdin.write("d");
    await tick();
    assert.deepEqual(queue.list(), ["a", "c"]);
    assert.match(plain(app.lastFrame()), /2 waiting/);
    app.unmount();
  });

  it("stays in range when the last item is removed", async () => {
    const queue = new PromptQueue();
    queue.push("a", "b");
    const app = mount(queue);
    await tick();
    app.stdin.write("\u001b[B");
    await tick();
    app.stdin.write("d");
    await tick();
    app.stdin.write("d");
    await tick();
    assert.deepEqual(queue.list(), []);
    assert.match(plain(app.lastFrame()), /Queue is empty/);
    app.unmount();
  });

  it("clips a long queue to a bounded window instead of pushing the prompt off screen", async () => {
    const queue = new PromptQueue();
    for (let i = 0; i < 20; i += 1) queue.push(`message-${i}`);
    const app = mount(queue);
    await tick();
    const frame = plain(app.lastFrame());
    assert.match(frame, /20 waiting/);
    // Only the first page is rendered, and the range row announces the rest.
    assert.match(frame, /message-0/);
    assert.match(frame, /Showing 1-8 \/ 20/);
    assert.doesNotMatch(frame, /message-9/);
    app.unmount();
  });

  it("scrolls the queued window so the selection stays visible", async () => {
    const queue = new PromptQueue();
    for (let i = 0; i < 12; i += 1) queue.push(`message-${i}`);
    const app = mount(queue);
    await tick();
    for (let i = 0; i < 9; i += 1) {
      app.stdin.write("\u001b[B");
      await tick();
    }
    const frame = plain(app.lastFrame());
    assert.match(frame, /message-9/);
    assert.match(frame, /Showing 3-10 \/ 12/);
    // The first row has scrolled out of the window.
    assert.doesNotMatch(frame, /message-0 /);
    app.unmount();
  });

  it("caps the read-only sections and reports how many are hidden", async () => {
    const steer = Array.from({ length: 7 }, (_, i) => `steer-${i}`);
    const wake = Array.from({ length: 5 }, (_, i) => `wake-${i}`);
    const app = mount(new PromptQueue(), steer, wake);
    await tick();
    const frame = plain(app.lastFrame());
    assert.match(frame, /steer-0/);
    assert.match(frame, /steer-2/);
    assert.doesNotMatch(frame, /steer-3/);
    assert.match(frame, /Showing 1-3 \/ 7/);
    assert.match(frame, /Showing 1-3 \/ 5/);
    app.unmount();
  });
});
