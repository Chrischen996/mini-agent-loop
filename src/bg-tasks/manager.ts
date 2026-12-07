import { EventEmitter } from "node:events";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { BgTaskStore, type TaskMeta, type TaskPaths, type TaskResult } from "./store.js";
import { BgTmuxBackend } from "./tmux.js";
import { BgProcessBackend } from "./process.js";
import type { BgBackendKind, BgTaskBackend } from "./backend.js";
import { resolveWorkspacePath } from "../workspace.ts";

export type BgBackendMode = "auto" | BgBackendKind;

export function stableBgTaskInstanceId(projectCwd: string): string {
  return `project_${createHash("sha256").update(projectCwd).digest("hex").slice(0, 20)}`;
}

export interface BgTaskSummary {
  taskId: string;
  name: string;
  command: string;
  cwd: string;
  status: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  signal?: string | null;
  ownedByCurrentInstance: boolean;
  sessionName: string;
  socketName: string;
  logPath: string;
  backend: BgBackendKind;
  pid?: number;
  attachCommand?: string;
  reason?: string;
  tags?: string[];
  ownerSessionId?: string;
}

export interface LogChunk {
  taskId: string;
  text: string;
  offset: number;
  nextOffset: number;
  endOfLog: boolean;
}

export interface LogSearchOptions {
  search?: string;
  context?: number;
  level?: "debug" | "info" | "warn" | "error";
  reverse?: boolean;
  /** Maximum number of matches returned before `truncated` becomes true. */
  maxMatches?: number;
}

export interface LogSearchResult {
  taskId: string;
  matches: string[];
  matchCount: number;
  truncated: boolean;
}

const MAX_SEARCH_MATCHES = 200;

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

function taskRetentionMs(): number {
  const raw = Number(process.env.MINI_AGENT_BG_RETENTION_MS);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_TASK_RETENTION_MS;
}

function taskListCacheMs(): number {
  const raw = Number(process.env.MINI_AGENT_BG_LIST_CACHE_MS);
  return Number.isSafeInteger(raw) && raw >= 0 ? raw : DEFAULT_TASK_LIST_CACHE_MS;
}

export interface StartTaskInput {
  command?: string;
  template?: string;
  cwd?: string;
  name?: string;
  timeoutSeconds?: number;
  depends_on?: string[];
  strategy?: "all" | "any";
  tags?: string[];
  priority?: "high" | "normal" | "low";
  maxConcurrent?: number;
  cpuLimit?: number;
  memoryLimit?: string;
  notifyOnCompletion?: boolean;
  ownerSessionId?: string;
}

export interface SnapshotInput {
  taskId: string;
  include?: string[];
}

export interface ReplayInput {
  snapshot: string;
}

export interface SendTaskInput {
  text?: string;
  enter?: boolean;
  key?: "ctrl_c" | "ctrl_d" | "ctrl_z" | "up" | "down" | "left" | "right";
}

export interface WaitResult {
  mode: "any" | "all";
  completed: BgTaskSummary[];
  pending: string[];
  timedOut: boolean;
}

type CompletionSubscription = {
  listener: (task: BgTaskSummary) => void;
  sessionId?: string;
  isActive: () => boolean;
};

function isTerminalStatus(status: string): boolean {
  return !["starting", "running", "unknown"].includes(status);
}

function completeUtf8PrefixLength(buffer: Buffer): number {
  if (buffer.length === 0) return 0;
  let lead = buffer.length - 1;
  while (lead >= 0 && (buffer[lead]! & 0xc0) === 0x80) lead -= 1;
  if (lead < 0) return 0;
  const byte = buffer[lead]!;
  const expected = byte < 0x80 ? 1 : byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
  return buffer.length - lead < expected ? lead : buffer.length;
}

