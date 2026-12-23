import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { TriggerManager } from "../src/triggers/manager.ts";
import { registerTriggerRoutes } from "../src/server/routes/triggers.ts";
import type { TriggerEvent } from "../src/triggers/types.ts";

let root: string;
let manager: TriggerManager;
let server: Server;
let baseUrl: string;
let fired: TriggerEvent[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mini-agent-trigger-routes-"));
  manager = new TriggerManager(root);
  await manager.initialize();
  fired = [];

  const app = express();
  app.use(express.json());
  registerTriggerRoutes(app, {
    getManager: () => manager,
    resolveWorkspace: () => ({ ok: true, root }),
    onTrigger: (event) => {
      fired.push(event);
    },
  });
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  manager.dispose();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("trigger routes", () => {
  it("lists an empty set", async () => {
    const response = await fetch(`${baseUrl}/api/triggers`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { triggers: [] });
  });

  it("creates a cron trigger", async () => {
    const response = await post("/api/triggers", { kind: "cron", cron: "0 9 * * *", prompt: "daily" });
    assert.equal(response.status, 201);
    const body = await response.json() as { trigger: { id: string; kind: string } };
    assert.equal(body.trigger.kind, "cron");
    assert.equal(manager.list().length, 1);
  });

  it("rejects an unknown kind", async () => {
    const response = await post("/api/triggers", { kind: "nope", prompt: "x" });
    assert.equal(response.status, 400);
  });

  it("rejects a missing prompt", async () => {
    const response = await post("/api/triggers", { kind: "cron", cron: "0 9 * * *" });
    assert.equal(response.status, 400);
  });

  it("returns the webhook token exactly once at creation", async () => {
    const response = await post("/api/triggers", { kind: "webhook", prompt: "hook" });
    assert.equal(response.status, 201);
    const body = await response.json() as { trigger: { id: string }; webhookToken: string };
    assert.ok(body.webhookToken);

    // A subsequent list must not repeat it.
    const list = await fetch(`${baseUrl}/api/triggers`);
    const listBody = await list.text();
    assert.equal(listBody.includes(body.webhookToken), false);
  });

  it("rejects a fire without a token", async () => {
    const created = await post("/api/triggers", { kind: "webhook", prompt: "hook" });
    const { trigger } = await created.json() as { trigger: { id: string } };
    const response = await post(`/api/triggers/${trigger.id}/fire`, {});
    assert.equal(response.status, 401);
  });

  it("rejects a fire with the wrong token", async () => {
    const created = await post("/api/triggers", { kind: "webhook", prompt: "hook" });
    const { trigger } = await created.json() as { trigger: { id: string } };
    const response = await post(`/api/triggers/${trigger.id}/fire`, {}, { "x-trigger-token": "wrong" });
    assert.equal(response.status, 401);
  });

  it("fires with the correct token and notifies the session layer", async () => {
    const created = await post("/api/triggers", { kind: "webhook", prompt: "deploy done" });
    const { trigger, webhookToken } = await created.json() as { trigger: { id: string }; webhookToken: string };
    const response = await post(
      `/api/triggers/${trigger.id}/fire`,
      { payload: { sha: "abc" } },
      { "x-trigger-token": webhookToken },
    );
    assert.equal(response.status, 200);
    assert.equal(fired.length, 1);
    assert.equal(fired[0]?.prompt, "deploy done");
    assert.deepEqual(fired[0]?.payload, { sha: "abc" });
  });

  it("pauses and resumes", async () => {
    const created = await post("/api/triggers", { kind: "interval", intervalSeconds: 60, prompt: "tick" });
    const { trigger } = await created.json() as { trigger: { id: string } };
    const paused = await post(`/api/triggers/${trigger.id}/pause`, { enabled: false });
    assert.equal(paused.status, 200);
    assert.equal(manager.get(trigger.id)?.enabled, false);
    const resumed = await post(`/api/triggers/${trigger.id}/pause`, { enabled: true });
    assert.equal(resumed.status, 200);
    assert.equal(manager.get(trigger.id)?.enabled, true);
  });

  it("deletes a trigger", async () => {
    const created = await post("/api/triggers", { kind: "interval", intervalSeconds: 60, prompt: "tick" });
    const { trigger } = await created.json() as { trigger: { id: string } };
    const removed = await fetch(`${baseUrl}/api/triggers/${trigger.id}`, { method: "DELETE" });
    assert.equal(removed.status, 204);
    assert.equal(manager.list().length, 0);
  });

  it("404s when deleting an unknown trigger", async () => {
    const removed = await fetch(`${baseUrl}/api/triggers/trg_missing`, { method: "DELETE" });
    assert.equal(removed.status, 404);
  });

  it("reports triggers disabled when no manager is available", async () => {
    const app = express();
    app.use(express.json());
    registerTriggerRoutes(app, {
      getManager: () => undefined,
      resolveWorkspace: () => ({ ok: true, root }),
      onTrigger: () => {},
    });
    const disabledServer = app.listen(0);
    await new Promise<void>((resolve) => disabledServer.once("listening", resolve));
    try {
      const port = (disabledServer.address() as AddressInfo).port;
      const response = await fetch(`http://127.0.0.1:${port}/api/triggers`);
      assert.equal(response.status, 400);
      const body = await response.json() as { error: string };
      assert.match(body.error, /disabled/);
    } finally {
      await new Promise<void>((resolve) => disabledServer.close(() => resolve()));
    }
  });
});
