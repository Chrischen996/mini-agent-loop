import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TriggerManager } from "../src/triggers/manager.ts";
import { createTriggerTools } from "../src/triggers/tools.ts";
import type { TriggerEvent } from "../src/triggers/types.ts";

let root: string;
let manager: TriggerManager;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mini-agent-triggers-"));
  manager = new TriggerManager(root);
  await manager.initialize();
});

afterEach(async () => {
  manager.dispose();
  await rm(root, { recursive: true, force: true });
});

describe("TriggerManager definitions", () => {
  it("creates, lists, and removes a cron trigger", async () => {
    const created = await manager.create({ kind: "cron", cron: "0 9 * * *", prompt: "morning report" });
    assert.equal(created.kind, "cron");
    assert.equal(created.enabled, true);
    assert.equal(created.fireCount, 0);

    assert.equal(manager.list().length, 1);
    assert.equal(manager.get(created.id)?.prompt, "morning report");

    assert.equal(await manager.remove(created.id), true);
    assert.equal(manager.list().length, 0);
  });

  it("persists definitions across a new manager instance", async () => {
    const created = await manager.create({ kind: "interval", intervalSeconds: 60, prompt: "tick" });
    manager.dispose();

    const reopened = new TriggerManager(root);
    await reopened.initialize();
    try {
      assert.equal(reopened.list().length, 1);
      assert.equal(reopened.get(created.id)?.intervalSeconds, 60);
    } finally {
      reopened.dispose();
    }
  });

  it("rejects an interval below the minimum", async () => {
    await assert.rejects(
      () => manager.create({ kind: "interval", intervalSeconds: 1, prompt: "too fast" }),
      /intervalSeconds/,
    );
  });

  it("rejects an empty prompt", async () => {
    await assert.rejects(
      () => manager.create({ kind: "cron", cron: "0 9 * * *", prompt: "   " }),
      /prompt is required/,
    );
  });

  it("rejects a cron expression that never fires", async () => {
    await assert.rejects(
      () => manager.create({ kind: "cron", cron: "0 0 31 2 *", prompt: "never" }),
      /never fires/,
    );
  });

  it("rejects a watch path outside the workspace", async () => {
    await assert.rejects(
      () => manager.create({ kind: "file-watch", watchPath: "../../etc", prompt: "nope" }),
      /escapes workspace/,
    );
  });

  it("rejects a watch path that does not exist", async () => {
    await assert.rejects(
      () => manager.create({ kind: "file-watch", watchPath: "missing.txt", prompt: "nope" }),
      /Path not found|does not exist/,
    );
  });

  it("toggles enabled state", async () => {
    const created = await manager.create({ kind: "interval", intervalSeconds: 30, prompt: "tick" });
    const paused = await manager.setEnabled(created.id, false);
    assert.equal(paused.enabled, false);
    const resumed = await manager.setEnabled(created.id, true);
    assert.equal(resumed.enabled, true);
  });
});

describe("TriggerManager firing", () => {
  it("emits a trigger event and records the fire", async () => {
    const created = await manager.create({ kind: "interval", intervalSeconds: 300, prompt: "check the build" });
    const events: TriggerEvent[] = [];
    manager.on("trigger", (event: TriggerEvent) => events.push(event));

    const fired = await manager.fireNow(created.id);
    assert.equal(fired.triggerId, created.id);
    assert.equal(fired.prompt, "check the build");
    assert.equal(events.length, 1);
    assert.equal(manager.get(created.id)?.fireCount, 1);
    assert.ok(manager.get(created.id)?.lastFiredAt);
  });

  it("refuses to fire a disabled trigger", async () => {
    const created = await manager.create({ kind: "interval", intervalSeconds: 300, prompt: "check" });
    await manager.setEnabled(created.id, false);
    await assert.rejects(() => manager.fireNow(created.id), /disabled/);
  });

  it("requires the exact webhook token", async () => {
    const created = await manager.create({ kind: "webhook", prompt: "deploy finished" });
    const token = manager.webhookToken(created.id);
    assert.ok(token);

    await assert.rejects(() => manager.fireWebhook(created.id, "wrong"), /token rejected/);
    const event = await manager.fireWebhook(created.id, token!, { sha: "abc123" });
    assert.equal(event.kind, "webhook");
    assert.deepEqual(event.payload, { sha: "abc123" });
  });

  it("does not expose the webhook token in summaries", async () => {
    const created = await manager.create({ kind: "webhook", prompt: "hook" });
    assert.equal(created.hasWebhookToken, true);
    assert.equal((created as Record<string, unknown>).webhookToken, undefined);
    assert.equal(JSON.stringify(manager.list()).includes(manager.webhookToken(created.id)!), false);
  });

  it("carries the owning session on the event", async () => {
    const created = await manager.create({
      kind: "interval",
      intervalSeconds: 300,
      prompt: "owned",
      ownerSessionId: "session-1",
    });
    const event = await manager.fireNow(created.id);
    assert.equal(event.ownerSessionId, "session-1");
  });
});

describe("trigger tools", () => {
  const tools = () => createTriggerTools(manager);
  const find = (name: string) => tools().find((tool) => tool.name === name)!;

  it("creates a trigger through the tool surface", async () => {
    const result = await find("trigger_create").execute(
      { kind: "cron", cron: "0 9 * * *", prompt: "daily" },
      undefined,
      { sessionId: "s1" },
    );
    assert.equal(result.isError, undefined);
    assert.match(String(result.content), /Created trigger trg_/);
    assert.equal(manager.list()[0]?.ownerSessionId, "s1");
  });

  it("lists and formats triggers", async () => {
    await manager.create({ kind: "interval", intervalSeconds: 60, prompt: "tick" });
    const result = await find("trigger_list").execute({});
    assert.match(String(result.content), /interval/);
    assert.match(String(result.content), /every=60s/);
  });

  it("reports an empty list clearly", async () => {
    const result = await find("trigger_list").execute({});
    assert.equal(String(result.content), "No triggers registered.");
  });

  it("pauses and resumes through the tool", async () => {
    const created = await manager.create({ kind: "interval", intervalSeconds: 60, prompt: "tick" });
    const paused = await find("trigger_pause").execute({ triggerId: created.id, enabled: false });
    assert.match(String(paused.content), /Paused/);
    assert.equal(manager.get(created.id)?.enabled, false);
  });

  it("reports a missing trigger on delete", async () => {
    const result = await find("trigger_delete").execute({ triggerId: "trg_missing" });
    assert.equal(result.isError, true);
  });

  it("fires through the tool", async () => {
    const created = await manager.create({ kind: "interval", intervalSeconds: 60, prompt: "tick" });
    const result = await find("trigger_run").execute({ triggerId: created.id });
    assert.match(String(result.content), /Fired/);
  });
});
