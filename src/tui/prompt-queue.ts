// Typed prompt queue for the Ink session view.
//
// Before this module the queue was a raw `string[]` held in a `useRef`, and
// every mutation site had to remember to call `setQueuedCount(queue.length)`
// to keep the status-bar "Queue n" badge in sync. That coupling was the whole
// class of bug: a push that forgot the follow-up setter silently desynced the
// badge, and the ordering rules (what lands at the front vs. the back) lived
// in eight scattered call sites with no single owner.
//
// `PromptQueue` owns both the items and the count. Mutations notify a set of
// subscribers synchron; the React side binds them with `useSyncExternalStore`,
// so the badge tracks the queue with zero per-call bookkeeping. Nothing here
// imports React, which keeps the ordering rules unit-testable in isolation.

export class PromptQueue {
  private readonly items: string[] = [];
  private readonly listeners = new Set<() => void>();

  /** Enqueue messages at the tail, in the order given. */
  push(...texts: string[]): void {
    if (texts.length === 0) return;
    this.items.push(...texts);
    this.emit();
  }

  /** Place messages at the head, preserving their relative order. */
  unshift(...texts: string[]): void {
    if (texts.length === 0) return;
    this.items.unshift(...texts);
    this.emit();
  }

  /**
   * Remove and return the head message, or `undefined` when empty.
   *
   * Notifying only on a successful shift keeps the drain loop quiet while it
   * runs out of work, so an idle session never re-subscribes a no-op render.
   */
  shift(): string | undefined {
    const next = this.items.shift();
    if (next !== undefined) this.emit();
    return next;
  }

  /** The message that would be shifted next, without removing it. */
  peek(): string | undefined {
    return this.items[0];
  }

  /** Number of messages waiting; the value the "Queue n" badge shows. */
  get size(): number {
    return this.items.length;
  }

  get isEmpty(): boolean {
    return this.items.length === 0;
  }

  /**
   * Subscribe to count changes. The listener fires synchronously after every
   * successful mutation and returns an unsubscribe. `useSyncExternalStore`
   * passes its own `getSnapshot` for the initial and server reads, so the
   * count is stable (a plain number) between notifications.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** `useSyncExternalStore` snapshot: the current wait count. */
  getSnapshot(): number {
    return this.items.length;
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}
