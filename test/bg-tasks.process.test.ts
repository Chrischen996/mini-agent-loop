import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { BgTaskManager } from "../src/bg-tasks/manager.js";

async function withTempDir(callback: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "mini-agent-bg-process-"));
  try {
    await callback(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

type ManagerInternals = {
  checkTaskHealth(): Promise<void>;
  processCompletion(taskId: string): Promise<void>;
  pruneExpiredTasks(): Promise<void>;
  listTaskIds(): Promise<string[]>;
};

describe("process background-task backend", () => {
  it("runs, persists, logs, and recovers a detached task without tmux", async () => {
    await withTempDir(async (cwd) => {
      const first = new BgTaskManager(cwd, "process-test", undefined, { backend: "process" });
      await first.initialize();
      const started = await first.start({ command: "sleep 0.2; printf process-ok" });
      assert.equal(started.backend, "process");
      assert.ok(started.pid);
      first.dispose();

      const recovered = new BgTaskManager(cwd, "process-test", undefined, { backend: "process" });
      await recovered.initialize();
      const result = await recovered.wait([started.taskId], "all", 10);
      assert.equal(result.timedOut, false);
      assert.equal(result.completed[0]?.status, "completed");
      const logs = await recovered.logs(started.taskId);
      assert.match(logs.text, /process-ok/);
      recovered.dispose();
    });
  });

  it("terminates a running detached task", async () => {
    await withTempDir(async (cwd) => {
      const manager = new BgTaskManager(cwd, "process-kill-test", undefined, { backend: "process" });
      await manager.initialize();
      const started = await manager.start({ command: "sleep 30" });
      const stopped = await manager.terminate(started.taskId);
      assert.equal(stopped.status, "cancelled");
      manager.dispose();
    });
  });

  it("syncs settled status into meta and keeps the health check off settled tasks", async () => {
    await withTempDir(async (cwd) => {
      const manager = new BgTaskManager(cwd, "process-meta-test", undefined, { backend: "process" });
      await manager.initialize();
      const started = await manager.start({ command: "printf done" });
      const result = await manager.wait([started.taskId], "all", 10);
      assert.equal(result.completed[0]?.status, "completed");
      const internals = manager as unknown as ManagerInternals;
      await internals.processCompletion(started.taskId);
      const metaPath = manager.store.paths(started.taskId).meta;
      const meta = JSON.parse(await readFile(metaPath, "utf8")) as { status: string };
      assert.equal(meta.status, "completed");
      // The runner pid is dead by now; the health check must not relabel the
      // settled task as crashed.
      await internals.checkTaskHealth();
      const metaAfter = JSON.parse(await readFile(metaPath, "utf8")) as { status: string };
      assert.equal(metaAfter.status, "completed");
      manager.dispose();
    });
  });

  it("keeps settled tasks within the retention window", async () => {
    const previousRetention = process.env.MINI_AGENT_BG_RETENTION_MS;
    process.env.MINI_AGENT_BG_RETENTION_MS = String(60 * 60 * 1000);
    try {
      await withTempDir(async (cwd) => {
        const manager = new BgTaskManager(cwd, "retention-keep-test", undefined, { backend: "process" });
        await manager.initialize();
        const started = await manager.start({ command: "printf done" });
        await manager.wait([started.taskId], "all", 10);
        await (manager as unknown as ManagerInternals).pruneExpiredTasks();
        assert.ok(existsSync(manager.store.paths(started.taskId).dir), "freshly settled task must be kept");
        manager.dispose();
      });
    } finally {
      if (previousRetention === undefined) delete process.env.MINI_AGENT_BG_RETENTION_MS;
      else process.env.MINI_AGENT_BG_RETENTION_MS = previousRetention;
    }
  });

  it("prunes settled tasks past the retention window and keeps pending notifications", async () => {
    const previousRetention = process.env.MINI_AGENT_BG_RETENTION_MS;
    process.env.MINI_AGENT_BG_RETENTION_MS = "50";
    try {
      await withTempDir(async (cwd) => {
        const manager = new BgTaskManager(cwd, "retention-prune-test", undefined, { backend: "process" });
        await manager.initialize();
        // notifyOnCompletion defaults to true, but no subscriber exists, so the
        // result lands in pendingCompletionNotifications — the guard must keep
        // the directory until a session consumes it.
        const notified = await manager.start({ command: "printf done" });
        await manager.wait([notified.taskId], "all", 10);
        // A second task with notification disabled must be pruned once stale.
        const silent = await manager.start({ command: "printf done", notifyOnCompletion: false });
        await manager.wait([silent.taskId], "all", 10);
        // Fake age: rewrite endedAt to be older than the retention window.
        const silentPaths = manager.store.paths(silent.taskId);
        const resultPath = silentPaths.result;
        const result = JSON.parse(await readFile(resultPath, "utf8")) as { endedAt: string };
        result.endedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
        await writeFile(resultPath, `${JSON.stringify(result)}\n`);
        await (manager as unknown as ManagerInternals).pruneExpiredTasks();
        assert.ok(existsSync(manager.store.paths(notified.taskId).dir), "task with pending notification must be kept");
        assert.equal(existsSync(silentPaths.dir), false, "stale settled task without pending notification must be pruned");
        manager.dispose();
      });
    } finally {
      if (previousRetention === undefined) delete process.env.MINI_AGENT_BG_RETENTION_MS;
      else process.env.MINI_AGENT_BG_RETENTION_MS = previousRetention;
    }
  });

  it("never prunes a running task even when its directory is old", async () => {
    const previousRetention = process.env.MINI_AGENT_BG_RETENTION_MS;
    process.env.MINI_AGENT_BG_RETENTION_MS = "10";
    try {
      await withTempDir(async (cwd) => {
        const manager = new BgTaskManager(cwd, "retention-running-test", undefined, { backend: "process" });
        await manager.initialize();
        const started = await manager.start({ command: "sleep 30" });
        await (manager as unknown as ManagerInternals).pruneExpiredTasks();
        assert.ok(existsSync(manager.store.paths(started.taskId).dir), "running task must never be pruned");
        await manager.terminate(started.taskId);
        manager.dispose();
      });
    } finally {
      if (previousRetention === undefined) delete process.env.MINI_AGENT_BG_RETENTION_MS;
      else process.env.MINI_AGENT_BG_RETENTION_MS = previousRetention;
    }
  });

  it("caches task-id enumeration between sweeps and honors a short TTL for cross-session tasks", async () => {
    const previousCacheMs = process.env.MINI_AGENT_BG_LIST_CACHE_MS;
    process.env.MINI_AGENT_BG_LIST_CACHE_MS = "80";
    try {
      await withTempDir(async (cwd) => {
        const manager = new BgTaskManager(cwd, "list-cache-test", undefined, { backend: "process" });
        await manager.initialize();
        const started = await manager.start({ command: "printf done" });
        await manager.wait([started.taskId], "all", 10);
        const internals = manager as unknown as ManagerInternals;

        // First sweep populates the cache; subsequent calls within the TTL
        // must return the identical array without re-reading the directory.
        const first = await internals.listTaskIds();
        const second = await internals.listTaskIds();
        assert.equal(second, first, "cached sweep must return the same array identity");
        assert.ok(first.includes(started.taskId));

        // A task created outside this manager (simulated sibling session)
        // appears on disk but is invisible until the cache TTL expires.
        const store = manager.store;
        const foreignId = "bg_foreign00000000000000000000000000001";
        await store.createTask({
          schemaVersion: 1,
          taskId: foreignId,
          name: "foreign",
          command: "true",
          cwd,
          shell: "/bin/sh",
          status: "starting",
          createdAt: new Date().toISOString(),
          notifyOnCompletion: false,
          instanceId: "list-cache-test",
        });
        const stillCached = await internals.listTaskIds();
        assert.equal(stillCached, first, "within TTL the directory is not re-read");
        assert.ok(!stillCached.includes(foreignId));
        await new Promise((resolve) => setTimeout(resolve, 100));
        const refreshed = await internals.listTaskIds();
        assert.notEqual(refreshed, first, "after TTL the directory is re-read");
        assert.ok(refreshed.includes(foreignId), "cross-session task becomes visible after TTL");
        manager.dispose();
      });
    } finally {
      if (previousCacheMs === undefined) delete process.env.MINI_AGENT_BG_LIST_CACHE_MS;
      else process.env.MINI_AGENT_BG_LIST_CACHE_MS = previousCacheMs;
    }
  });

  it("removes stale tmp files at startup but keeps recent ones", async () => {
    await withTempDir(async (cwd) => {
      const instanceId = "process-cleanup-test";
      const taskId = "bg_cleanup00000000000000000000000000000001";
      const taskDir = path.join(cwd, ".bg-tasks", "instances", instanceId, taskId);
      await mkdir(taskDir, { recursive: true });
      await writeFile(path.join(taskDir, "meta.json"), "{}\n");
      const stale = path.join(taskDir, "meta.json.12345.1.tmp");
      await writeFile(stale, "{}\n");
      const old = new Date(Date.now() - 11 * 60 * 1000);
      await utimes(stale, old, old);
      const fresh = path.join(taskDir, "meta.json.12345.2.tmp");
      await writeFile(fresh, "{}\n");

      const manager = new BgTaskManager(cwd, instanceId, undefined, { backend: "process" });
      await manager.initialize();
      assert.equal(existsSync(stale), false, "stale tmp file should be removed");
      assert.equal(existsSync(fresh), true, "recent tmp file should be kept");
      manager.dispose();
    });
  });
});
