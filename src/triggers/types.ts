/**
 * Trigger subsystem types.
 *
 * A trigger is a *declarative* description of something that should wake the
 * agent without a human typing a prompt: a cron schedule, a fixed interval, a
 * workspace file change, or an inbound webhook. Triggers never execute tools
 * themselves — they emit a `TriggerEvent` carrying the prompt, and the session
 * layer decides how to turn that into a turn.
 */

export type TriggerKind = "cron" | "interval" | "file-watch" | "webhook";

/** Persisted definition. One JSON file per trigger under the data root. */
export type TriggerDefinition = {
  id: string;
  kind: TriggerKind;
  name: string;
  /** Prompt handed to the agent when the trigger fires. */
  prompt: string;
  /** Workspace-relative cwd override; must resolve inside the workspace. */
  cwd?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastFiredAt?: string;
  fireCount: number;
  /** `cron` only: standard 5-field expression. */
  cron?: string;
  /** `interval` only: seconds between fires. */
  intervalSeconds?: number;
  /** `file-watch` only: workspace-relative file or directory to watch. */
  watchPath?: string;
  /** `file-watch` only: recursive watch (default true for directories). */
  recursive?: boolean;
  /** `webhook` only: opaque token the caller must present. */
  webhookToken?: string;
  /** Session that created the trigger, when known. */
  ownerSessionId?: string;
};

export type TriggerEvent = {
  triggerId: string;
  kind: TriggerKind;
  name: string;
  prompt: string;
  cwd?: string;
  firedAt: string;
  /** Session that owns the trigger, when one registered it. */
  ownerSessionId?: string;
  /** `webhook` payload, `file-watch` changed filename, or nothing. */
  payload?: Record<string, unknown>;
};

/** Public view of a trigger: never leaks the webhook token. */
export type TriggerSummary = Omit<TriggerDefinition, "webhookToken"> & {
  /** True when a token is configured, without exposing its value. */
  hasWebhookToken?: boolean;
};

export type CreateTriggerInput = {
  kind: TriggerKind;
  name?: string;
  prompt: string;
  cwd?: string;
  cron?: string;
  intervalSeconds?: number;
  watchPath?: string;
  recursive?: boolean;
  ownerSessionId?: string;
};

export function toTriggerSummary(definition: TriggerDefinition): TriggerSummary {
  const { webhookToken, ...rest } = definition;
  return webhookToken ? { ...rest, hasWebhookToken: true } : rest;
}
