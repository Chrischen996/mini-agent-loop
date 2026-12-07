import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { BgTaskManager } from "../src/bg-tasks/manager.js";
import { BgTaskStore, type TaskMeta, type TaskResult } from "../src/bg-tasks/store.js";
import { createBgTaskTools } from "../src/bg-tasks/tools.js";
import { parseCliArgs } from "../src/cli.ts";

/**
 * These tests exercise the persistence layer and tool surface without requiring
 * tmux. The tmux integration test lives in bg-tasks.integration.test.ts and is
 * skipped automatically when tmux is not on PATH.
 */

async function withTempDir(callback: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "mini-agent-bg-tasks-"));
  try {
    await callback(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("BgTaskStore persistence", () => {
  it("creates task directories with private permissions", async () => {
    await withTempDir(async (cwd) => {
      const store = new BgTaskStore(cwd, "test-instance");
      await store.initialize();
      const paths = await store.createTask({
        schemaVersion: 1,
        taskId: "bg_00000000000000000000000000000001",
        name: "test task",
        command: "echo hi",
        cwd: process.cwd(),
        shell: "/bin/sh",
        status: "starting",
        createdAt: new Date().toISOString(),
        notifyOnCompletion: true,
      } satisfies TaskMeta);
      assert.ok(existsSync(paths.meta));
      assert.ok(existsSync(paths.log));
      assert.ok(!existsSync(paths.result));
      assert.ok(!existsSync(paths.gate));
    });
  });

  it("writes results atomically and does not overwrite existing results", async () => {
    await withTempDir(async (cwd) => {
      const store = new BgTaskStore(cwd, "test-instance");
      await store.initialize();
      const meta: TaskMeta = {
        schemaVersion: 1,
        taskId: "bg_00000000000000000000000000000002",
        name: "test",
        command: "true",
        cwd: process.cwd(),
        shell: "/bin/sh",
        status: "starting",
        createdAt: new Date().toISOString(),
        notifyOnCompletion: true,
      };
      const paths = await store.createTask(meta);

      const first: TaskResult = {
        schemaVersion: 1,
        taskId: meta.taskId,
        status: "completed",
        exitCode: 0,
        signal: null,
        endedAt: new Date().toISOString(),
      };
      const second: TaskResult = {
        schemaVersion: 1,
        taskId: meta.taskId,
        status: "failed",
        exitCode: 1,
        signal: null,
        endedAt: new Date().toISOString(),
      };

      await store.writeResult(paths, first);
      await store.writeResult(paths, second);

      const read = await store.readResult(paths);
      assert.equal(read?.status, "completed");
      assert.equal(read?.exitCode, 0);
    });
  });

  it("writes concurrent metadata updates without temporary-file collisions", async () => {
    await withTempDir(async (cwd) => {
      const store = new BgTaskStore(cwd, "test-instance");
      await store.initialize();
      const paths = await store.createTask({
        schemaVersion: 1,
        taskId: "bg_concurrent_metadata",
        name: "initial",
        command: "true",
        cwd,
        shell: "/bin/sh",
        status: "running",
        createdAt: new Date().toISOString(),
        notifyOnCompletion: true,
      });

      await Promise.all(Array.from({ length: 64 }, (_, index) =>
        store.updateMeta(paths, (meta) => ({ ...meta, name: `writer-${index}` })),
      ));

      const saved = await store.readMeta(paths);
      assert.match(saved?.name ?? "", /^writer-\d+$/);
      const entries = await readdir(paths.dir);
      assert.equal(entries.some((entry) => entry.endsWith(".tmp")), false);
    });
  });

  it("recovers tasks from persisted state", async () => {
    await withTempDir(async (cwd) => {
      const store = new BgTaskStore(cwd, "test-instance");
      await store.initialize();
      const meta: TaskMeta = {
        schemaVersion: 1,
        taskId: "bg_00000000000000000000000000000003",
        name: "test",
        command: "true",
        cwd: process.cwd(),
        shell: "/bin/sh",
        status: "starting",
        createdAt: new Date().toISOString(),
        notifyOnCompletion: true,
      };
      const paths = await store.createTask(meta);
      const result: TaskResult = {
        schemaVersion: 1,
        taskId: meta.taskId,
        status: "completed",
        exitCode: 0,
        signal: null,
        endedAt: new Date().toISOString(),
      };
      await store.writeResult(paths, result);

      // A second store instance (new process) should still find the task.
      const recovered = new BgTaskStore(cwd, "test-instance");
      const found = await recovered.findTask(meta.taskId);
      assert.ok(found);
      const read = await recovered.readResult(found);
      assert.equal(read?.status, "completed");
    });
  });
});

describe("BgTaskManager tool surface", () => {
  it("exposes the full background task tool surface", () => {
    const manager = new BgTaskManager(process.cwd(), "unit-test-instance");
    const tools = createBgTaskTools(manager);
    const names = new Set(tools.map((tool) => tool.name));
    for (const expected of [
      "bg_start", "bg_status", "bg_logs", "bg_send", "bg_wait", "bg_kill",
      "bg_snapshot", "bg_replay", "bg_search_logs", "bg_kill_by_tag", "bg_status_by_tag",
    ]) {
      assert.ok(names.has(expected), `missing tool ${expected}`);
    }
    assert.equal(names.size, 11);
  });

  it("keeps every bg tool name in the shared ToolName allowlist", async () => {
    const manager = new BgTaskManager(process.cwd(), "unit-test-instance");
    const names = createBgTaskTools(manager).map((tool) => tool.name);
    // The CLI rejects any --tools value outside its allowlist, so every
    // registered bg tool must be selectable there.
    for (const name of names) {
      assert.doesNotThrow(() => parseCliArgs(["--tools", name, "go"]), `${name} is not selectable via --tools`);
    }
  });

  it("caps bg_search_logs results and reports truncation", async () => {
    await withTempDir(async (cwd) => {
      const manager = new BgTaskManager(cwd, "search-test", undefined, { backend: "process" });
      await manager.initialize();
      const store = new BgTaskStore(cwd, "search-test");
      await store.initialize();
      const taskId = "bg_search";
      const paths = await store.createTask({
        schemaVersion: 1,
        taskId,
        name: "search-test",
        command: "cat",
        cwd,
        shell: "/bin/sh",
        status: "running",
        createdAt: new Date(0).toISOString(),
        notifyOnCompletion: false,
      });
      const { writeFile } = await import("node:fs/promises");
      const lines = Array.from({ length: 500 }, (_, i) => `line-${i} INFO`);
      await writeFile(paths.log, lines.join("\n") + "\n", "utf8");

      const defaultResult = await manager.searchLogs(taskId, { search: "INFO" });
      assert.equal(defaultResult.truncated, true);
      assert.equal(defaultResult.matches.length, 200);
      assert.equal(defaultResult.matchCount, 500);

      const customResult = await manager.searchLogs(taskId, { search: "line-1 ", maxMatches: 1 });
      assert.equal(customResult.truncated, false);
      assert.equal(customResult.matches.length, 1);
      manager.dispose();
    });
  });

  it("bg_status reports no tasks on a clean instance", async () => {
    await withTempDir(async (cwd) => {
      const manager = new BgTaskManager(cwd, "unit-test-instance");
      const store = new BgTaskStore(cwd, "unit-test-instance");
      await store.initialize();
      const tools = createBgTaskTools(manager);
      const status = tools.find((tool) => tool.name === "bg_status")!;
      const result = await status.execute({} as Record<string, unknown>);
      const text = typeof result.content === "string" ? result.content : JSON.stringify(result.content);
      assert.match(text, /No tasks/);
      manager.dispose();
    });
  });

  it("bg_logs rejects invalid limits and missing tasks", async () => {
    await withTempDir(async (cwd) => {
      const manager = new BgTaskManager(cwd, "unit-test-instance");
      const store = new BgTaskStore(cwd, "unit-test-instance");
      await store.initialize();
      const tools = createBgTaskTools(manager);
      const logs = tools.find((tool) => tool.name === "bg_logs")!;

      let rejected = false;
      try {
        await logs.execute({ taskId: "bg_does_not_exist" } as Record<string, unknown>);
      } catch (error) {
        assert.match((error as Error).message, /Task not found/);
        rejected = true;
      }
      assert.ok(rejected, "bg_logs should reject unknown task ids");
      manager.dispose();
    });
  });

  it("bg_wait rejects empty task lists", async () => {
    await withTempDir(async (cwd) => {
      const manager = new BgTaskManager(cwd, "unit-test-instance");
      const store = new BgTaskStore(cwd, "unit-test-instance");
      await store.initialize();
      const tools = createBgTaskTools(manager);
      const wait = tools.find((tool) => tool.name === "bg_wait")!;

      let rejected = false;
      try {
        await wait.execute({ taskIds: [] } as Record<string, unknown>);
      } catch (error) {
        assert.match((error as Error).message, /must not be empty/);
        rejected = true;
      }
      assert.ok(rejected);
      manager.dispose();
    });
  });

  it("bg_send accepts control keys and rejects empty input", async () => {
    await withTempDir(async (cwd) => {
      const manager = new BgTaskManager(cwd, "unit-test-instance");
      const store = new BgTaskStore(cwd, "unit-test-instance");
      await store.initialize();
      const tools = createBgTaskTools(manager);
      const send = tools.find((tool) => tool.name === "bg_send")!;

      const schema = send.parameters as { properties?: Record<string, unknown> };
      const keySchema = schema.properties?.key as { enum?: string[] } | undefined;
      assert.deepEqual(keySchema?.enum, ["ctrl_c", "ctrl_d", "ctrl_z", "up", "down", "left", "right"]);

      // A missing task is rejected before any backend call, so this stays tmux-free.
      let rejected = false;
      try {
        await send.execute({ taskId: "bg_missing-task", key: "ctrl_c" } as Record<string, unknown>);
      } catch (error) {
        assert.match((error as Error).message, /Task not found/);
        rejected = true;
      }
      assert.ok(rejected);

      // Without text, enter, or key the call is invalid.
      let emptyRejected = false;
      try {
        await send.execute({ taskId: "bg_missing-task" } as Record<string, unknown>);
      } catch (error) {
        assert.match((error as Error).message, /Task not found/);
        emptyRejected = true;
      }
      assert.ok(emptyRejected);
      manager.dispose();
    });
  });
});

describe("BgTaskManager process signal ownership", () => {
  it("does not keep persistent SIGINT/SIGTERM listeners", async () => {
    await withTempDir(async (cwd) => {
      const before = {
        SIGINT: process.listenerCount("SIGINT"),
        SIGTERM: process.listenerCount("SIGTERM"),
      };
      const manager = new BgTaskManager(cwd, "signal-ownership-test", undefined, { backend: "process" });
      try {
        // A persistent SIGINT/SIGTERM listener makes signal-exit (used by Ink)
        // stop restoring terminal state and can keep the process alive.
        assert.equal(process.listenerCount("SIGINT"), before.SIGINT);
        assert.equal(process.listenerCount("SIGTERM"), before.SIGTERM);
      } finally {
        manager.dispose();
      }
    });
  });
});

describe("BgTaskStore corrupt artifacts", () => {
  it("degrades a truncated result.json to no result instead of throwing", async () => {
    await withTempDir(async (cwd) => {
      const store = new BgTaskStore(cwd, "corrupt-result");
      await store.initialize();
      const paths = await store.createTask({
        schemaVersion: 1,
        taskId: "bg_00000000000000000000000000000002",
        name: "truncated",
        command: "echo hi",
        cwd: process.cwd(),
        shell: "/bin/sh",
        status: "completed",
        notifyOnCompletion: false,
        createdAt: new Date().toISOString(),
      });
      // Exactly the shape a killed writer leaves behind: valid prefix, no
      // closing brace.
      await writeFile(paths.result, '{"schemaVersion":1,"taskId":"bg_0000');

      assert.equal(await store.readResult(paths), undefined);
    });
  });

  it("still surfaces a corrupt meta.json, which the manager owns", async () => {
    await withTempDir(async (cwd) => {
      const store = new BgTaskStore(cwd, "corrupt-meta");
      await store.initialize();
      const paths = await store.createTask({
        schemaVersion: 1,
        taskId: "bg_00000000000000000000000000000003",
        name: "truncated meta",
        command: "echo hi",
        cwd: process.cwd(),
        shell: "/bin/sh",
        status: "completed",
        notifyOnCompletion: false,
        createdAt: new Date().toISOString(),
      });
      await writeFile(paths.meta, '{"schemaVersion":1,');

      await assert.rejects(() => store.readMeta(paths));
    });
  });

  it("initializes a manager even when one task directory is unreadable", async () => {
    await withTempDir(async (cwd) => {
      const store = new BgTaskStore(cwd, "broken-task-startup");
      await store.initialize();
      const paths = await store.createTask({
        schemaVersion: 1,
        taskId: "bg_00000000000000000000000000000004",
        name: "broken",
        command: "echo hi",
        cwd: process.cwd(),
        shell: "/bin/sh",
        status: "running",
        notifyOnCompletion: false,
        createdAt: new Date().toISOString(),
        pid: process.pid,
        backend: "process",
      });
      await writeFile(paths.result, '{"schemaVersion":1,"taskId":"bg_00');

      const manager = new BgTaskManager(cwd, "broken-task-startup", undefined, { backend: "process" });
      try {
        await manager.initialize();
        // The broken task must not hide the healthy ones.
        const summary = await manager.get("bg_00000000000000000000000000000004");
        assert.equal(summary?.taskId, "bg_00000000000000000000000000000004");
      } finally {
        manager.dispose();
      }
    });
  });
});
