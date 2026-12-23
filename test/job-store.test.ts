import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { JobStore } from "../src/orchestration/job-store.ts";

describe("JobStore diagnostics", () => {
  it("treats a missing store directory and job as empty", async () => {
    const root = path.join(await mkdtemp(path.join(tmpdir(), "job-store-")), "missing");
    try {
      const store = new JobStore(root);
      assert.equal(await store.get("absent"), undefined);
      assert.deepEqual(await store.list(), []);
    } finally {
      await rm(path.dirname(root), { recursive: true, force: true });
    }
  });

  it("reports malformed job JSON without echoing record contents", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "job-store-invalid-"));
    const privateMarker = "private prompt excerpt";
    try {
      await writeFile(path.join(root, "broken.json"), `{ "id": "broken", "task": "${privateMarker}", !!! }`, "utf8");
      const store = new JobStore(root);
      await assert.rejects(store.get("broken"), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /invalid JSON for job broken/);
        assert.equal(error.message.includes(privateMarker), false);
        return true;
      });
      assert.deepEqual(await store.list(), []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("skips malformed record shapes while restoring valid jobs", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "job-store-shape-"));
    const privateMarker = "private prompt excerpt";
    const warnings: string[] = [];
    const originalWarn = console.warn;
    try {
      await writeFile(path.join(root, "bad-shape.json"), JSON.stringify({
        id: "bad-shape",
        sessionId: "session",
        kind: "unknown",
        task: privateMarker,
        status: "queued",
        createdAt: 1,
        updatedAt: 1,
        events: [],
      }), "utf8");
      await writeFile(path.join(root, "broken.json"), `{ "task": "${privateMarker}", !!! }`, "utf8");
      await writeFile(path.join(root, "valid-job.json"), JSON.stringify({
        id: "valid-job",
        sessionId: "session",
        kind: "agent_turn",
        task: "valid task",
        status: "queued",
        createdAt: 1,
        updatedAt: 1,
        events: [{ type: "queued", at: 1 }],
      }), "utf8");
      console.warn = (message?: unknown) => warnings.push(String(message));
      const jobs = await new JobStore(root).list();
      assert.deepEqual(jobs.map((job) => job.id), ["valid-job"]);
      assert.equal(warnings.length, 2);
      assert.ok(warnings.every((message) => message === "JobStore skipped malformed persisted job record"));
      assert.equal(warnings.join(" ").includes(privateMarker), false);
    } finally {
      console.warn = originalWarn;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports filesystem errors instead of treating them as an empty store", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "job-store-not-dir-"));
    const file = path.join(root, "not-a-directory");
    try {
      await writeFile(file, "storage sentinel", "utf8");
      await assert.rejects(new JobStore(file).list(), /JobStore could not list job <all>/);
      await assert.rejects(new JobStore(file).get("job-1"), /JobStore could not read job job-1/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects job ids that could escape the storage directory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "job-store-id-"));
    try {
      const store = new JobStore(path.join(root, "jobs"));
      await assert.rejects(store.get("../../outside"), /job id must contain only/);
      await assert.rejects(store.remove("../outside"), /job id must contain only/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
