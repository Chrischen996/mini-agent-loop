import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { JobManager, JobStore } from "../src/orchestration/index.ts";

function deferred<T = void>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

class GatedRemoveJobStore extends JobStore {
  readonly removeStarted = deferred<void>();
  readonly allowRemove = deferred<void>();

  override async remove(id: string): Promise<void> {
    this.removeStarted.resolve();
    await this.allowRemove.promise;
    await super.remove(id);
  }
}

async function complete(manager: JobManager, id: string): Promise<void> {
  const finished = new Promise<void>((resolve) => {
    const unsubscribe = manager.onChange((job) => {
      if (job.id === id && job.status === "completed") {
        unsubscribe();
        resolve();
      }
    });
  });
  await manager.start(id, async () => "done");
  await finished;
}

async function waitFor(predicate: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  assert.fail("Timed out waiting for job retention to finish");
}

describe("orchestration job retention", () => {
  it("bounds terminal history by count in memory and on disk while keeping non-terminal jobs", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "orchestration-retention-count-"));
    try {
      const store = new JobStore(root);
      const manager = new JobManager(store, { maxTerminalJobs: 1, maxTerminalAgeMs: 60_000 });
      const queued = await manager.create({ sessionId: "session", task: "keep queued" });
      const active = await manager.create({ sessionId: "session", task: "keep active" });
      await manager.start(active.id, async () => new Promise(() => undefined));

      const first = await manager.create({ sessionId: "session", task: "old completed job" });
      await complete(manager, first.id);
      const latest = await manager.create({ sessionId: "session", task: "latest completed job" });
      await complete(manager, latest.id);
      // Pruning removes the persisted record before deleting the in-memory
      // entry. Wait for both sides so this assertion does not observe the
      // intentional gap between those two ordered cleanup steps.
      await waitFor(async () => manager.get(first.id) === undefined && (await store.get(first.id)) === undefined);

      assert.equal(manager.get(first.id), undefined);
      assert.equal(await store.get(first.id), undefined);
      assert.equal(manager.get(latest.id)?.status, "completed");
      assert.equal((await store.get(latest.id))?.status, "completed");
      assert.equal(manager.get(queued.id)?.status, "queued");
      assert.equal(manager.get(active.id)?.status, "running");
      assert.equal((await store.get(queued.id))?.status, "queued");
      assert.equal((await store.get(active.id))?.status, "running");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("prunes expired terminal jobs when restoring persisted history", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "orchestration-retention-age-"));
    try {
      const store = new JobStore(root);
      const setup = new JobManager(store, { maxTerminalJobs: 100, maxTerminalAgeMs: 60_000 });
      const expired = await setup.create({ sessionId: "session", task: "expired completed job" });
      await complete(setup, expired.id);
      const recent = await setup.create({ sessionId: "session", task: "recent completed job" });
      await complete(setup, recent.id);
      const queued = await setup.create({ sessionId: "session", task: "keep queued job" });

      const expiredRecord = await store.get(expired.id);
      assert.ok(expiredRecord);
      expiredRecord.completedAt = Date.now() - 10_000;
      expiredRecord.updatedAt = expiredRecord.completedAt;
      await store.save(expiredRecord);

      const restored = new JobManager(store, { maxTerminalJobs: 100, maxTerminalAgeMs: 1_000 });
      await restored.restore();

      assert.equal(restored.get(expired.id), undefined);
      assert.equal(await store.get(expired.id), undefined);
      assert.equal(restored.get(recent.id)?.status, "completed");
      assert.equal((await store.get(recent.id))?.status, "completed");
      assert.equal(restored.get(queued.id)?.status, "queued");
      assert.equal((await store.get(queued.id))?.status, "queued");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("serializes retry against a terminal prune already removing the job", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "orchestration-retention-retry-race-"));
    try {
      const store = new GatedRemoveJobStore(root);
      const manager = new JobManager(store, { maxTerminalJobs: 0 });
      const job = await manager.create({ sessionId: "session", task: "finished job" });

      await manager.start(job.id, async () => "done");
      await store.removeStarted.promise;

      const retry = manager.retry(job.id);
      store.allowRemove.resolve();

      await assert.rejects(retry, /Orchestration job not found/);
      assert.equal(manager.get(job.id), undefined);
      assert.equal(await store.get(job.id), undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

});
