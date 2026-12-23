import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { terminateProcessTree } from "./process-tree.ts";

const execFileAsync = promisify(execFile);

export type ValidationStepName = "test" | "typecheck" | "build";
export type ValidationTask = { id: string; step: ValidationStepName; dependsOn?: string[]; resourceGroup?: string };
export type ValidationStatus = "passed" | "failed" | "timed_out" | "cancelled" | "skipped";
export type ValidationStep = {
  id?: string;
  status?: ValidationStatus;
  name: ValidationStepName;
  command: string;
  args: string[];
  startedAt: number;
  finishedAt: number;
  ok: boolean;
  /**
   * Set when the step was skipped only because the workspace has no such
   * script. The legacy `steps` path omits these from the report entirely and
   * leaves `ok` true; recording the reason here lets the task path agree
   * instead of reporting a healthy project as broken.
   */
  notConfigured?: boolean;
  exitCode?: number;
  output: string;
};
export type ValidationReport = {
  workspace: string;
  ok: boolean;
  steps: ValidationStep[];
  startedAt: number;
  finishedAt: number;
};

export type ValidationOptions = {
  workspace: string;
  steps?: ValidationStepName[];
  tasks?: ValidationTask[];
  concurrency?: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
};

function packageManager(): string {
  // `spawn` without a shell cannot resolve the `.cmd` shim on Windows, so the
  // bare name fails with ENOENT there. This mirrors the npx handling in
  // orchestration/pipeline/orchestrator.ts.
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

/** Exposed for tests: the binary a validation task spawns. */
export function validationCommand(): string {
  return packageManager();
}

async function scripts(workspace: string): Promise<Record<string, string>> {
  try {
    const parsed = JSON.parse(await readFile(path.join(workspace, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    return parsed.scripts ?? {};
  } catch { return {}; }
}

export async function runValidation(options: ValidationOptions): Promise<ValidationReport> {
  if (options.tasks !== undefined) return runTaskValidation(options);
  const startedAt = Date.now();
  const available = await scripts(options.workspace);
  const requested = options.steps ?? ["test", "typecheck", "build"];
  const manager = packageManager();
  const steps: ValidationStep[] = [];
  for (const name of requested) {
    if (options.signal?.aborted) throw options.signal.reason ?? new Error("Validation aborted");
    if (!available[name]) continue;
    const command = manager;
    const args = ["run", name, "--if-present"];
    const stepStarted = Date.now();
    let output = "";
    let ok = false;
    let exitCode: number | undefined;
    try {
      const result = await execFileAsync(command, args, {
        cwd: options.workspace,
        timeout: options.timeoutMs ?? 120_000,
        maxBuffer: options.maxOutputBytes ?? 256 * 1024,
        signal: options.signal,
        env: { ...process.env, CI: process.env.CI ?? "1" },
      });
      output = `${result.stdout}${result.stderr}`.slice(-(options.maxOutputBytes ?? 256 * 1024));
      ok = true;
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; status?: number; code?: number | string; message?: string };
      output = `${err.stdout ?? ""}${err.stderr ?? ""}${err.message ?? ""}`.slice(-(options.maxOutputBytes ?? 256 * 1024));
      exitCode = typeof err.status === "number" ? err.status : typeof err.code === "number" ? err.code : undefined;
    }
    steps.push({ name, command, args, startedAt: stepStarted, finishedAt: Date.now(), ok, exitCode, output });
    if (!ok) break;
  }
  return { workspace: options.workspace, ok: steps.every((step) => step.ok), steps, startedAt, finishedAt: Date.now() };
}

export function formatValidationReport(report: ValidationReport): string {
  if (report.steps.length === 0) {
    return `Validation: SKIPPED\nWorkspace: ${report.workspace}\nNo validation scripts configured (test/typecheck/build).`;
  }

  const status = report.ok ? "PASS" : "FAIL";
  const steps = report.steps.map((step) => {
    const command = [step.command, ...step.args].join(" ");
    const exitCode = step.exitCode === undefined ? "" : `\nExit code: ${step.exitCode}`;
    return `## ${step.name}: ${step.status?.toUpperCase() ?? (step.ok ? "PASS" : "FAIL")}\nCommand: ${command}${exitCode}\n${step.output.slice(-1_000)}`;
  });
  return [`Validation: ${status}`, `Workspace: ${report.workspace}`, ...steps].join("\n\n");
}


function validateTasks(options: ValidationOptions): ValidationTask[] {
  if (options.steps !== undefined) throw new Error("steps and tasks are mutually exclusive");
  if (!Array.isArray(options.tasks) || options.tasks.length === 0 || options.tasks.length > 50) throw new Error("tasks must contain 1..50 entries");
  if (!Number.isInteger(options.concurrency ?? 1) || (options.concurrency ?? 1) < 1 || (options.concurrency ?? 1) > 8) throw new Error("concurrency must be an integer in 1..8");
  const tasks = options.tasks;
  const byId = new Map<string, ValidationTask>();
  for (const task of tasks) {
    if (!task || typeof task.id !== "string" || !task.id.trim() || task.id.length > 100 || !["test", "typecheck", "build"].includes(task.step)) throw new Error("Invalid validation task");
    if (byId.has(task.id)) throw new Error(`Duplicate task id: ${task.id}`);
    if (task.dependsOn !== undefined && (!Array.isArray(task.dependsOn) || task.dependsOn.some(id => typeof id !== "string"))) throw new Error("dependsOn must contain task ids");
    if (task.resourceGroup !== undefined && (typeof task.resourceGroup !== "string" || !task.resourceGroup.trim())) throw new Error("Invalid resourceGroup");
    byId.set(task.id, task);
  }
  const visiting = new Set<string>(); const visited = new Set<string>();
  function visit(id: string): void {
    if (visiting.has(id)) throw new Error("Validation dependency cycle");
    if (visited.has(id)) return;
    const task = byId.get(id);
    if (!task) throw new Error(`Unknown dependency: ${id}`);
    visiting.add(id);
    for (const dep of task.dependsOn ?? []) visit(dep);
    visiting.delete(id); visited.add(id);
  }
  for (const task of tasks) visit(task.id);
  return tasks;
}

async function runTaskValidation(options: ValidationOptions): Promise<ValidationReport> {
  const tasks = validateTasks(options);
  const startedAt = Date.now();
  const available = await scripts(options.workspace);
  const results = new Map<string, ValidationStep>();
  const pending = new Set(tasks.map(task => task.id));
  const running = new Map<string, Promise<void>>();
  const resources = new Set<string>();
  const limit = options.concurrency ?? 1;
  const maxBytes = options.maxOutputBytes ?? 256 * 1024;
  function settle(task: ValidationTask, status: ValidationStatus, output: string, start = Date.now(), exitCode?: number, notConfigured = false): void {
    results.set(task.id, { id: task.id, name: task.step, status, command: packageManager(), args: ["run", task.step, "--if-present"], startedAt: start, finishedAt: Date.now(), ok: status === "passed", ...(notConfigured ? { notConfigured } : {}), exitCode, output });
    pending.delete(task.id);
  }
  async function execute(task: ValidationTask): Promise<void> {
    const start = Date.now();
    try {
      const result = await executeTaskProcess(options, task.step, maxBytes);
      settle(task, result.status, result.output, start, result.exitCode);
    } finally {
      if (task.resourceGroup) resources.delete(task.resourceGroup);
    }
  }

  while (pending.size || running.size) {
    for (const task of tasks) {
      if (!pending.has(task.id)) continue;
      if (options.signal?.aborted) { settle(task, "cancelled", "Validation cancelled before start"); continue; }
      const deps = task.dependsOn ?? [];
      if (deps.some(id => results.has(id) && !results.get(id)!.ok)) { settle(task, "skipped", "Dependency did not pass"); continue; }
      if (!deps.every(id => results.has(id))) continue;
      if (!available[task.step]) { settle(task, "skipped", `No ${task.step} script configured`, Date.now(), undefined, true); continue; }
      if (running.size >= limit || (task.resourceGroup && resources.has(task.resourceGroup))) continue;
      pending.delete(task.id);
      if (task.resourceGroup) resources.add(task.resourceGroup);
      running.set(task.id, execute(task).finally(() => { running.delete(task.id); }));
    }
    if (running.size) await Promise.race(running.values());
  }
  const steps = tasks.map(task => results.get(task.id)!);
  // A missing script is not a failure: the legacy `steps` path drops such steps
  // and stays ok, and a project with only `test` configured must not look broken
  // because `build` was also requested. A dependency-driven skip still counts
  // against the run, since something upstream actually failed.
  return { workspace: options.workspace, ok: steps.every(step => step.ok || step.notConfigured === true), steps, startedAt, finishedAt: Date.now() };
}


/** Wait for close (not just error) so locks remain held until stdio is closed. */
function executeTaskProcess(options: ValidationOptions, step: ValidationStepName, maxBytes: number): Promise<{ status: ValidationStatus; output: string; exitCode?: number }> {
  return new Promise(resolve => {
    const child = spawn(packageManager(), ["run", step, "--if-present"], {
      cwd: options.workspace, detached: process.platform !== "win32", windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: process.env.CI ?? "1" },
    });
    let output = Buffer.alloc(0);
    let status: ValidationStatus | undefined;
    function append(chunk: Buffer | string): void {
      output = Buffer.concat([output, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      if (output.length > maxBytes) output = output.subarray(output.length - maxBytes);
    }
    function stop(reason: ValidationStatus): void {
      if (status) return;
      status = reason;
      // Kill the owned group including grandchildren before releasing resources.
      terminateProcessTree(child, "SIGKILL");
    }
    const onAbort = () => stop("cancelled");
    const timer = setTimeout(() => stop("timed_out"), options.timeoutMs ?? 120_000);
    child.stdout.on("data", append); child.stderr.on("data", append);
    child.on("error", error => { status ??= "failed"; append(error.message); });
    child.on("close", code => {
      clearTimeout(timer); options.signal?.removeEventListener("abort", onAbort);
      resolve({ status: status ?? (code === 0 ? "passed" : "failed"), output: output.toString("utf8"), exitCode: code ?? undefined });
    });
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
  });
}
