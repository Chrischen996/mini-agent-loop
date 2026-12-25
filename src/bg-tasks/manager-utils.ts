import type { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { TaskPaths } from "./store.js";
import type { BgTaskSummary, SendTaskInput } from "./types.js";

export type CompletionSubscription = {
  listener: (task: BgTaskSummary) => void;
  sessionId?: string;
  isActive: () => boolean;
};

/**
 * Settled tasks older than this retention window are removed by the health
 * check sweep, so `reconcile()`/`checkTaskHealth()` keep scanning only recent
 * directories instead of every task this instance ever ran. Generous by
 * design: `bg_status`/`bg_logs`/`bg_wait` must still work long after a task
 * finishes. Override with MINI_AGENT_BG_RETENTION_MS (tests use small values).
 */
const DEFAULT_TASK_RETENTION_MS = 60 * 60 * 1000;

/**
 * How long the in-memory task-id cache is trusted before the next readdir.
 * Tasks are created and pruned only through this manager (or a sibling
 * session sharing the instance store), so a short TTL catches cross-session
 * activity without paying a directory scan on every 5s health check.
 * Override with MINI_AGENT_BG_LIST_CACHE_MS (tests use small values).
 */
const DEFAULT_TASK_LIST_CACHE_MS = 60_000;

export function taskRetentionMs(): number {
  const raw = Number(process.env.MINI_AGENT_BG_RETENTION_MS);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_TASK_RETENTION_MS;
}

export function taskListCacheMs(): number {
  const raw = Number(process.env.MINI_AGENT_BG_LIST_CACHE_MS);
  return Number.isSafeInteger(raw) && raw >= 0 ? raw : DEFAULT_TASK_LIST_CACHE_MS;
}

export function isTerminalStatus(status: string): boolean {
  return !["starting", "running", "unknown"].includes(status);
}

export function keyToTmuxKey(key: SendTaskInput["key"]): string {
  switch (key) {
    case "ctrl_c": return "C-c";
    case "ctrl_d": return "C-d";
    case "ctrl_z": return "C-z";
    case "up": return "Up";
    case "down": return "Down";
    case "left": return "Left";
    case "right": return "Right";
    default: throw new Error(`Unsupported send key: ${String(key)}`);
  }
}

export function defaultRunnerPath(): string {
  const javascriptRunner = fileURLToPath(new URL("./runner.js", import.meta.url));
  if (existsSync(javascriptRunner)) return javascriptRunner;
  const typescriptRunner = fileURLToPath(new URL("./runner.ts", import.meta.url));
  return existsSync(typescriptRunner) ? typescriptRunner : javascriptRunner;
}

export function isProcessAlive(pid?: number): Promise<boolean> {
  if (!pid) return Promise.resolve(false);
  try {
    process.kill(pid, 0);
    return Promise.resolve(true);
  } catch {
    return Promise.resolve(false);
  }
}

export function matchesCompletionSubscription(task: BgTaskSummary, subscription: CompletionSubscription): boolean {
  if (subscription.sessionId === undefined) return true;
  if (task.ownerSessionId !== undefined) return task.ownerSessionId === subscription.sessionId;
  return subscription.isActive();
}

export function waitForCompletionEvent(emitter: EventEmitter, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const done = () => {
      cleanup();
      resolvePromise();
    };
    const aborted = () => {
      cleanup();
      reject(Object.assign(new Error("Operation aborted"), { name: "AbortError" }));
    };
    const cleanup = () => {
      clearTimeout(timer);
      emitter.off("settled", done);
      signal?.removeEventListener("abort", aborted);
    };
    const timer = setTimeout(done, timeoutMs);
    emitter.once("settled", done);
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

export async function waitForTaskResult(paths: TaskPaths, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(paths.result)) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return existsSync(paths.result);
}
