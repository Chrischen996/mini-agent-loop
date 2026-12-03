import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { getDataRoot } from "../session-store.ts";
import type { Tool, ToolResult } from "./types.ts";

export type ReadSpillArgs = {
  spillId: string;
  offset?: number;
  limit?: number;
};

const SPILL_ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;
const DEFAULT_MAX_LINES = 2000;

/**
 * Spill files are only useful while the conversation that produced them can
 * still page them back in, so anything older than this window is removed.
 * Generous by design: a resumed session may reference a spill written days
 * earlier. Override with MINI_AGENT_SPILL_RETENTION_MS.
 */
const DEFAULT_SPILL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Opportunistic pruning runs at most this often per process. */
const SPILL_PRUNE_INTERVAL_MS = 60_000;

let lastSpillPruneAt = 0;

function spillRoot(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(getDataRoot(env), "spills");
}

export function spillFilePath(spillId: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!SPILL_ID_PATTERN.test(spillId)) throw new Error("Invalid spillId");
  return path.join(spillRoot(env), `${spillId}.txt`);
}

export function spillRetentionMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.MINI_AGENT_SPILL_RETENTION_MS);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_SPILL_RETENTION_MS;
}

export async function writeSpill(content: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  // Hyphen-free so the id is trivially copyable from the truncation notice and
  // always satisfies SPILL_ID_PATTERN.
  const id = `spill_${Date.now().toString(36)}_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const root = spillRoot(env);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const filePath = spillFilePath(id, env);
  await writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });
  maybePruneSpills(env);
  return id;
}

export async function deleteSpill(spillId: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const filePath = spillFilePath(spillId, env);
  try {
    await unlink(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove spill files whose last write is older than the retention window.
 * Best-effort: a missing directory or an unreadable entry is skipped, never
 * thrown, so pruning can never fail a tool result.
 */
export async function pruneSpills(
  options: { now?: number; retentionMs?: number } = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const root = spillRoot(env);
  const cutoff = (options.now ?? Date.now()) - (options.retentionMs ?? spillRetentionMs(env));
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith("spill_") || !name.endsWith(".txt")) continue;
    const filePath = path.join(root, name);
    try {
      const info = await stat(filePath);
      if (info.isFile() && info.mtimeMs < cutoff) {
        await unlink(filePath);
        removed += 1;
      }
    } catch {
      // Raced with another process or already gone; skip.
    }
  }
  return removed;
}

/** Throttled, fire-and-forget prune piggybacked on spill writes. */
function maybePruneSpills(env: NodeJS.ProcessEnv): void {
  const now = Date.now();
  if (now - lastSpillPruneAt < SPILL_PRUNE_INTERVAL_MS) return;
  lastSpillPruneAt = now;
  void pruneSpills({ now }, env).catch(() => undefined);
}

function applyLineWindow(text: string, offset?: number, limit?: number): { text: string; notice?: string } {
  const lines = text.split("\n");
  const start = offset !== undefined ? Math.max(0, offset - 1) : 0;
  if (start >= lines.length) {
    return { text: "", notice: `offset ${offset} is beyond end of spill (${lines.length} lines)` };
  }
  let end = limit !== undefined ? Math.min(lines.length, start + limit) : lines.length;
  let notice: string | undefined;
  if (end - start > DEFAULT_MAX_LINES) {
    end = start + DEFAULT_MAX_LINES;
    notice = `truncated to ${DEFAULT_MAX_LINES} lines`;
  }
  return { text: lines.slice(start, end).join("\n"), notice };
}

export function createReadSpillTool(env: NodeJS.ProcessEnv = process.env): Tool<ReadSpillArgs> {
  return {
    name: "read_spill",
    displayName: "Read Spill",
    description: "Read content spilled from an oversized tool result. Use only the opaque spillId from a truncation notice.",
    annotations: { readOnlyHint: true, idempotentHint: true },
    capabilities: { readWorkspace: true },
    parameters: {
      type: "object",
      properties: {
        spillId: { type: "string", minLength: 1, maxLength: 80 },
        offset: { type: "integer", minimum: 1 },
        limit: { type: "integer", minimum: 1, maximum: DEFAULT_MAX_LINES },
      },
      required: ["spillId"],
      additionalProperties: false,
    },
    async execute(args, signal): Promise<ToolResult> {
      if (signal?.aborted) throw Object.assign(new Error("Operation aborted"), { name: "AbortError" });
      if (typeof args.spillId !== "string" || !SPILL_ID_PATTERN.test(args.spillId)) {
        return { content: `Invalid spillId: ${String(args.spillId)}`, isError: true };
      }
      try {
        const filePath = spillFilePath(args.spillId, env);
        const text = await readFile(filePath, "utf8");
        const window = applyLineWindow(text, args.offset, args.limit);
        return { content: window.notice ? `${window.text}\n\n[${window.notice}]` : window.text };
      } catch (error) {
        return { content: `No spill found for ${args.spillId}: ${error instanceof Error ? error.message : String(error)}`, isError: true };
      }
    },
  };
}
