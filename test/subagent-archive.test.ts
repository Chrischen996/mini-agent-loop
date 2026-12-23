import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  archiveTerminalRecords,
  archiveMonth,
  listArchivedRecords,
  restoreArchivedTask,
} from "../src/subagent/archive.ts";
import { SubagentTaskRegistry, type SubagentTaskRecord } from "../src/subagent/task-registry.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

function record(overrides: Partial<SubagentTaskRecord> = {}): SubagentTaskRecord {
  const endedAt = new Date(Date.now() - 90 * DAY_MS).toISOString();
  return {
    taskId: `sub_${randomUUID()}`,
    ownerSessionId: "session-a",
    task: "old job",
    args: { task: "old job" },
    status: "completed",
    runInBackground: false,
    createdAt: endedAt,
    startedAt: endedAt,
    endedAt,
    result: "done",
    killed: false,
    blockWaited: false,
    completionConsumed: false,
    wakeDelivered: false,
    ...overrides,
  };
}

describe("sub-agent record archiving", () => {
  let workspace: string;
  let storageRoot: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "mini-agent-archive-"));
    storageRoot = join(workspace, ".subagent-tasks");
    await mkdir(storageRoot, { recursive: true });
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  async function write(target: SubagentTaskRecord): Promise<void> {
    await writeFile(join(storageRoot, `${target.taskId}.json`), JSON.stringify(target), "utf8");
  }

  async function liveFiles(): Promise<string[]> {
    return (await readdir(storageRoot)).filter((name) => name.endsWith(".json"));
  }

  it("archives terminal records past the threshold and keeps recent ones", async () => {
    const old = record();
    const recent = record({ endedAt: new Date().toISOString() });
    await write(old);
    await write(recent);

    const result = await archiveTerminalRecords(storageRoot, { olderThanDays: 30, dryRun: false });

    assert.deepEqual(result.archived.map((c) => c.taskId), [old.taskId]);
    assert.deepEqual(await liveFiles(), [`${recent.taskId}.json`]);
    const archived = await listArchivedRecords(storageRoot);
    assert.equal(archived.length, 1);
    assert.equal(archived[0]?.taskId, old.taskId);
    assert.equal(archived[0]?.month, archiveMonth(old.endedAt!));
  });

  it("defaults to a dry run that moves nothing", async () => {
    const old = record();
    await write(old);

    const result = await archiveTerminalRecords(storageRoot, { olderThanDays: 30 });

    assert.equal(result.dryRun, true);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.archived.length, 0);
    assert.deepEqual(await liveFiles(), [`${old.taskId}.json`]);
  });

  it("never archives live or restartable records, even when old", async () => {
    const running = record({ status: "running", endedAt: undefined });
    const queued = record({ status: "queued", endedAt: undefined });
    const interrupted = record({ status: "interrupted" });
    for (const target of [running, queued, interrupted]) await write(target);

    const result = await archiveTerminalRecords(storageRoot, { olderThanDays: 30, dryRun: false });

    assert.equal(result.archived.length, 0);
    assert.equal((await liveFiles()).length, 3);
    const reasons = result.skipped.map((s) => s.reason).join(" | ");
    assert.match(reasons, /not archivable/);
  });

  it("keeps a record whose background wake was never delivered", async () => {
    const pending = record({ runInBackground: true, wakeDelivered: false });
    await write(pending);

    const result = await archiveTerminalRecords(storageRoot, { olderThanDays: 30, dryRun: false });

    assert.equal(result.archived.length, 0);
    assert.match(result.skipped.map((s) => s.reason).join(" | "), /wake not delivered/);
    assert.equal((await liveFiles()).length, 1);
  });

  it("skips records with a missing or unparseable endedAt", async () => {
    const missing = record({ endedAt: undefined });
    const broken = record({ endedAt: "not-a-date" });
    await write(missing);
    await write(broken);

    const result = await archiveTerminalRecords(storageRoot, { olderThanDays: 30, dryRun: false });

    assert.equal(result.archived.length, 0);
    assert.equal(result.skipped.length, 2);
  });

  it("skips files locked by a live writer", async () => {
    const locked = record();
    await write(locked);
    await writeFile(join(storageRoot, `${locked.taskId}.json.lock`), "", "utf8");

    const result = await archiveTerminalRecords(storageRoot, { olderThanDays: 30, dryRun: false });

    assert.equal(result.archived.length, 0);
    assert.match(result.skipped.map((s) => s.reason).join(" | "), /locked/);
  });

  it("hides archived records from the registry and restores them on demand", async () => {
    const old = record();
    await write(old);
    const registry = new SubagentTaskRegistry(workspace);
    assert.equal((await registry.list("session-a")).length, 1);

    await archiveTerminalRecords(storageRoot, { olderThanDays: 30, dryRun: false });
    const fresh = new SubagentTaskRegistry(workspace);
    assert.equal((await fresh.list("session-a")).length, 0);

    const outcome = await restoreArchivedTask(storageRoot, old.taskId);
    assert.ok("restored" in outcome);
    const afterRestore = new SubagentTaskRegistry(workspace);
    assert.deepEqual((await afterRestore.list("session-a")).map((r) => r.taskId), [old.taskId]);
  });

  it("refuses to restore over an existing live record", async () => {
    const old = record();
    await write(old);
    await archiveTerminalRecords(storageRoot, { olderThanDays: 30, dryRun: false });
    await write(old);

    const outcome = await restoreArchivedTask(storageRoot, old.taskId);

    assert.ok("error" in outcome);
    assert.match(outcome.error, /already exists/);
  });

  it("keeps records whose worktree work is still pending", async () => {
    const pendingGc = record({ worktreePath: "/tmp/wt-a", worktreeBranch: "branch-a", worktreeMerged: true, worktreeReclaimed: false });
    const unmerged = record({ worktreePath: "/tmp/wt-b", worktreeBranch: "branch-b", worktreeMerged: false, worktreeReclaimed: true });
    const done = record({ worktreePath: "/tmp/wt-c", worktreeBranch: "branch-c", worktreeMerged: true, worktreeReclaimed: true });
    for (const target of [pendingGc, unmerged, done]) await write(target);

    const result = await archiveTerminalRecords(storageRoot, { olderThanDays: 30, dryRun: false });

    assert.deepEqual(result.archived.map((c) => c.taskId), [done.taskId]);
    assert.match(result.skipped.map((s) => s.reason).join(" | "), /worktree/);
  });

  it("buckets archived files by the endedAt month", async () => {
    const march = record({ endedAt: "2026-03-14T10:00:00.000Z" });
    const april = record({ endedAt: "2026-04-02T10:00:00.000Z" });
    await write(march);
    await write(april);

    const result = await archiveTerminalRecords(storageRoot, {
      olderThanDays: 30,
      dryRun: false,
      now: new Date("2026-06-01T00:00:00.000Z"),
    });

    assert.equal(result.archived.length, 2);
    assert.deepEqual((await listArchivedRecords(storageRoot, "2026-03")).map((r) => r.taskId), [march.taskId]);
    assert.deepEqual((await listArchivedRecords(storageRoot, "2026-04")).map((r) => r.taskId), [april.taskId]);
  });
});
