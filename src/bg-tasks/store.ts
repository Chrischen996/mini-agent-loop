import { randomUUID } from "node:crypto";
import { existsSync, linkSync, unlinkSync } from "node:fs";
import { chmod, mkdir, open, readFile, readdir, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BgBackendKind } from "./backend.js";

export interface TaskMeta {
  schemaVersion: 1;
  taskId: string;
  name: string;
  command: string;
  cwd: string;
  shell: string;
  /**
   * Live lifecycle state. Terminal values (`completed` / `failed` / `cancelled` /
   * `timed_out` / `interrupted`) are synced in from `result.json` by the manager
   * once a task settles, so consumers can distinguish a settled task from a
   * running one without reading the result file.
   */
  status: "starting" | "running" | "crashed" | "restarting" | "completed" | "failed" | "cancelled" | "timed_out" | "interrupted";
  createdAt: string;
  startedAt?: string;
  timeoutSeconds?: number;
  restartable?: boolean;
  maxRetries?: number;
  currentRetry?: number;
  lastCrashReason?: string;
  tags?: string[];
  notifyOnCompletion: boolean;
  notifiedAt?: string;
  ownerSessionId?: string;
  /** Backend and process identity are persisted so another manager can recover the task. */
  backend?: BgBackendKind;
  pid?: number;
  sessionName?: string;
  socketName?: string;
  instanceId?: string;
}

export interface TaskResult {
  schemaVersion: 1;
  taskId: string;
  status: "completed" | "failed" | "cancelled" | "timed_out" | "interrupted";
  exitCode: number | null;
  signal: string | null;
  startedAt?: string;
  endedAt: string;
  reason?: string;
}

export interface TaskPaths {
  dir: string;
  meta: string;
  log: string;
  result: string;
  gate: string;
  cancel: string;
}

export class BgTaskStore {
  readonly root: string;
  readonly instanceRoot: string;

  constructor(projectCwd: string, instanceId: string) {
    if (!/^[A-Za-z0-9_-]+$/.test(instanceId)) throw new Error("Invalid background task instance id");
    this.root = join(projectCwd, ".bg-tasks", "instances");
    this.instanceRoot = join(this.root, instanceId);
  }

  async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await chmod(this.root, 0o700).catch(() => undefined);
    await this.cleanupStaleTmpFiles();
  }

  /**
   * Remove abandoned `*.tmp` files left by a manager that died mid-write
   * (atomic JSON writes use `temp + rename`, so leftovers are only garbage
   * after their rename/link already completed or never started).
   * In-flight writes live only for milliseconds, so only files not modified
   * in the last 10 minutes are removed, which keeps concurrent live manager
   * instances on the same project from deleting each other's pending writes.
   */
  private async cleanupStaleTmpFiles(): Promise<void> {
    const taskDirs = await listDirectories(this.instanceRoot);
    const now = Date.now();
    for (const taskId of taskDirs) {
      let entries: string[];
      try {
        entries = await readdir(join(this.instanceRoot, taskId));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      for (const entry of entries) {
        if (!entry.endsWith(".tmp")) continue;
        const tmpPath = join(this.instanceRoot, taskId, entry);
        try {
          const mtime = (await stat(tmpPath)).mtimeMs;
          if (now - mtime > 10 * 60 * 1000) await unlink(tmpPath);
        } catch {
          // A temp file that disappears or is unreadable between stat and
          // unlink is harmless.
        }
      }
    }
  }

  paths(taskId: string): TaskPaths {
    if (!/^bg_[A-Za-z0-9_-]{1,128}$/.test(taskId)) throw new Error("Invalid background task id");
    const dir = join(this.instanceRoot, taskId);
    return {
      dir,
      meta: join(dir, "meta.json"),
      log: join(dir, "output.log"),
      result: join(dir, "result.json"),
      gate: join(dir, "start.signal"),
      cancel: join(dir, "cancel.json"),
    };
  }

  async createTask(meta: TaskMeta): Promise<TaskPaths> {
    const paths = this.paths(meta.taskId);
    await mkdir(this.instanceRoot, { recursive: true, mode: 0o700 });
    await chmod(this.instanceRoot, 0o700).catch(() => undefined);
    await mkdir(paths.dir, { recursive: false, mode: 0o700 });
    await this.writeJson(paths.meta, meta);
    const handle = await open(paths.log, "wx", 0o600);
    await handle.close();
    return paths;
  }

  async readMeta(paths: TaskPaths): Promise<TaskMeta | undefined> {
    return readJson<TaskMeta>(paths.meta);
  }

  async readResult(paths: TaskPaths): Promise<TaskResult | undefined> {
    return readJsonLenient<TaskResult>(paths.result);
  }

  async updateMeta(paths: TaskPaths, update: (meta: TaskMeta) => TaskMeta): Promise<TaskMeta> {
    const current = await this.readMeta(paths);
    if (!current) throw new Error("Missing task metadata");
    const next = update(current);
    await this.writeJson(paths.meta, next);
    return next;
  }

  async signalStart(paths: TaskPaths): Promise<void> {
    await writeFile(paths.gate, "start\n", { mode: 0o600, flag: "wx" });
  }

  async writeCancellation(paths: TaskPaths, reason: "cancelled" | "timed_out" | "quit"): Promise<void> {
    if (existsSync(paths.cancel)) return;
    const temp = `${paths.cancel}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify({ reason, requestedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    try {
      linkSync(temp, paths.cancel);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      unlinkSync(temp);
    }
  }

  async writeResult(paths: TaskPaths, result: TaskResult): Promise<void> {
    if (existsSync(paths.result)) return;
    const temp = `${paths.result}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    try {
      linkSync(temp, paths.result);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      unlinkSync(temp);
    }
  }

  async findTask(taskId: string): Promise<TaskPaths | undefined> {
    const paths = this.paths(taskId);
    if (existsSync(paths.meta)) return paths;
    return undefined;
  }

  async listOwnTaskIds(): Promise<string[]> {
    return (await listDirectories(this.instanceRoot)).filter((taskId) => /^bg_[A-Za-z0-9_-]{1,128}$/.test(taskId));
  }

  async removeTask(taskId: string): Promise<void> {
    const paths = this.paths(taskId);
    await rm(paths.dir, { recursive: true, force: true });
    await rmdir(dirname(paths.dir)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY") throw error;
    });
  }

  private async writeJson(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
    await chmod(path, 0o600).catch(() => undefined);
  }
}

export async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Read a JSON file, degrading a corrupt file to `undefined` instead of
 * throwing.
 *
 * `readJson` stays strict for callers that own the write and must know their
 * data is broken. Task artifacts are different: one truncated `result.json`
 * (an older writer, a killed process, a full disk) used to abort the whole
 * background-task suite at startup, taking every other task with it. Losing a
 * single task's result is the correct blast radius — the caller then treats it
 * as "no result yet" and reconciles from `meta`.
 */
export async function readJsonLenient<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export async function listDirectories(path: string): Promise<string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
