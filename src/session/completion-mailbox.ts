/**
 * Core-owned delivery of background completion messages.
 *
 * Completion messages are not ordinary user prompts: they are model-visible
 * session events with a stable id, sender, status and trigger policy. The
 * owning session keeps the mailbox, so delivery no longer depends on a
 * particular TUI hook being mounted. Frontends register a sink; the core asks
 * the sink to deliver when a turn is running and falls back to a queued turn
 * when it is not.
 */

export type CompletionStatus = "completed" | "partial" | "failed";

export type CompletionMessage = {
  id: string;
  sender: string;
  status: CompletionStatus;
  payload: string;
  triggerTurn: boolean;
  createdAt: number;
  /**
   * Runs when the message actually reaches the model: a successful inject,
   * a `take()` by the running loop, or an immediate submit by the sink. A
   * sink that only parks the message in a queue must NOT trigger it — the
   * queue's own drain marks delivery when it finally submits.
   */
  onDelivered?: () => unknown;
};

export type CompletionSink = {
  /** True while a model turn can safely receive injected user messages. */
  isRunning(): boolean;
  /** Inject into the current turn. No-op response means it could not deliver. */
  inject(messages: readonly CompletionMessage[]): Promise<boolean> | boolean;
  /** Queue for the next turn when no turn is running or injection failed. */
  queue(messages: readonly CompletionMessage[]): Promise<void> | void;
};

export type EnqueueCompletion = {
  id: string;
  sender: string;
  status: CompletionStatus;
  payload: string;
  triggerTurn?: boolean;
  onDelivered?: () => unknown;
};

/** Format a completion as an untrusted, model-visible message. */
export function renderCompletionMessage(message: CompletionMessage): string {
  const status = message.status === "failed" ? "failed" : message.status;
  return [
    "<system-reminder>",
    `Background completion from ${message.sender} (${message.id}): ${status}.`,
    message.triggerTurn
      ? "Review this result and continue the current task if relevant."
      : "Keep this result available to the owner session.",
    "</system-reminder>",
    message.payload,
  ].join("\n");
}

export class CompletionMailbox {
  private readonly pending = new Map<string, CompletionMessage>();
  /** Ids currently being handed to a sink; a concurrent drain must skip them. */
  private readonly inFlight = new Set<string>();
  private readonly sinks = new Map<string, CompletionSink>();
  private readonly listeners = new Set<() => void>();

  /** Subscribe to pending changes; frontends use this to start idle turns. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  /** Register the frontend sink for one owning session. */
  register(sessionId: string, sink: CompletionSink): () => void {
    this.sinks.set(sessionId, sink);
    void this.drain(sessionId);
    return () => {
      if (this.sinks.get(sessionId) === sink) this.sinks.delete(sessionId);
    };
  }

  /** Enqueue one completion for its owning session. Duplicate ids are ignored. */
  enqueue(sessionId: string, input: EnqueueCompletion): boolean {
    if (this.pending.has(input.id)) return false;
    this.pending.set(input.id, {
      id: input.id,
      sender: input.sender,
      status: input.status,
      payload: input.payload,
      triggerTurn: input.triggerTurn ?? true,
      createdAt: Date.now(),
      onDelivered: input.onDelivered,
    });
    if (this.sinks.has(sessionId)) void this.drain(sessionId);
    this.notify();
    return true;
  }

  /** Pending messages for a session, oldest first. Does not drain. */
  list(sessionId: string): readonly CompletionMessage[] {
    return [...this.pending.values()]
      .filter((message) => this.owns(sessionId, message.id))
      .sort((left, right) => left.createdAt - right.createdAt);
  }

  /** Remove a delivered completion. Returns false when it was already gone. */
  delivered(sessionId: string, id: string): boolean {
    if (!this.owns(sessionId, id)) return false;
    const removed = this.pending.delete(id);
    if (removed) this.notify();
    return removed;
  }

  /** Take all pending messages for a session. Used by the core loop checkpoint. */
  take(sessionId: string): CompletionMessage[] {
    const messages = [...this.list(sessionId)];
    for (const message of messages) this.pending.delete(message.id);
    if (messages.length > 0) this.notify();
    // Taking hands the messages to the running loop, which feeds them to the
    // model at its next checkpoint: that is delivery.
    for (const message of messages) this.markDelivered(message);
    return messages;
  }

  /** Drop all state for a session. Intended for tests and hard session resets. */
  clear(sessionId: string): void {
    for (const id of [...this.pending.keys()]) {
      if (this.owns(sessionId, id)) this.pending.delete(id);
    }
    this.sinks.delete(sessionId);
    this.notify();
  }

  /**
   * Attempt delivery through the registered sink. A message leaves `pending`
   * once the sink accepted it, but `onDelivered` fires only when the message
   * reached the model: after a successful inject, or when the sink itself
   * submits it (a sink that only parks the message marks delivery from its
   * own drain). If the sink throws, the messages stay pending for a retry.
   */
  async drain(sessionId: string): Promise<number> {
    const sink = this.sinks.get(sessionId);
    if (!sink) return 0;
    const messages = this.list(sessionId).filter((message) => !this.inFlight.has(message.id));
    if (messages.length === 0) return 0;

    for (const message of messages) this.inFlight.add(message.id);
    try {
      if (sink.isRunning()) {
        const injected = await sink.inject(messages);
        if (injected) {
          for (const message of messages) this.pending.delete(message.id);
          this.notify();
          for (const message of messages) this.markDelivered(message);
          return messages.length;
        }
      }
      await sink.queue(messages);
      for (const message of messages) this.pending.delete(message.id);
      this.notify();
      return messages.length;
    } finally {
      for (const message of messages) this.inFlight.delete(message.id);
    }
  }

  /** Record delivery for the owner's bookkeeping; never breaks delivery. */
  private markDelivered(message: CompletionMessage): void {
    try {
      void Promise.resolve(message.onDelivered?.()).catch(() => undefined);
    } catch {
      // Bookkeeping failures are the owner's problem, not the mailbox's.
    }
  }

  private owns(sessionId: string, id: string): boolean {
    return id.startsWith(`${sessionId}:`);
  }
}

/** Stable completion id scoped to an owning session and source event. */
export function completionId(sessionId: string, source: string, id: string): string {
  return `${sessionId}:${source}:${id}`;
}

export const completionMailbox = new CompletionMailbox();
