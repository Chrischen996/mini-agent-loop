/**
 * `/api/triggers/*` — trigger management and the inbound webhook endpoint.
 *
 * Security boundary: the management endpoints (list/create/pause/delete) are
 * normal API routes and inherit whatever protection the server deployment puts
 * in front of it. The webhook fire endpoint is the one route reachable by an
 * outside system, so it requires the per-trigger token in the
 * `x-trigger-token` header and returns 401 on any mismatch. A missing token is
 * never treated as "trusted".
 */

import type { Express } from "express";
import type { TriggerManager } from "../../triggers/manager.ts";
import type { TriggerEvent, TriggerKind } from "../../triggers/types.ts";
import { errorMessage } from "./types.ts";

export type TriggerRoutesContext = {
  /** Returns the manager for the request's workspace, or undefined when disabled. */
  getManager: (workspaceRoot: string) => TriggerManager | undefined;
  /** Resolves the workspace root for a request (query/body override or default). */
  resolveWorkspace: (raw: unknown) => { ok: true; root: string } | { ok: false; error: string };
  /** Called when a trigger fires so the session layer can start a turn. */
  onTrigger: (event: TriggerEvent, workspaceRoot: string) => void | Promise<void>;
};

const KINDS = new Set<TriggerKind>(["cron", "interval", "file-watch", "webhook"]);

export function registerTriggerRoutes(app: Express, context: TriggerRoutesContext): void {
  const { getManager, resolveWorkspace, onTrigger } = context;

  const managerFor = (request: { query: Record<string, unknown>; body?: Record<string, unknown> }) => {
    const raw = request.body?.workspace ?? request.query.workspace;
    const resolved = resolveWorkspace(raw);
    if (!resolved.ok) return { error: resolved.error } as const;
    const manager = getManager(resolved.root);
    if (!manager) return { error: "Triggers are disabled" } as const;
    return { manager, root: resolved.root } as const;
  };

  app.get("/api/triggers", (request, response) => {
    const found = managerFor(request);
    if ("error" in found) {
      response.status(400).json({ error: found.error });
      return;
    }
    response.json({ triggers: found.manager.list() });
  });

  app.post("/api/triggers", async (request, response) => {
    const found = managerFor(request);
    if ("error" in found) {
      response.status(400).json({ error: found.error });
      return;
    }
    const body = request.body ?? {};
    const kind = body.kind;
    if (typeof kind !== "string" || !KINDS.has(kind as TriggerKind)) {
      response.status(400).json({ error: "kind must be cron, interval, file-watch, or webhook" });
      return;
    }
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) {
      response.status(400).json({ error: "prompt is required" });
      return;
    }
    try {
      const summary = await found.manager.create({
        kind: kind as TriggerKind,
        prompt,
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.cron === "string" ? { cron: body.cron } : {}),
        ...(body.intervalSeconds !== undefined ? { intervalSeconds: Number(body.intervalSeconds) } : {}),
        ...(typeof body.watchPath === "string" ? { watchPath: body.watchPath } : {}),
        ...(body.recursive !== undefined ? { recursive: Boolean(body.recursive) } : {}),
        ...(typeof body.cwd === "string" ? { cwd: body.cwd } : {}),
        ...(typeof body.sessionId === "string" ? { ownerSessionId: body.sessionId } : {}),
      });
      // The webhook token is returned exactly once, at creation time.
      const token = summary.kind === "webhook" ? found.manager.webhookToken(summary.id) : undefined;
      response.status(201).json({ trigger: summary, ...(token ? { webhookToken: token } : {}) });
    } catch (error) {
      response.status(400).json({ error: errorMessage(error) });
    }
  });

  app.post("/api/triggers/:id/pause", async (request, response) => {
    const found = managerFor(request);
    if ("error" in found) {
      response.status(400).json({ error: found.error });
      return;
    }
    const enabled = request.body?.enabled !== false;
    try {
      response.json({ trigger: await found.manager.setEnabled(request.params.id, enabled) });
    } catch (error) {
      response.status(404).json({ error: errorMessage(error) });
    }
  });

  app.delete("/api/triggers/:id", async (request, response) => {
    const found = managerFor(request);
    if ("error" in found) {
      response.status(400).json({ error: found.error });
      return;
    }
    const removed = await found.manager.remove(request.params.id);
    if (!removed) {
      response.status(404).json({ error: "Trigger not found" });
      return;
    }
    response.status(204).end();
  });

  app.post("/api/triggers/:id/fire", async (request, response) => {
    const found = managerFor(request);
    if ("error" in found) {
      response.status(400).json({ error: found.error });
      return;
    }
    const token = request.header("x-trigger-token") ?? "";
    if (!token) {
      response.status(401).json({ error: "x-trigger-token header is required" });
      return;
    }
    try {
      const payload = request.body && typeof request.body === "object"
        ? (request.body.payload as Record<string, unknown> | undefined)
        : undefined;
      const event = await found.manager.fireWebhook(request.params.id, token, payload);
      await onTrigger(event, found.root);
      response.json({ fired: true, event });
    } catch (error) {
      const message = errorMessage(error);
      const status = message.includes("token rejected") ? 401 : 400;
      response.status(status).json({ error: message });
    }
  });
}
