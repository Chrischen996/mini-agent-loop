import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runExitCleanup, type ExitCleanupOptions } from "../src/tui/exit-cleanup.ts";

/** A timer harness so timeout paths settle without real time passing. */
function fakeTimers(): Pick<ExitCleanupOptions, "setTimer" | "clearTimer"> & {
  fire(): void;
  cleared(): boolean;
} {
  let callback: (() => void) | undefined;
  let cleared = false;
  return {
    setTimer: (next) => { callback = next; return 1; },
    clearTimer: () => { cleared = true; },
    fire: () => callback?.(),
    cleared: () => cleared,
  };
}

const never = (): Promise<never> => new Promise(() => undefined);

describe("runExitCleanup", () => {
  it("resolves without forcing exit when every step settles", async () => {
    const timers = fakeTimers();
    const order: string[] = [];
    const outcome = await runExitCleanup(
      [
        { name: "first", run: () => { order.push("first"); } },
        { name: "second", run: async () => { order.push("second"); } },
      ],
      {
        timeoutMs: 3_000,
        exit: () => { throw new Error("must not force exit"); },
        ...timers,
      },
    );
    assert.equal(outcome, "completed");
    assert.deepEqual(order.sort(), ["first", "second"]);
    assert.equal(timers.cleared(), true);
  });

  it("treats a rejected step as finished", async () => {
    const outcome = await runExitCleanup(
      [
        { name: "broken", run: async () => { throw new Error("boom"); } },
        { name: "fine", run: () => undefined },
      ],
      { timeoutMs: 3_000, exit: () => { throw new Error("must not force exit"); }, ...fakeTimers() },
    );
    assert.equal(outcome, "completed");
  });

  it("restores the terminal and forces exit when the deadline expires", async () => {
    const timers = fakeTimers();
    const events: string[] = [];
    const pending = runExitCleanup(
      [
        { name: "mcp", run: never },
        { name: "sandbox", run: () => undefined },
      ],
      {
        timeoutMs: 2_500,
        exit: (code) => { events.push(`exit:${code}`); },
        beforeForceExit: () => { events.push("restore"); },
        onTimeout: (names, timeoutMs) => { events.push(`timeout:${names.join(",")}:${timeoutMs}`); },
        ...timers,
      },
    );
    // Let the settled step drain before the deadline fires.
    await Promise.resolve();
    timers.fire();
    assert.equal(await pending, "timed-out");
    assert.deepEqual(events, ["timeout:mcp:2500", "restore", "exit:1"]);
  });

  it("waits without a cap when the timeout is non-positive", async () => {
    const timers = fakeTimers();
    let finished = false;
    const cleanup = runExitCleanup(
      [{ name: "mcp", run: async () => { finished = true; } }],
      { timeoutMs: 0, exit: () => { throw new Error("must not force exit"); }, ...timers },
    );
    assert.equal(await cleanup, "completed");
    assert.equal(finished, true);
  });

  it("is a no-op for an empty step list", async () => {
    const outcome = await runExitCleanup([], {
      timeoutMs: 1_000,
      exit: () => { throw new Error("must not force exit"); },
    });
    assert.equal(outcome, "completed");
  });
});
