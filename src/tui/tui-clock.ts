// One wall clock for every animated TUI surface.
//
// Each component used to own a `setInterval` (240ms spinner, 1s goal), so a
// long-running session woke the event loop several times per frame and every
// wake could reconcile a different subtree. This store keeps one deadline
// timer: each cadence bucket has its own next-due timestamp, and the single
// timer sleeps until the earliest one. A slow 1s bucket therefore still fires
// at ~1s when a 240ms bucket is also active instead of snapping to the next
// 240ms boundary (1.2s), and a stalled event loop drops missed frames instead
// of firing a catch-up burst.

type ClockListener = () => void;
type TimerHandle = ReturnType<typeof setTimeout>;

type ClockBucket = {
  readonly intervalMs: number;
  now: number;
  /** Monotonic deadline for the next notification. */
  nextDueAt: number;
  readonly listeners: Set<ClockListener>;
};

export type TuiClockOptions = {
  monotonicNow?: () => number;
  wallNow?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
};

export type TuiClock = {
  peek(intervalMs: number): number;
  subscribe(intervalMs: number, listener: ClockListener): () => void;
  reset(): void;
};

export function createTuiClock(options: TuiClockOptions = {}): TuiClock {
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const wallNow = options.wallNow ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
  const buckets = new Map<number, ClockBucket>();
  let timer: TimerHandle | null = null;

  const ensureBucket = (intervalMs: number): ClockBucket => {
    const interval = Math.max(1, intervalMs);
    const existing = buckets.get(interval);
    if (existing) return existing;
    const bucket: ClockBucket = {
      intervalMs: interval,
      now: wallNow(),
      nextDueAt: monotonicNow() + interval,
      listeners: new Set(),
    };
    buckets.set(interval, bucket);
    return bucket;
  };

  const scheduleNext = (): void => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    let dueAt = Number.POSITIVE_INFINITY;
    for (const bucket of buckets.values()) {
      if (bucket.nextDueAt < dueAt) dueAt = bucket.nextDueAt;
    }
    if (!Number.isFinite(dueAt)) return;
    timer = setTimer(tick, Math.max(0, dueAt - monotonicNow()));
    // A UI clock must never keep a finished process alive.
    timer.unref?.();
  };

  const tick = (): void => {
    timer = null;
    const wall = wallNow();
    const monotonic = monotonicNow();
    for (const bucket of buckets.values()) {
      // Half a millisecond of tolerance covers timer rounding without letting
      // a tick arrive a whole frame early.
      if (monotonic + 0.5 < bucket.nextDueAt) continue;
      bucket.now = wall;
      // Advance past every missed deadline in one step: a long event-loop
      // stall must not replay all the frames it skipped.
      while (bucket.nextDueAt <= monotonic + 0.5) bucket.nextDueAt += bucket.intervalMs;
      // Copy first: a listener may unsubscribe while we are notifying.
      for (const listener of [...bucket.listeners]) listener();
    }
    scheduleNext();
  };

  return {
    peek(intervalMs) {
      return buckets.get(Math.max(1, intervalMs))?.now ?? wallNow();
    },
    subscribe(intervalMs, listener) {
      const bucket = ensureBucket(intervalMs);
      bucket.listeners.add(listener);
      scheduleNext();
      return () => {
        bucket.listeners.delete(listener);
        if (bucket.listeners.size === 0) buckets.delete(bucket.intervalMs);
        scheduleNext();
      };
    },
    reset() {
      if (timer !== null) clearTimer(timer);
      timer = null;
      buckets.clear();
    },
  };
}

const defaultClock = createTuiClock();

/** Current cached time for a cadence bucket, without creating one. */
export function peekTuiClock(intervalMs: number): number {
  return defaultClock.peek(intervalMs);
}

/**
 * Subscribe to a cadence bucket. Returns an unsubscribe function.
 * Multiple subscribers at the same cadence share one timer and one tick.
 */
export function subscribeTuiClock(intervalMs: number, listener: ClockListener): () => void {
  return defaultClock.subscribe(intervalMs, listener);
}

/** Test hook: drop every bucket and timer so cases cannot leak into each other. */
export function resetTuiClockForTests(): void {
  defaultClock.reset();
}
