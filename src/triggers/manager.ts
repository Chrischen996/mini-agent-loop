/**
 * `TriggerManager` — owns trigger definitions and the runtime that turns them
 * into `TriggerEvent`s.
 *
 * Boundary rule (deliberate, mirrors `BgTaskManager`): this module never runs
 * a model turn. It emits events; the session layer decides whether a session
 * is free, how to prompt it, and how to deduplicate. That keeps the security
 * surface of "something outside typed a prompt" inside the existing
 * permission/broker path instead of creating a second execution channel.
 */

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { resolveWorkspacePath } from "../workspace.ts";
import { expandAtRefsText } from "../at-refs.ts";
import { parseCron, nextCronFire, type CronSchedule } from "./cron.ts";
import { TriggerStore } from "./store.ts";
import {
  toTriggerSummary,
  type CreateTriggerInput,
  type TriggerDefinition,
  type TriggerEvent,
  type TriggerSummary,
} from "./types.ts";

/** Minimum interval accepted for `interval` triggers (guards against a typo). */
export const MIN_INTERVAL_SECONDS = 5;

/** Longest single timer we will arm; longer waits re-arm on the next tick. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export type TriggerManagerOptions = {
  /** Override the store root (tests use a temp dir). */
  store?: TriggerStore;
};

type ArmedTimer = {
  timer: NodeJS.Timeout;
  cron?: CronSchedule;
};

export class TriggerManager extends EventEmitter {
  readonly store: TriggerStore;
  private readonly definitions = new Map<string, TriggerDefinition>();
  private readonly timers = new Map<string, ArmedTimer>();
  private readonly watchers = new Map<string, FSWatcher>();
  private disposed = false;
  private initialized = false;
  private initialization?: Promise<void>;

  constructor(readonly projectCwd: string, options: TriggerManagerOptions = {}) {
    super();
    this.store = options.store ?? new TriggerStore(projectCwd);
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialization ??= this.initializeOnce();
    try {
      await this.initialization;
      this.initialized = true;
    } catch (error) {
      this.initialization = undefined;
      throw error;
    }
  }

  private async initializeOnce(): Promise<void> {
    await this.store.initialize();
    for (const definition of await this.store.list()) {
      this.definitions.set(definition.id, definition);
      if (definition.enabled) this.arm(definition);
    }
  }

  list(): TriggerSummary[] {
    return [...this.definitions.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(toTriggerSummary);
  }

  get(id: string): TriggerSummary | undefined {
    const definition = this.definitions.get(id);
    return definition ? toTriggerSummary(definition) : undefined;
  }

  /**
   * Webhook token for a trigger, shown exactly once by `trigger_create`.
   *
   * Kept off `TriggerSummary` so every list/status surface stays safe to log;
   * this is the single narrow accessor for the secret.
   */
  webhookToken(id: string): string | undefined {
    return this.definitions.get(id)?.webhookToken;
  }

  async create(input: CreateTriggerInput): Promise<TriggerSummary> {
    await this.initialize();
    const prompt = input.prompt?.trim();
    if (!prompt) throw new Error("prompt is required");
    // Trigger prompts are user-typed and persist until every fire injects
    // them into a model turn, so @file/@folder references expand once, at
    // creation, against the trigger's target workspace.
    const cwd = input.cwd ? await triggerTargetCwd(this.projectCwd, input.cwd) : this.projectCwd;
    const expandedPrompt = await expandAtRefsText(prompt, cwd);
    const id = this.store.newId();
    const now = new Date().toISOString();
    const definition: TriggerDefinition = {
      id,
      kind: input.kind,
      name: input.name?.trim() || defaultName(input),
      prompt: expandedPrompt,
      enabled: true,
      createdAt: now,
      updatedAt: now,
      fireCount: 0,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.ownerSessionId ? { ownerSessionId: input.ownerSessionId } : {}),
    };

    if (input.kind === "cron") {
      const expression = input.cron?.trim();
      if (!expression) throw new Error("cron is required for a cron trigger");
      const schedule = parseCron(expression);
      if (!nextCronFire(schedule, new Date())) {
        throw new Error(`cron never fires: ${expression}`);
      }
      definition.cron = expression;
    } else if (input.kind === "interval") {
      const seconds = Number(input.intervalSeconds);
      if (!Number.isSafeInteger(seconds) || seconds < MIN_INTERVAL_SECONDS) {
        throw new Error(`intervalSeconds must be an integer >= ${MIN_INTERVAL_SECONDS}`);
      }
      definition.intervalSeconds = seconds;
    } else if (input.kind === "file-watch") {
      const resolved = await this.resolveWatchPath(input.watchPath);
      if (!resolved.ok) throw new Error(resolved.error);
      definition.watchPath = resolved.relative;
      definition.recursive = input.recursive ?? resolved.isDirectory;
    } else if (input.kind === "webhook") {
      definition.webhookToken = randomUUID().replace(/-/g, "");
    }

    this.definitions.set(id, definition);
    await this.store.save(definition);
    this.arm(definition);
    this.emit("changed", toTriggerSummary(definition));
    return toTriggerSummary(definition);
  }

