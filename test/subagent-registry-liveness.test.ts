import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { SubagentTaskRegistry, type SubagentTaskRecord } from "../src/subagent/task-registry.ts";

function runningRecord(workerPid: number): SubagentTaskRecord {
  const now = new Date().toISOString();
  return {
    taskId: `sub_${randomUUID()}`,
    ownerSessionId: "session-a",
    task: "long job",
    args: { task: "long job" },
    status: "running",
    runInBackground: true,
    workerPid,
    createdAt: now,
    startedAt: now,
    killed: false,
    blockWaited: false,
    completionConsumed: false,
    wakeDelivered: false,
  };
}

describe("sub-agent registry worker liveness", () => {
  let workspace: string;
  let storageRoot: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "mini-agent-registry-liveness-"));
    storageRoot = join(workspace, ".subagent-tasks");
    await mkdir(storageRoot, { recursive: true });
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it("marks a running task interrupted when its worker dies after the record was first read", async () => {
    const worker = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    try {
      assert.ok(worker.pid, "worker process must start");
      const record = runningRecord(worker.pid);
      await writeFile(join(storageRoot, `${record.taskId}.json`), JSON.stringify(record), "utf8");

      const registry = new SubagentTaskRegistry(workspace);
      const first = await registry.list("session-a");
      assert.equal(first[0]?.status, "running", "a live worker keeps the task running");

      const exited = new Promise<void>((resolve) => worker.once("exit", () => resolve()));
      worker.kill("SIGKILL");
      await exited;

      // The record file is unchanged, so a stat cache must not hide the dead worker.
      const second = await registry.list("session-a");
      assert.equal(second[0]?.status, "interrupted", "a crashed worker must be detected on a later scan");
    } finally {
      worker.kill("SIGKILL");
    }
  });
});
