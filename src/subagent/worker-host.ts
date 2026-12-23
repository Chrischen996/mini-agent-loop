import { fork } from "node:child_process";
import type { SubagentTaskRegistry } from "./task-registry.ts";

export type DetachedSubagentWorkerOptions = {
  entryPoint: string;
  /** Explicit module args; defaults to [] (fork re-runs the parent main module). */
  args?: string[];
  cwd: string;
  execArgv: string[];
  env: NodeJS.ProcessEnv;
  taskId: string;
  registry: SubagentTaskRegistry;
};

export type DetachedSubagentBatchWorkerOptions = Omit<DetachedSubagentWorkerOptions, "taskId" | "registry"> & {
  jobId: string;
  setWorkerPid: (pid?: number) => Promise<void>;
};

export class DetachedWorkerStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DetachedWorkerStartupError";
  }
}

type StartupReply = { type: "ready" } | { type: "startup-error"; message: string };

async function waitForWorkerReady(child: ReturnType<typeof fork>, kind: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => finish(new DetachedWorkerStartupError(`${kind} worker did not finish initialization.`)), 30_000);
    const finish = (error?: Error) => {
      clearTimeout(timer);
      child.removeListener("message", onMessage);
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      if (error) reject(error);
      else resolve();
    };
    const onMessage = (message: unknown) => {
      if (message && typeof message === "object" && "type" in message) {
        const reply = message as StartupReply;
        if (reply.type === "ready") return finish();
        if (reply.type === "startup-error" && typeof reply.message === "string") {
          return finish(new DetachedWorkerStartupError(`${kind} worker failed during initialization: ${reply.message}`));
        }
      }
      finish(new DetachedWorkerStartupError(`${kind} worker sent an invalid startup response.`));
    };
    const onError = (error: Error) => finish(new DetachedWorkerStartupError(`${kind} worker failed during startup: ${error.message}`));
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(new DetachedWorkerStartupError(`${kind} worker exited before initialization completed (code=${code ?? "null"}, signal=${signal ?? "none"}).`));
    };
    child.on("message", onMessage);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

async function startWorkerAndWaitUntilReady(child: ReturnType<typeof fork>, kind: string): Promise<void> {
  const ready = waitForWorkerReady(child, kind);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${kind} worker did not accept its startup signal.`)), 15_000);
      const onError = (error: Error) => {
        clearTimeout(timer);
        reject(error);
      };
      child.once("error", onError);
      child.send("start", (error) => {
        clearTimeout(timer);
        child.removeListener("error", onError);
        if (error) reject(error);
        else resolve();
      });
    });
    await ready;
  } catch (error) {
    void ready.catch(() => undefined);
    throw error;
  }
}

function sendWorkerStartupReply(reply: StartupReply): Promise<void> {
  const workerProcess = process as NodeJS.Process & { send?: (message: unknown, callback?: (error: Error | null) => void) => boolean };
  if (typeof workerProcess.send !== "function" || !workerProcess.connected) {
    return Promise.reject(new Error("Detached worker host disconnected during startup."));
  }
  return new Promise((resolve, reject) => {
    workerProcess.send!(reply, (error) => error ? reject(error) : resolve());
  });
}

/** Tell the parent that worker preflight completed and execution may begin. */
export function reportDetachedWorkerReady(): Promise<void> {
  return sendWorkerStartupReply({ type: "ready" });
}

/** Let the parent fail a detached task immediately when preflight throws. */
export function reportDetachedWorkerStartupError(error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  return sendWorkerStartupReply({ type: "startup-error", message }).catch(() => undefined);
}

/** Start a detached CLI worker after its PID is durably attached to the task. */
export async function launchDetachedSubagentWorker(options: DetachedSubagentWorkerOptions): Promise<void> {
  const child = fork(options.entryPoint, options.args ?? [], {
    cwd: options.cwd,
    env: options.env,
    execArgv: options.execArgv,
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  child.unref();

  if (!child.pid) {
    child.kill();
    throw new Error("Detached worker did not receive a process ID.");
  }

  try {
    await options.registry.setWorkerPid(options.taskId, child.pid);
    await startWorkerAndWaitUntilReady(child, "Detached sub-agent");
  } catch (error) {
    child.kill();
    throw error;
  }
  if (child.connected) child.disconnect();
}

export async function launchDetachedSubagentBatchWorker(options: DetachedSubagentBatchWorkerOptions): Promise<void> {
  const child = fork(options.entryPoint, [], {
    cwd: options.cwd,
    env: options.env,
    execArgv: options.execArgv,
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  child.unref();
  if (!child.pid) {
    child.kill();
    throw new Error("Detached batch worker did not receive a process ID.");
  }

  try {
    await options.setWorkerPid(child.pid);
    await startWorkerAndWaitUntilReady(child, "Detached batch");
  } catch (error) {
    child.kill();
    await options.setWorkerPid(undefined).catch(() => undefined);
    throw error;
  }
  if (child.connected) child.disconnect();
}

/** Gate worker startup until the parent has persisted its PID in the task record. */
export async function waitForDetachedWorkerStart(): Promise<void> {
  if (typeof process.send !== "function") throw new Error("Detached worker must be started by the CLI worker host.");
  let started = false;
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      process.removeListener("message", onMessage);
      process.removeListener("disconnect", onDisconnect);
      if (error) reject(error);
      else resolve();
    };
    const onMessage = (message: unknown) => {
      if (message === "start") {
        started = true;
        finish();
      }
      else finish(new Error("Invalid detached worker startup message."));
    };
    const onDisconnect = () => finish(new Error("Detached worker host disconnected before startup."));
    const timer = setTimeout(() => finish(new Error("Timed out waiting for detached worker startup.")), 30_000);
    process.once("message", onMessage);
    process.once("disconnect", onDisconnect);
  });
  // Keep IPC open until preflight completes so the parent can observe ready or
  // startup-error. Failures before the start message require no reply.
  if (!started) process.disconnect?.();
}