  async setEnabled(id: string, enabled: boolean): Promise<TriggerSummary> {
    await this.initialize();
    const definition = this.require(id);
    definition.enabled = enabled;
    definition.updatedAt = new Date().toISOString();
    await this.store.save(definition);
    if (enabled) this.arm(definition);
    else this.disarm(id);
    this.emit("changed", toTriggerSummary(definition));
    return toTriggerSummary(definition);
  }

  async remove(id: string): Promise<boolean> {
    await this.initialize();
    this.disarm(id);
    this.definitions.delete(id);
    const removed = await this.store.remove(id);
    if (removed) this.emit("removed", id);
    return removed;
  }

  /**
   * Fire a webhook trigger. The caller must present the token exactly as
   * issued; a mismatch is an error, never a silent no-op, so a misconfigured
   * integration is visible instead of looking like "nothing happened".
   */
  async fireWebhook(
    id: string,
    token: string,
    payload?: Record<string, unknown>,
  ): Promise<TriggerEvent> {
    await this.initialize();
    const definition = this.require(id);
    if (definition.kind !== "webhook") throw new Error(`Trigger ${id} is not a webhook trigger`);
    if (!definition.webhookToken || definition.webhookToken !== token) {
      throw new Error(`Webhook token rejected for trigger ${id}`);
    }
    if (!definition.enabled) throw new Error(`Trigger ${id} is disabled`);
    return this.fire(definition, payload);
  }

