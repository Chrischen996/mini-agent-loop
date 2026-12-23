import assert from "node:assert/strict";
import { test } from "node:test";
import { createTuiClock, type TuiClock } from "../src/tui/tui-clock.ts";

type PendingTimer = {
  id: number;
  at: number;
  callback: () => void;
};

function fakeClock(): {
  clock: TuiClock;
  advance(ms: number): void;
  stall(ms: number): void;
  pending(): PendingTimer | null;
} {
  let monotonic = 1_000;
  let nextId = 0;
  let pending: PendingTimer | null = null;
  const clock = createTuiClock({
    monotonicNow: () => monotonic,
    wallNow: () => monotonic + 100_000,
    setTimer: (callback, delayMs) => {
      pending = { id: ++nextId, at: monotonic + delayMs, callback };
      return pending as never;
    },
    clearTimer: (handle) => {
      if (pending && (handle as unknown as PendingTimer).id === pending.id) pending = null;
    },
  });
  return {
    clock,
    pending: () => pending,
    advance(ms) {
      const target = monotonic + ms;
      while (pending && pending.at <= target) {
        const due = pending;
        pending = null;
        monotonic = due.at;
        due.callback();
      }
      monotonic = target;
    },
    stall(ms) {
      // A blocked event loop does not run timers while time passes; when it
      // finally wakes, the already-expired timer fires exactly once.
      monotonic += ms;
      const due = pending;
      pending = null;
      due?.callback();
    },
  };
}

test("same-cadence subscribers share one tick", () => {
  const { clock, advance } = fakeClock();
  let first = 0;
  let second = 0;
  const stopFirst = clock.subscribe(240, () => { first += 1; });
  const stopSecond = clock.subscribe(240, () => { second += 1; });

  advance(240);
  assert.equal(first, 1);
  assert.equal(second, 1);
  stopFirst();
  stopSecond();
});

test("a 1s bucket fires at ~1s even when a 240ms bucket is active", () => {
  const { clock, advance } = fakeClock();
  let fast = 0;
  let slow = 0;
  const stopFast = clock.subscribe(240, () => { fast += 1; });
  const stopSlow = clock.subscribe(1_000, () => { slow += 1; });

  advance(1_000);
  assert.equal(fast, 4, "the 240ms bucket ticks four times in one second");
  assert.equal(slow, 1, "the 1s bucket fires on its own deadline, not at 1.2s");
  stopFast();
  stopSlow();
});

test("a long stall drops missed frames instead of replaying them", () => {
  const { clock, advance, stall } = fakeClock();
  let ticks = 0;
  const stop = clock.subscribe(240, () => { ticks += 1; });

  stall(5_000);
  assert.equal(ticks, 1, "one wake-up after a 5s stall, not a catch-up burst");
  advance(240);
  assert.equal(ticks, 2, "normal cadence resumes after the stall");
  stop();
});

test("unsubscribing the last listener stops the shared timer", () => {
  const { clock, advance, pending } = fakeClock();
  let ticks = 0;
  const stop = clock.subscribe(10, () => { ticks += 1; });
  advance(20);
  const settled = ticks;
  stop();

  assert.equal(pending(), null, "no timer remains after the last unsubscribe");
  advance(100);
  assert.equal(ticks, settled);
});

test("peeking an unused cadence does not create a timer", () => {
  const { clock, pending } = fakeClock();
  const peeked = clock.peek(240);
  assert.ok(Number.isFinite(peeked));
  assert.equal(pending(), null);
});
