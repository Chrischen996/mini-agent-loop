import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { SubagentTaskRegistry, type SubagentTaskRecord } from "../src/subagent/task-registry.ts";

function makeCompletedRecord(ownerSessionId: string, overrides: Partial<SubagentTaskRecord> = {}): SubagentTaskRecord {
  const now = new Date().toISOString();
  return {
    taskId: `sub_${randomUUID()}`,
    ownerSessionId,
    task: "background job",
    args: { task: "background job" },
    status: "completed",
    runInBackground: true,
    createdAt: now,
    startedAt: now,
    endedAt: now,
    result: "done",
    killed: false,
    blockWaited: false,
    completionConsumed: false,
    wakeDelivered: false,
    ...overrides,
  };
}

async function writeRecord(storageRoot: string, record: SubagentTaskRecord): Promise<void> {
  await writeFile(join(storageRoot, `${record.taskId}.json`), JSON.stringify(record), "utf8");
}

/** Counts real disk scans (not refresh calls) by wrapping the private scanDisk. */
function countScans(registry: SubagentTaskRegistry): () => number {
  const internal = registry as unknown as { scanDisk: () => Promise<void> };
  const original = internal.scanDisk.bind(registry);
  let calls = 0;
  internal.scanDisk = () => {
    calls += 1;
    return original();
  };
  return () => calls;
}

describe("sub-agent registry disk refresh", () => {
  let workspace: string;
  let storageRoot: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "mini-agent-registry-refresh-"));
    storageRoot = join(workspace, ".subagent-tasks");
    await mkdir(storageRoot, { recursive: true });
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it("notifies listeners once per scan instead of once per loaded record", async () => {
    for (let i = 0; i < 40; i++) await writeRecord(storageRoot, makeCompletedRecord("session-a"));
    const registry = new SubagentTaskRegistry(workspace);
    let notifications = 0;
    registry.onChange(() => {
      notifications += 1;
    });
    await registry.initialize();
    assert.equal(notifications, 1);
  });

  it("shares one scan across a burst of concurrent readers", async () => {
    for (let i = 0; i < 20; i++) await writeRecord(storageRoot, makeCompletedRecord("session-a"));
    const registry = new SubagentTaskRegistry(workspace);
    await registry.initialize();
    const scans = countScans(registry);
    const results = await Promise.all(
      Array.from({ length: 30 }, () => registry.pendingWakeups("session-a")),
    );
    assert.equal(results[0]?.length, 20);
    assert.ok(scans() <= 2, `expected at most 2 scans for 30 readers, got ${scans()}`);
  });

  it("lets a reader that arrives after a write see that write", async () => {
    const registry = new SubagentTaskRegistry(workspace);
    await registry.initialize();
    const inFlight = registry.list("session-a");
    const late = makeCompletedRecord("session-a");
    await writeRecord(storageRoot, late);
    const seen = await registry.list("session-a");
    await inFlight;
    assert.ok(seen.some((record) => record.taskId === late.taskId));
  });

  it("skips re-parsing unchanged files but still reads rewritten ones", async () => {
    const record = makeCompletedRecord("session-a", { result: "v1" });
    await writeRecord(storageRoot, record);
    const registry = new SubagentTaskRegistry(workspace);
    await registry.initialize();
    const scans = countScans(registry);
    await registry.list("session-a");
    await registry.list("session-a");
    await registry.list("session-a");
    assert.ok(scans() >= 3);
    // Content rewrite (different size) must be picked up.
    await writeRecord(storageRoot, { ...record, result: "v2-longer-result" });
    const seen = await registry.list("session-a");
    assert.equal(seen.find((r) => r.taskId === record.taskId)?.result, "v2-longer-result");
  });

  it("picks up records added after initialization without losing cached ones", async () => {
    const first = makeCompletedRecord("session-a");
    await writeRecord(storageRoot, first);
    const registry = new SubagentTaskRegistry(workspace);
    await registry.initialize();
    const second = makeCompletedRecord("session-a");
    await writeRecord(storageRoot, second);
    const seen = await registry.list("session-a");
    const ids = seen.map((r) => r.taskId);
    assert.ok(ids.includes(first.taskId), "cached record stays visible");
    assert.ok(ids.includes(second.taskId), "new record becomes visible");
  });

  it("still notifies when a later scan finds a changed record", async () => {
    const record = makeCompletedRecord("session-a", { runInBackground: false });
    await writeRecord(storageRoot, record);
    const registry = new SubagentTaskRegistry(workspace);
    await registry.initialize();
    let notifications = 0;
    registry.onChange(() => {
      notifications += 1;
    });
    await writeRecord(storageRoot, { ...record, runInBackground: true });
    const pending = await registry.pendingWakeups("session-a");
    assert.equal(pending.length, 1);
    assert.ok(notifications >= 1, "a changed record must notify listeners");
  });
});