  /** Manual fire, used by the `trigger_run` tool and tests. */
  async fireNow(id: string, payload?: Record<string, unknown>): Promise<TriggerEvent> {
    await this.initialize();
    const definition = this.require(id);
    if (!definition.enabled) throw new Error(`Trigger ${id} is disabled`);
    return this.fire(definition, payload);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const id of [...this.timers.keys()]) this.disarm(id);
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.removeAllListeners();
  }

  private require(id: string): TriggerDefinition {
    const definition = this.definitions.get(id);
    if (!definition) throw new Error(`Trigger not found: ${id}`);
    return definition;
  }

  private disarm(id: string): void {
    const armed = this.timers.get(id);
    if (armed) clearTimeout(armed.timer);
    this.timers.delete(id);
    const watcher = this.watchers.get(id);
    if (watcher) watcher.close();
    this.watchers.delete(id);
  }

  private arm(definition: TriggerDefinition): void {
    if (this.disposed) return;
    this.disarm(definition.id);
    if (definition.kind === "cron" || definition.kind === "interval") {
      this.armTimer(definition);
      return;
    }
    if (definition.kind === "file-watch") {
      void this.armWatcher(definition);
    }
  }

  private armTimer(definition: TriggerDefinition): void {
    const delay = this.nextDelayMs(definition);
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      this.timers.delete(definition.id);
      if (this.disposed || !definition.enabled) return;
      void this.fire(definition).catch((error) => {
        this.emit("error", error instanceof Error ? error : new Error(String(error)));
      }).finally(() => {
        if (!this.disposed && definition.enabled) this.armTimer(definition);
      });
    }, Math.min(delay, MAX_TIMER_MS));
    timer.unref?.();
    this.timers.set(definition.id, {
      timer,
      ...(definition.kind === "cron" && definition.cron
        ? { cron: parseCron(definition.cron) }
        : {}),
    });
  }

  private nextDelayMs(definition: TriggerDefinition): number | undefined {
    if (definition.kind === "interval") {
      return (definition.intervalSeconds ?? MIN_INTERVAL_SECONDS) * 1000;
    }
    if (definition.kind !== "cron" || !definition.cron) return undefined;
    const schedule = parseCron(definition.cron);
    const next = nextCronFire(schedule, new Date());
    if (!next) return undefined;
    return Math.max(1, next.getTime() - Date.now());
  }

  private async armWatcher(definition: TriggerDefinition): Promise<void> {
    if (!definition.watchPath) return;
    const resolved = await this.resolveWatchPath(definition.watchPath);
    if (!resolved.ok) {
      this.emit("error", new Error(`Trigger ${definition.id}: ${resolved.error}`));
      return;
    }
    try {
      const watcher = watch(resolved.absolute, { recursive: definition.recursive ?? false }, (_event, filename) => {
        if (this.disposed || !definition.enabled) return;
        const payload = filename ? { file: String(filename) } : undefined;
        void this.fire(definition, payload).catch((error) => {
          this.emit("error", error instanceof Error ? error : new Error(String(error)));
        });
      });
      watcher.on("error", (error) => {
        watcher.close();
        this.watchers.delete(definition.id);
        this.emit("error", error instanceof Error ? error : new Error(String(error)));
      });
      this.watchers.set(definition.id, watcher);
    } catch (error) {
      this.emit("error", error instanceof Error ? error : new Error(String(error)));
    }
  }

  private async fire(
    definition: TriggerDefinition,
    payload?: Record<string, unknown>,
  ): Promise<TriggerEvent> {
    const firedAt = new Date().toISOString();
    definition.lastFiredAt = firedAt;
    definition.fireCount += 1;
    definition.updatedAt = firedAt;
    // Persist best-effort: a failing write must not swallow the event.
    await this.store.save(definition).catch(() => undefined);
    const event: TriggerEvent = {
      triggerId: definition.id,
      kind: definition.kind,
      name: definition.name,
      prompt: definition.prompt,
      firedAt,
      ...(definition.cwd ? { cwd: definition.cwd } : {}),
      ...(definition.ownerSessionId ? { ownerSessionId: definition.ownerSessionId } : {}),
      ...(payload ? { payload } : {}),
    };
    this.emit("trigger", event);
    return event;
  }

  private async resolveWatchPath(
    raw: string | undefined,
  ): Promise<
    | { ok: true; absolute: string; relative: string; isDirectory: boolean }
    | { ok: false; error: string }
  > {
    if (!raw?.trim()) return { ok: false, error: "watchPath is required for a file-watch trigger" };
    // Reuse the workspace resolver: a trigger must never watch a path that the
    // tool layer would refuse to read, or the sandbox boundary leaks.
    const resolved = await resolveWorkspacePath(this.projectCwd, raw);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    let isDirectory = false;
    try {
      isDirectory = (await stat(resolved.realTarget)).isDirectory();
    } catch {
      return { ok: false, error: `watchPath does not exist: ${raw}` };
    }
    return { ok: true, absolute: resolved.realTarget, relative: resolved.relative, isDirectory };
  }
}

function defaultName(input: CreateTriggerInput): string {
  if (input.kind === "cron" && input.cron) return `cron ${input.cron}`;
  if (input.kind === "interval") return `every ${input.intervalSeconds}s`;
  if (input.kind === "file-watch") return `watch ${input.watchPath ?? "?"}`;
  return "webhook trigger";
}

/** Resolve a trigger's `cwd` against the project root; fall back on failure. */
async function triggerTargetCwd(projectCwd: string, raw: string): Promise<string> {
  const resolved = await resolveWorkspacePath(projectCwd, raw);
  return resolved.ok ? resolved.realTarget : projectCwd;
}

/** Data-root helper so every entry point resolves the same directory. */
export function triggerStoreRoot(projectCwd: string): string {
  return join(projectCwd, ".triggers");
}