function keyToTmuxKey(key: SendTaskInput["key"]): string {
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

function defaultRunnerPath(): string {
  const javascriptRunner = fileURLToPath(new URL("./runner.js", import.meta.url));
  if (existsSync(javascriptRunner)) return javascriptRunner;
  const typescriptRunner = fileURLToPath(new URL("./runner.ts", import.meta.url));
  return existsSync(typescriptRunner) ? typescriptRunner : javascriptRunner;
}

export class BgTaskManager extends EventEmitter {
  readonly store: BgTaskStore;
  backend: BgTaskBackend;
  private readonly tmuxBackend: BgTmuxBackend;
  private readonly processBackend: BgProcessBackend;
  private readonly runnerPath: string;
  private readonly backendMode: BgBackendMode;
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly timeoutTimers = new Map<string, NodeJS.Timeout>();
  private readonly seenCompletions = new Set<string>();
  private readonly activeWaiters = new Map<string, Map<string, number>>();
  private readonly foregroundWaiters = new Map<string, () => Promise<boolean>>();
  private readonly pendingCompletionNotifications = new Map<string, BgTaskSummary>();
  private readonly completionSubscriptions = new Set<CompletionSubscription>();
  private readonly crashingTasks = new Set<string>();
  private readonly waitedCompletions = new Map<string, Set<string>>();
  private readonly backgroundedForegroundTasks = new Set<string>();
  private reconciliationTimer?: NodeJS.Timeout;
  private cleanupHandler?: () => void;
  private healthCheckTimer?: NodeJS.Timeout;
  private disposed = false;
  private initialized = false;
  private initialization?: Promise<void>;
  /** Cached `listOwnTaskIds()` result, valid until the TTL below expires. */
  private taskIdsCache?: { ids: string[]; expiresAt: number };

  constructor(
    readonly projectCwd: string,
    readonly instanceId: string,
    runnerPath?: string,
    options: { backend?: BgBackendMode } = {},
  ) {
    super();
    this.store = new BgTaskStore(projectCwd, instanceId);
    this.runnerPath = runnerPath ?? defaultRunnerPath();
    this.tmuxBackend = new BgTmuxBackend(
      `pi-bg-${instanceId.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 56)}`,
      this.runnerPath,
    );
    this.processBackend = new BgProcessBackend(this.runnerPath);
    const configuredBackend = options.backend ?? process.env.MINI_AGENT_BG_BACKEND;
    this.backendMode = configuredBackend === "tmux" || configuredBackend === "process" ? configuredBackend : "auto";
    this.backend = this.tmuxBackend;

    this.cleanupHandler = () => {
      this.dispose();
    };
    // Only `exit` is safe to observe for a long time. A persistent SIGINT /
    // SIGTERM listener makes libraries that install a signal-exit fallback
    // (Ink, via `signal-exit`) believe another handler owns the signal, so
    // they stop restoring terminal state and the process can survive a
    // SIGTERM. The TUI owns the signal path and calls `dispose()` explicitly.
    process.once("exit", this.cleanupHandler);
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
    if (this.backendMode === "process") {
      this.backend = this.processBackend;
    } else {
      try {
        await this.tmuxBackend.assertAvailable();
        this.backend = this.tmuxBackend;
      } catch (error) {
        if (this.backendMode === "tmux") throw error;
        this.backend = this.processBackend;
      }
    }
    await this.backend.assertAvailable();
    await this.store.initialize();
    await this.recoverOrphanedTasks();
    for (const taskId of await this.listTaskIds()) {
      // Per-task isolation: one unreadable task directory must not abort
      // startup and disable background tasks for the whole session. A task
      // that cannot be restored is skipped (its watcher is still attached, so
      // a later write can still settle it).
      this.watchTask(taskId);
      await this.restoreTimeout(taskId).catch((error) => {
        console.error(
          `[bg-tasks] skipped restoring ${taskId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
    await this.reconcile();
    await this.pruneExpiredTasks().catch((error) => {
      console.error(`[bg-tasks] startup prune failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.reconciliationTimer = setInterval(() => {
      void this.reconcile().catch((error) => {
        console.error(`[bg-tasks] reconciliation failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, 15_000);
    // watcher is the primary completion signal (watchTask); this timer only
    // reconciles tasks whose FSWatcher failed to attach, so 1s polling is
    // unnecessary churn and 15s keeps it a genuine fallback.
    this.reconciliationTimer.unref();
    this.healthCheckTimer = setInterval(() => {
      void this.checkTaskHealth().catch((error) => {
        console.error(`[bg-tasks] health check failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, 5000);
    this.healthCheckTimer.unref();
  }

  private async checkTaskHealth(): Promise<void> {
    if (this.disposed) return;
    for (const taskId of await this.listTaskIds()) {
      const paths = await this.store.findTask(taskId);
      if (!paths) continue;
      // A terminal result is authoritative: the task is settled, so a dead
      // pid must not be misread as a crash.
      if (await this.store.readResult(paths)) continue;
      const meta = await this.store.readMeta(paths);
      if (meta?.status === "running" && meta.pid) {
        const alive = await this.isProcessAlive(meta.pid);
        if (!alive) await this.handleCrash(taskId);
      }
    }
    await this.pruneExpiredTasks();
  }

  /**
   * Remove settled task directories past the retention window so the periodic
   * sweeps (`reconcile`, `checkTaskHealth`) never grow linearly with the
   * number of tasks this instance has run over a long-lived session. Runs
   * after each health check; failures are logged, never thrown — cleanup is
   * opportunistic and must not destabilize the sweep it piggybacks on.
   */
  private async pruneExpiredTasks(): Promise<void> {
    if (this.disposed) return;
    const retentionMs = taskRetentionMs();
    const now = Date.now();
    for (const taskId of await this.listTaskIds()) {
      const paths = await this.store.findTask(taskId);
      if (!paths) continue;
      const result = await this.store.readResult(paths);
      if (!result || !isTerminalStatus(result.status)) continue;
      // A pending notification is the last copy of the result for a session
      // that has not subscribed yet; keep the directory until it is delivered.
      if (this.pendingCompletionNotifications.has(taskId)) continue;
      const endedAt = Date.parse(result.endedAt);
      if (!Number.isFinite(endedAt) || now - endedAt < retentionMs) continue;
      try {
        await this.store.removeTask(taskId);
        this.seenCompletions.delete(taskId);
        this.noteTaskRemoved(taskId);
      } catch (error) {
        console.error(`[bg-tasks] failed to prune ${taskId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async start(input: StartTaskInput): Promise<BgTaskSummary> {
    await this.initialize();
    if (input.depends_on && input.depends_on.length > 0) {
      await this.wait(input.depends_on, input.strategy ?? "all");
    }
    const template = input.template ? await (async () => {
      const templates = await this.readTemplates();
      const t = templates[input.template!];
      if (!t) throw new Error(`Template not found: ${input.template}`);
      return t;
    })() : undefined;
    const command = input.command ?? template?.command ?? "";
    if (!command.trim()) throw new Error("command or template must be provided");
    const resolvedCwd = await resolveWorkspacePath(this.projectCwd, input.cwd ?? "");
    if (!resolvedCwd.ok) throw new Error(resolvedCwd.error);
    const taskId = `bg_${randomUUID().replace(/-/g, "")}`;
    const sessionName = `pi-${taskId}`;
    const meta: TaskMeta = {
      schemaVersion: 1,
      taskId,
      name: input.name?.trim() || template?.name || command.trim().slice(0, 80),
      command,
      cwd: resolvedCwd.realTarget,
      shell: process.env.SHELL || "/bin/sh",
      status: "starting",
      createdAt: new Date().toISOString(),
      notifyOnCompletion: input.notifyOnCompletion ?? true,
      ownerSessionId: input.ownerSessionId,
      backend: this.backend.kind,
      sessionName,
      socketName: this.backend.socketName,
      instanceId: this.instanceId,
      ...(input.timeoutSeconds !== undefined ? { timeoutSeconds: input.timeoutSeconds } : {}),
      tags: Array.isArray(input.tags) ? input.tags : undefined,
    };
    const paths = await this.store.createTask(meta);
    this.noteTaskCreated(taskId);
    let runnerPid: number | undefined;
    try {
      const started = await this.backend.start(sessionName, meta.cwd, paths.dir, paths.log);
      runnerPid = started.pid;
      await this.backend.pipePane(sessionName, paths.log);
      const startedAt = new Date().toISOString();
      await this.store.updateMeta(paths, (current) => ({
        ...current,
        status: "running",
        startedAt,
        ...(runnerPid !== undefined ? { pid: runnerPid } : {}),
      }));
      await this.store.signalStart(paths);
      this.watchTask(taskId);
      this.scheduleTimeout(taskId, startedAt, input.timeoutSeconds);
      const summary = await this.get(taskId);
      if (!summary) throw new Error("Task start returned no summary");
      this.emit("changed", summary);
      return summary;
    } catch (error) {
      await this.backend.kill(sessionName, runnerPid, true, paths.dir).catch(() => undefined);
      await this.store.writeResult(paths, {
        schemaVersion: 1,
        taskId,
        status: "failed",
        exitCode: null,
        signal: null,
        endedAt: new Date().toISOString(),
        reason: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  private async recoverOrphanedTasks() {
    const ids = await this.listTaskIds();
    for (const taskId of ids) {
      const paths = await this.store.findTask(taskId);
      if (!paths) continue;
      const meta = await this.store.readMeta(paths);
      if (meta?.status === "running" && meta.instanceId !== this.instanceId) {
        if (meta.restartable && (meta.currentRetry ?? 0) < (meta.maxRetries ?? 3)) {
          await this.start({ command: meta.command, name: meta.name, cwd: meta.cwd, ownerSessionId: meta.ownerSessionId });
        }
      }
    }
  }

  private async handleCrash(taskId: string) {
    if (this.disposed || this.crashingTasks.has(taskId)) return;
    this.crashingTasks.add(taskId);
    try {
      const paths = await this.store.findTask(taskId);
      if (!paths) return;
      if (await this.store.readResult(paths)) return; // Already settled; do not overwrite state.
      await this.store.updateMeta(paths, (meta) => ({
        ...meta,
        status: "crashed",
        lastCrashReason: `pid ${meta.pid} dead`,
      }));
      const meta = await this.store.readMeta(paths);
      if (meta?.restartable && (meta.currentRetry ?? 0) < (meta.maxRetries ?? 3)) {
        await this.store.updateMeta(paths, (m) => ({ ...m, currentRetry: (m.currentRetry ?? 0) + 1 }));
        await this.start({ command: meta.command, name: meta.name, cwd: meta.cwd, ownerSessionId: meta.ownerSessionId });
      }
    } finally {
      this.crashingTasks.delete(taskId);
    }
  }

  private async isProcessAlive(pid?: number): Promise<boolean> {
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async snapshot(input: SnapshotInput): Promise<{ snapshotPath: string }> {
    const task = await this.get(input.taskId);
    if (!task) throw new Error(`Task not found: ${input.taskId}`);
    const snapshotsDir = this.store.instanceRoot;
    const snapshotPath = `${snapshotsDir}/snapshots/${task.taskId}_${Date.now()}.json`;
    const snapshot = {
      taskId: task.taskId,
      command: task.command,
      cwd: task.cwd,
      exitCode: task.exitCode,
      status: task.status,
      tags: task.tags,
      timestamp: new Date().toISOString(),
    };
    await mkdir(snapshotsDir, { recursive: true });
    await writeFile(snapshotPath, JSON.stringify(snapshot, null, 2));
    return { snapshotPath };
  }

  async replay(input: ReplayInput, ownerSessionId?: string): Promise<BgTaskSummary> {
    const raw = await readFile(input.snapshot, "utf8");
    const snapshot = JSON.parse(raw);
    return this.start({ command: snapshot.command, name: snapshot.name, cwd: snapshot.cwd, tags: snapshot.tags, ownerSessionId });
  }

  async expandTemplate(template: string): Promise<string> {
    const templates = await this.readTemplates();
    const t = templates[template];
    if (!t) throw new Error(`Template not found: ${template}`);
    return t.command;
  }

  async readTemplates(): Promise<Record<string, { command: string; name?: string; cwd?: string; timeout?: number; tags?: string[] }>> {
    const templatesPath = `${this.store.instanceRoot}/../templates.json`;
    try {
      const raw = await readFile(templatesPath, "utf8");
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }

  async searchLogs(taskId: string, options: LogSearchOptions = {}): Promise<LogSearchResult> {
    const paths = await this.store.findTask(taskId);
    if (!paths) throw new Error(`Task not found: ${taskId}`);
    const content = await readFile(paths.log, "utf8");
    const lines = content.split("\n");
    const { search, context = 0, level, reverse, maxMatches } = options;
    const max = Math.max(1, Math.min(
      Number.isSafeInteger(maxMatches) ? Number(maxMatches) : MAX_SEARCH_MATCHES,
      MAX_SEARCH_MATCHES,
    ));
    const matches: string[] = [];
    let matchCount = 0;
    let truncated = false;
    const targetLevel = level === "debug" ? /debug/i : level === "info" ? /info/i : level === "warn" ? /warn/i : level === "error" ? /error/i : null;
    for (let i = 0; i < lines.length; i++) {
      if (search && !lines[i].toLowerCase().includes(search.toLowerCase())) continue;
      if (targetLevel && !targetLevel.test(lines[i])) continue;
      matchCount += 1;
      if (matchCount <= max) {
        const start = Math.max(0, i - context);
        const end = Math.min(lines.length, i + context + 1);
        matches.push(lines.slice(start, end).join("\n"));
      }
    }
    truncated = matchCount > max;
    if (reverse) matches.reverse();
    return { taskId, matches, matchCount: matchCount, truncated };
  }

  async get(taskId: string): Promise<BgTaskSummary | undefined> {
    const paths = await this.store.findTask(taskId);
    if (!paths) return undefined;
    const meta = await this.store.readMeta(paths);
    if (!meta) return undefined;
    const result = await this.store.readResult(paths);
    const taskBackend = this.backendForMeta(meta);
    const sessionName = meta.sessionName ?? `pi-${taskId}`;
    const pid = meta.pid;
    let status: string = result?.status ?? meta.status;
    // Only actively-running tasks need a backend liveness probe. Settled or
    // crashed tasks (and reconcile sweeps over them) must not spawn tmux —
    // the cheap `process.kill(pid, 0)` check replaces the per-call
    // `hasSession` subprocess for tasks that still report a live pid.
    if (!result) {
      const tracked = meta.status === "running" || meta.status === "starting";
      const alive = tracked
        ? (pid !== undefined
          ? await this.isProcessAlive(pid)
          : await taskBackend.hasSession(sessionName, pid, paths.dir))
        : true;
      if (!alive) {
        const interrupted: TaskResult = {
          schemaVersion: 1,
          taskId,
          status: "interrupted",
          exitCode: null,
          signal: null,
          startedAt: meta.startedAt,
          endedAt: new Date().toISOString(),
          reason: `${meta.backend ?? "tmux"} task disappeared without a result`,
        };
        await this.store.writeResult(paths, interrupted);
        status = "interrupted";
      }
    }
    const finalResult = result ?? (await this.store.readResult(paths));
    const start = finalResult?.startedAt ?? meta.startedAt ?? meta.createdAt;
    const end = finalResult?.endedAt;
    return {
      taskId,
      name: meta.name,
      command: meta.command,
      cwd: meta.cwd,
      status: finalResult?.status ?? status,
      createdAt: meta.createdAt,
      startedAt: meta.startedAt,
      endedAt: end,
      durationMs: end ? Math.max(0, Date.parse(end) - Date.parse(start)) : Math.max(0, Date.now() - Date.parse(start)),
      exitCode: finalResult?.exitCode ?? null,
      signal: finalResult?.signal ?? null,
      ownedByCurrentInstance: !meta.instanceId || meta.instanceId === this.instanceId,
      sessionName,
      socketName: meta.socketName ?? taskBackend.socketName,
      logPath: paths.log,
      backend: meta.backend ?? "tmux",
      pid,
      attachCommand: finalResult || taskBackend.kind !== "tmux" ? undefined : (taskBackend as BgTmuxBackend).attachCommand(sessionName),
      reason: finalResult?.reason,
      tags: meta.tags,
      ownerSessionId: meta.ownerSessionId,
    };
  }

  async list(): Promise<BgTaskSummary[]> {
    const ids = await this.listTaskIds();
    const results: BgTaskSummary[] = [];
    for (const id of ids) {
      const summary = await this.get(id);
      if (summary) results.push(summary);
    }
    return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async logs(taskId: string, offset = 0, limitBytes = 16 * 1024): Promise<LogChunk> {
    const paths = await this.store.findTask(taskId);
    if (!paths) throw new Error(`Task not found: ${taskId}`);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("offset must be a non-negative integer");
    if (!Number.isSafeInteger(limitBytes) || limitBytes < 4 || limitBytes > 65536) {
      throw new Error("limitBytes must be between 4 and 65536");
    }
    const size = (await stat(paths.log)).size;
    const start = Math.min(offset, size);
    const bytesToRead = Math.min(limitBytes, size - start);
    const buffer = Buffer.alloc(bytesToRead);
    const handle = await open(paths.log, "r");
    let bytesRead = 0;
    try {
      ({ bytesRead } = await handle.read(buffer, 0, bytesToRead, start));
    } finally {
      await handle.close();
    }
    const safeLength = completeUtf8PrefixLength(buffer.subarray(0, bytesRead));
    return {
      taskId,
      text: buffer.subarray(0, safeLength).toString("utf8"),
      offset: start,
      nextOffset: start + safeLength,
      endOfLog: start + safeLength >= size,
    };
  }

  async screen(taskId: string, lines = 200): Promise<LogChunk> {
    const paths = await this.store.findTask(taskId);
    if (!paths) throw new Error(`Task not found: ${taskId}`);
    const meta = await this.store.readMeta(paths);
    if (!meta) throw new Error(`Task metadata is missing: ${taskId}`);
    const taskBackend = this.backendForMeta(meta);
    const sessionName = meta.sessionName ?? `pi-${taskId}`;
    if (!(await taskBackend.hasSession(sessionName, meta.pid, paths.dir))) throw new Error(`Task is not running: ${taskId}`);
    const raw = await taskBackend.capturePane(sessionName, lines, paths.log);
    return {
      taskId,
      text: raw,
      offset: 0,
      nextOffset: Buffer.byteLength(raw),
      endOfLog: true,
    };
  }

  async send(taskId: string, input: SendTaskInput): Promise<BgTaskSummary> {
    const summary = await this.get(taskId);
    if (!summary) throw new Error(`Task not found: ${taskId}`);
    if (isTerminalStatus(summary.status)) throw new Error(`Task is not running: ${taskId}`);
    if (input.text === undefined && !input.enter && input.key === undefined) throw new Error("Provide text, enter, or key");
    const paths = await this.store.findTask(taskId);
    const meta = paths ? await this.store.readMeta(paths) : undefined;
    if (!meta) throw new Error(`Task metadata is missing: ${taskId}`);
    const taskBackend = this.backendForMeta(meta);
    if (taskBackend.kind === "process" && (input.text !== undefined || input.enter || input.key !== undefined)) {
      throw new Error(
        "Interactive input (bg_send) requires a tmux-backed task. " +
        "Restart the task with MINI_AGENT_BG_BACKEND=tmux, or use process backend only for non-interactive tasks."
      );
    }
    if (input.text !== undefined) await taskBackend.sendLiteral(summary.sessionName, input.text);
    if (input.enter) await taskBackend.sendKey(summary.sessionName, "Enter");
    if (input.key) await taskBackend.sendKey(summary.sessionName, keyToTmuxKey(input.key));
    return summary;
  }

  async terminate(taskId: string, force = false): Promise<BgTaskSummary> {
    const paths = await this.store.findTask(taskId);
    if (!paths) throw new Error(`Task not found: ${taskId}`);
    const current = await this.get(taskId);
    if (!current) throw new Error(`Task not found: ${taskId}`);
    if (isTerminalStatus(current.status)) return current;
    const meta = await this.store.readMeta(paths);
    if (!meta) throw new Error(`Task metadata is missing: ${taskId}`);
    const taskBackend = this.backendForMeta(meta);
    await this.store.writeCancellation(paths, "cancelled");
    if (!force && taskBackend.kind === "tmux" && (await taskBackend.hasSession(current.sessionName, current.pid, paths.dir))) {
      await taskBackend.sendKey(current.sessionName, "C-c").catch(() => undefined);
      const ended = await this.waitForResult(paths, 1500);
      if (ended) {
        await this.processCompletion(taskId);
        return (await this.get(taskId)) ?? current;
      }
    }
    await taskBackend.kill(current.sessionName, current.pid, force, paths.dir).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 50));
    const result = await this.store.readResult(paths);
    if (!result) {
      await this.store.writeResult(paths, {
        schemaVersion: 1,
        taskId,
        status: "cancelled",
        exitCode: null,
        signal: force ? "SIGKILL" : taskBackend.kind === "process" ? "SIGTERM" : "SIGHUP",
        startedAt: current.startedAt,
        endedAt: new Date().toISOString(),
        reason: "cancelled",
      });
    }
    await this.processCompletion(taskId);
    return (await this.get(taskId)) ?? current;
  }

  async wait(taskIds: string[], mode: "any" | "all" = "all", timeoutSeconds?: number, signal?: AbortSignal, sessionId?: string): Promise<WaitResult> {
    const unique = [...new Set(taskIds)];
    if (unique.length === 0) throw new Error("taskIds must not be empty");
    const waiterKey = sessionId ?? "\0";
    for (const taskId of unique) {
      this.backgroundedForegroundTasks.delete(taskId);
      const waiters = this.activeWaiters.get(taskId) ?? new Map<string, number>();
      waiters.set(waiterKey, (waiters.get(waiterKey) ?? 0) + 1);
      this.activeWaiters.set(taskId, waiters);
    }
    try {
      const initialSummaries = await Promise.all(unique.map((taskId) => this.get(taskId)));
      for (const [index, task] of initialSummaries.entries()) {
        if (!task) throw new Error(`Task not found: ${unique[index]}`);
      }
      const deadline = timeoutSeconds === undefined ? undefined : Date.now() + timeoutSeconds * 1000;
      while (true) {
        if (signal?.aborted) throw Object.assign(new Error("Operation aborted"), { name: "AbortError" });
        const summaries = await Promise.all(unique.map((taskId) => this.get(taskId)));
        const valid = summaries.filter((s): s is BgTaskSummary => s !== undefined);
        const completed = valid.filter((task) => isTerminalStatus(task.status));
        const satisfied = mode === "all" ? completed.length === unique.length : completed.length > 0;
        if (satisfied) {
          this.markWaitedCompletions(completed, waiterKey);
          return { mode, completed, pending: valid.filter((t) => !isTerminalStatus(t.status)).map((t) => t.taskId), timedOut: false };
        }
        if (deadline !== undefined && Date.now() >= deadline) {
          this.markWaitedCompletions(completed, waiterKey);
          return { mode, completed, pending: valid.filter((t) => !isTerminalStatus(t.status)).map((t) => t.taskId), timedOut: true };
        }
        const waitMs = deadline === undefined ? 1000 : Math.max(1, Math.min(1000, deadline - Date.now()));
        await this.waitForCompletionEvent(waitMs, signal);
      }
    } finally {
      for (const taskId of unique) {
        const waiters = this.activeWaiters.get(taskId);
        const count = (waiters?.get(waiterKey) ?? 1) - 1;
        if (count <= 0) waiters?.delete(waiterKey);
        else waiters?.set(waiterKey, count);
        if (waiters?.size === 0) this.activeWaiters.delete(taskId);
      }
    }
  }

  isActivelyWaited(taskId: string, sessionId?: string): boolean {
    if (this.backgroundedForegroundTasks.has(taskId)) return false;
    const waiters = this.activeWaiters.get(taskId);
    if (sessionId === undefined) return Boolean(waiters?.size);
    return (waiters?.get(sessionId) ?? 0) > 0 || (waiters?.get("\0") ?? 0) > 0;
  }

  wasWaitedToCompletion(taskId: string, sessionId?: string): boolean {
    if (this.backgroundedForegroundTasks.has(taskId)) return false;
    const sessions = this.waitedCompletions.get(taskId);
    if (!sessions) return false;
    if (sessionId === undefined) {
      this.waitedCompletions.delete(taskId);
      return sessions.size > 0;
    }
    const waited = sessions.delete(sessionId);
    const anonymousWaited = sessions.delete("\0");
    if (sessions.size === 0) this.waitedCompletions.delete(taskId);
    return waited || anonymousWaited;
  }

  private markWaitedCompletions(tasks: BgTaskSummary[], sessionId: string): void {
    for (const task of tasks) {
      if (this.seenCompletions.has(task.taskId) && !this.pendingCompletionNotifications.has(task.taskId)) continue;
      const sessions = this.waitedCompletions.get(task.taskId) ?? new Set<string>();
      sessions.add(sessionId);
      this.waitedCompletions.set(task.taskId, sessions);
    }
  }

  registerForegroundWait(taskId: string, promote: () => Promise<boolean>): () => void {
    this.foregroundWaiters.set(taskId, promote);
    this.emit("foreground-wait-changed", this.isForegroundWaiting());
    return () => {
      if (this.foregroundWaiters.get(taskId) !== promote) return;
      this.foregroundWaiters.delete(taskId);
      this.emit("foreground-wait-changed", this.isForegroundWaiting());
    };
  }

  isForegroundWaiting(): boolean {
    return this.foregroundWaiters.size > 0;
  }

  async backgroundForegroundTask(): Promise<string | undefined> {
    const entries = [...this.foregroundWaiters.entries()].reverse();
    for (const [taskId, promote] of entries) {
      this.backgroundedForegroundTasks.add(taskId);
      const promoted = await promote().catch(() => false);
      if (!promoted) this.backgroundedForegroundTasks.delete(taskId);
      if (this.foregroundWaiters.get(taskId) === promote) {
        this.foregroundWaiters.delete(taskId);
        this.emit("foreground-wait-changed", this.isForegroundWaiting());
      }
      if (promoted) return taskId;
    }
    return undefined;
  }

  async enableCompletionNotification(taskId: string): Promise<void> {
    const paths = await this.store.findTask(taskId);
    if (!paths) throw new Error(`Task not found: ${taskId}`);
    let changed = false;
    await this.store.updateMeta(paths, (meta) => {
      if (meta.notifyOnCompletion) return meta;
      changed = true;
      return { ...meta, notifyOnCompletion: true };
    });
    if (changed && existsSync(paths.result)) {
      this.seenCompletions.delete(taskId);
      await this.processCompletion(taskId);
    }
  }

  onCompletion(listener: (task: BgTaskSummary) => void, sessionId?: string, isActive: () => boolean = () => true): () => void {
    const subscription = { listener, sessionId, isActive };
    this.completionSubscriptions.add(subscription);
    for (const [taskId, task] of this.pendingCompletionNotifications) {
      if (!this.matchesCompletionSubscription(task, subscription)) continue;
      this.pendingCompletionNotifications.delete(taskId);
      listener(task);
      this.waitedCompletions.delete(taskId);
      this.backgroundedForegroundTasks.delete(taskId);
    }
    return () => this.completionSubscriptions.delete(subscription);
  }

  private matchesCompletionSubscription(task: BgTaskSummary, subscription: CompletionSubscription): boolean {
    if (subscription.sessionId === undefined) return true;
    if (task.ownerSessionId !== undefined) return task.ownerSessionId === subscription.sessionId;
    return subscription.isActive();
  }

  private dispatchCompletion(task: BgTaskSummary): boolean {
    const subscriptions = [...this.completionSubscriptions].filter((subscription) =>
      this.matchesCompletionSubscription(task, subscription));
    const hasEventListeners = this.listenerCount("completion") > 0;
    if (hasEventListeners) this.emit("completion", task);
    for (const subscription of subscriptions) subscription.listener(task);
    if (subscriptions.length > 0) {
      this.waitedCompletions.delete(task.taskId);
      this.backgroundedForegroundTasks.delete(task.taskId);
    }
    if (subscriptions.length === 0 && !hasEventListeners) {
      this.pendingCompletionNotifications.set(task.taskId, task);
      return true;
    }
    return subscriptions.length > 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.cleanupHandler) {
      process.removeListener("exit", this.cleanupHandler);
      this.cleanupHandler = undefined;
    }
    if (this.reconciliationTimer) clearInterval(this.reconciliationTimer);
    if (this.healthCheckTimer) clearInterval(this.healthCheckTimer);
    for (const watcher of this.watchers.values()) watcher.close();
    for (const timer of this.timeoutTimers.values()) clearTimeout(timer);
    this.watchers.clear();
    this.timeoutTimers.clear();
    this.pendingCompletionNotifications.clear();
    this.completionSubscriptions.clear();
    this.waitedCompletions.clear();
    this.backgroundedForegroundTasks.clear();
    this.seenCompletions.clear();
    this.crashingTasks.clear();
    this.activeWaiters.clear();
    this.foregroundWaiters.clear();
    this.taskIdsCache = undefined;
    this.backend.dispose();
    this.removeAllListeners();
  }

  private watchTask(taskId: string): void {
    if (this.watchers.has(taskId)) return;
    const paths = this.store.paths(taskId);
    try {
      const watcher = watch(paths.dir, (_event, filename) => {
        if (filename === "result.json") void this.processCompletion(taskId);
      });
      watcher.on("error", () => {
        watcher.close();
        this.watchers.delete(taskId);
      });
      this.watchers.set(taskId, watcher);
    } catch {
      // The reconciliation timer remains the reliability fallback.
    }
  }

  /**
   * `store.listOwnTaskIds()` with a short-lived memory cache. The health
   * check (5s) and reconcile (15s) sweeps plus pruning each enumerate the
   * instance directory; with hundreds of historical task dirs that is a
   * readdir + stat burst every few seconds for data that rarely changes
   * between sweeps. Writes go through `noteTaskCreated`/`noteTaskRemoved`
   * so start/prune keep the cache exact, and the TTL bounds staleness for
   * tasks created by another session sharing this instance store.
   */
  private async listTaskIds(): Promise<string[]> {
    const ttl = taskListCacheMs();
    const now = Date.now();
    if (this.taskIdsCache && now < this.taskIdsCache.expiresAt) return this.taskIdsCache.ids;
    const ids = await this.store.listOwnTaskIds();
    this.taskIdsCache = { ids, expiresAt: now + ttl };
    return ids;
  }

  private noteTaskCreated(taskId: string): void {
    if (!this.taskIdsCache) return;
    if (this.taskIdsCache.ids.includes(taskId)) return;
    this.taskIdsCache.ids = [...this.taskIdsCache.ids, taskId].sort();
  }

  private noteTaskRemoved(taskId: string): void {
    if (!this.taskIdsCache) return;
    this.taskIdsCache.ids = this.taskIdsCache.ids.filter((id) => id !== taskId);
  }

  private async reconcile(): Promise<void> {
    if (this.disposed) return;
    for (const taskId of await this.listTaskIds()) {
      this.watchTask(taskId);
      const paths = this.store.paths(taskId);
      if (existsSync(paths.result)) await this.processCompletion(taskId);
      else await this.get(taskId).catch(() => undefined);
    }
  }

  private async processCompletion(taskId: string): Promise<void> {
    if (this.disposed) return;
    const paths = this.store.paths(taskId);
    const result = await this.store.readResult(paths);
    if (!result || this.seenCompletions.has(taskId)) return;
    this.seenCompletions.add(taskId);
    // A disposed manager must not keep rewriting task state: watcher events
    // queued before dispose can still fire, and their in-flight writes race
    // with cleanup of the task directories.
    if (this.disposed) return;
    // Sync the terminal status into meta so the health checker, orphan
    // recovery, and manual inspection can distinguish a settled task (whose
    // runner pid is naturally dead) from a genuine crash.
    await this.store.updateMeta(paths, (meta) => ({ ...meta, status: result.status })).catch(() => undefined);
    if (this.disposed) return;
    const timer = this.timeoutTimers.get(taskId);
    if (timer) clearTimeout(timer);
    this.timeoutTimers.delete(taskId);
    // The task is settled: its directory watcher has nothing left to observe.
    this.watchers.get(taskId)?.close();
    this.watchers.delete(taskId);
    const summary = await this.get(taskId);
    if (summary) {
      if (this.disposed) return;
      let shouldNotify = false;
      await this.store.updateMeta(paths, (meta) => {
        if (!meta.notifyOnCompletion || meta.notifiedAt) return meta;
        shouldNotify = true;
        return { ...meta, notifiedAt: new Date().toISOString() };
      });
      this.emit("settled", summary);
      if (shouldNotify) {
        if (!this.dispatchCompletion(summary)) {
          this.waitedCompletions.delete(taskId);
          this.backgroundedForegroundTasks.delete(taskId);
        }
      } else {
        this.waitedCompletions.delete(taskId);
        this.backgroundedForegroundTasks.delete(taskId);
      }
      this.emit("changed", summary);
    }
  }

  private scheduleTimeout(taskId: string, startedAt: string, timeoutSeconds?: number): void {
    if (timeoutSeconds === undefined) return;
    const remaining = Date.parse(startedAt) + timeoutSeconds * 1000 - Date.now();
    const timer = setTimeout(() => {
      this.terminateWithTimeout(taskId).catch(() => undefined);
    }, Math.max(0, remaining));
    timer.unref();
    this.timeoutTimers.set(taskId, timer);
  }

  private async terminateWithTimeout(taskId: string): Promise<void> {
    const paths = await this.store.findTask(taskId);
    if (!paths) return;
    await this.store.writeCancellation(paths, "timed_out");
    const current = await this.get(taskId);
    if (!current) return;
    const meta = await this.store.readMeta(paths);
    const taskBackend = meta ? this.backendForMeta(meta) : this.backend;
    await taskBackend.kill(current.sessionName, current.pid, true, paths.dir).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 50));
    const result = await this.store.readResult(paths);
    if (!result) {
      await this.store.writeResult(paths, {
        schemaVersion: 1,
        taskId,
        status: "timed_out",
        exitCode: null,
        signal: null,
        startedAt: current.startedAt,
        endedAt: new Date().toISOString(),
        reason: "timed_out",
      });
    }
    await this.processCompletion(taskId);
  }

  private async restoreTimeout(taskId: string): Promise<void> {
    const paths = this.store.paths(taskId);
    const meta = await this.store.readMeta(paths);
    const result = await this.store.readResult(paths);
    if (meta?.timeoutSeconds !== undefined && meta.startedAt && !result) {
      this.scheduleTimeout(taskId, meta.startedAt, meta.timeoutSeconds);
    }
  }

  private backendForMeta(meta: TaskMeta): BgTaskBackend {
    if (meta.backend === "process") return this.processBackend;
    if (meta.backend === "tmux") {
      if (!meta.socketName || meta.socketName === this.tmuxBackend.socketName) return this.tmuxBackend;
      return new BgTmuxBackend(meta.socketName, this.runnerPath);
    }
    return this.backend;
  }

  private async waitForCompletionEvent(timeoutMs: number, signal?: AbortSignal): Promise<void> {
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
        this.off("settled", done);
        signal?.removeEventListener("abort", aborted);
      };
      const timer = setTimeout(done, timeoutMs);
      this.once("settled", done);
      signal?.addEventListener("abort", aborted, { once: true });
    });
  }

  private async waitForResult(paths: TaskPaths, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (existsSync(paths.result)) return true;
      await new Promise((r) => setTimeout(r, 30));
    }
    return existsSync(paths.result);
  }
}
