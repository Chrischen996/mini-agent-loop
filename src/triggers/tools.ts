/**
 * `trigger_*` tools — the model-facing surface of the trigger subsystem.
 *
 * Registration is opt-in (see `createTools({ triggers: true })`): a client that
 * cannot surface trigger state should not hand the model a way to schedule
 * unattended work. These tools only manage definitions; nothing here starts a
 * turn, which keeps "the model can schedule itself" and "the model can execute
 * without approval" as separate decisions.
 */

import type { JsonSchema, Tool } from "../tools/types.ts";
import type { TriggerManager } from "./manager.ts";
import type { TriggerKind } from "./types.ts";

const KINDS: readonly TriggerKind[] = ["cron", "interval", "file-watch", "webhook"];

function formatSummary(summary: ReturnType<TriggerManager["list"]>[number]): string {
  const state = summary.enabled ? "enabled" : "paused";
  const schedule = summary.kind === "cron"
    ? `cron=${summary.cron}`
    : summary.kind === "interval"
      ? `every=${summary.intervalSeconds}s`
      : summary.kind === "file-watch"
        ? `watch=${summary.watchPath}${summary.recursive ? " (recursive)" : ""}`
        : "webhook";
  const fired = summary.lastFiredAt ? ` last=${summary.lastFiredAt}` : "";
  return `${summary.id}  ${summary.kind.padEnd(10)} ${state.padEnd(8)} ${schedule}  fired=${summary.fireCount}${fired}  ${summary.name}`;
}

export function createTriggerTools(manager: TriggerManager): Tool[] {
  return [
    {
      name: "trigger_create",
      displayName: "Create Trigger",
      description:
        "Register an unattended trigger that wakes the agent later. Kinds: cron (5-field expression), interval (seconds), file-watch (workspace path), webhook (returns a token for POST /api/triggers/:id/fire). The trigger only enqueues a prompt; it never executes tools by itself.",
      source: { kind: "local" },
      annotations: { destructiveHint: false },
      capabilities: { writeWorkspace: true },
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: [...KINDS], description: "Trigger kind." },
          name: { type: "string", description: "Optional human label." },
          prompt: { type: "string", minLength: 1, maxLength: 20_000, description: "Prompt handed to the agent when the trigger fires." },
          cron: { type: "string", description: "5-field cron expression (cron kind only)." },
          intervalSeconds: { type: "integer", minimum: 5, maximum: 2_592_000, description: "Seconds between fires (interval kind only)." },
          watchPath: { type: "string", description: "Workspace-relative file or directory to watch (file-watch kind only)." },
          recursive: { type: "boolean", description: "Watch directories recursively (defaults to true for a directory)." },
          cwd: { type: "string", description: "Workspace-relative working directory for the fired turn." },
        },
        required: ["kind", "prompt"],
        additionalProperties: false,
      } as JsonSchema,
      execute: async (args, signal, execution) => {
        if (signal?.aborted) throw Object.assign(new Error("Operation aborted"), { name: "AbortError" });
        const summary = await manager.create({
          kind: String(args.kind) as TriggerKind,
          prompt: String(args.prompt ?? ""),
          ...(args.name !== undefined ? { name: String(args.name) } : {}),
          ...(args.cron !== undefined ? { cron: String(args.cron) } : {}),
          ...(args.intervalSeconds !== undefined ? { intervalSeconds: Number(args.intervalSeconds) } : {}),
          ...(args.watchPath !== undefined ? { watchPath: String(args.watchPath) } : {}),
          ...(args.recursive !== undefined ? { recursive: Boolean(args.recursive) } : {}),
          ...(args.cwd !== undefined ? { cwd: String(args.cwd) } : {}),
          ownerSessionId: execution?.sessionId,
        });
        const tokenLine = summary.kind === "webhook"
          ? `\nWebhook URL: POST /api/triggers/${summary.id}/fire\nHeader: x-trigger-token: ${manager.webhookToken(summary.id) ?? "(unavailable)"}`
          : "";
        return { content: `Created trigger ${summary.id} (${summary.kind}).${tokenLine}\n${formatSummary(summary)}` };
      },
    },
    {
      name: "trigger_list",
      displayName: "List Triggers",
      description: "List registered triggers with their schedule, enabled state, and fire count.",
      source: { kind: "local" },
      annotations: { readOnlyHint: true, idempotentHint: true },
      parameters: { type: "object", properties: {}, additionalProperties: false } as JsonSchema,
      execute: async (_args, signal) => {
        if (signal?.aborted) throw Object.assign(new Error("Operation aborted"), { name: "AbortError" });
        const summaries = manager.list();
        return { content: summaries.length ? summaries.map(formatSummary).join("\n") : "No triggers registered." };
      },
    },
    {
      name: "trigger_pause",
      displayName: "Pause Trigger",
      description: "Enable or pause a trigger without deleting its definition.",
      source: { kind: "local" },
      capabilities: { writeWorkspace: true },
      parameters: {
        type: "object",
        properties: {
          triggerId: { type: "string" },
          enabled: { type: "boolean", description: "false pauses the trigger, true resumes it." },
        },
        required: ["triggerId", "enabled"],
        additionalProperties: false,
      } as JsonSchema,
      execute: async (args, signal) => {
        if (signal?.aborted) throw Object.assign(new Error("Operation aborted"), { name: "AbortError" });
        const summary = await manager.setEnabled(String(args.triggerId), Boolean(args.enabled));
        return { content: `${summary.enabled ? "Resumed" : "Paused"} ${summary.id}.\n${formatSummary(summary)}` };
      },
    },
    {
      name: "trigger_delete",
      displayName: "Delete Trigger",
      description: "Permanently remove a trigger definition.",
      source: { kind: "local" },
      annotations: { destructiveHint: true },
      capabilities: { writeWorkspace: true, destructive: true },
      parameters: {
        type: "object",
        properties: { triggerId: { type: "string" } },
        required: ["triggerId"],
        additionalProperties: false,
      } as JsonSchema,
      execute: async (args, signal) => {
        if (signal?.aborted) throw Object.assign(new Error("Operation aborted"), { name: "AbortError" });
        const id = String(args.triggerId);
        const removed = await manager.remove(id);
        return removed
          ? { content: `Deleted trigger ${id}.` }
          : { content: `Trigger not found: ${id}`, isError: true };
      },
    },
    {
      name: "trigger_run",
      displayName: "Run Trigger Now",
      description:
        "Fire a trigger immediately without waiting for its schedule. Useful to test a new trigger. The event is emitted; whether a turn starts depends on the client.",
      source: { kind: "local" },
      capabilities: { writeWorkspace: true },
      parameters: {
        type: "object",
        properties: { triggerId: { type: "string" } },
        required: ["triggerId"],
        additionalProperties: false,
      } as JsonSchema,
      execute: async (args, signal) => {
        if (signal?.aborted) throw Object.assign(new Error("Operation aborted"), { name: "AbortError" });
        const event = await manager.fireNow(String(args.triggerId));
        return { content: `Fired ${event.triggerId} (${event.kind}) at ${event.firedAt}.` };
      },
    },
  ];
}
