import { createHash, randomUUID } from "node:crypto";
import { chmod, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveWorkspaceWritePath } from "../workspace.ts";
import type { Tool, ToolResult } from "./types.ts";

export type ApplyEditsHunk = {
  target: string;
  replacement: string;
  /** Optional 1-based bounds used only to disambiguate duplicate targets. */
  startLine?: number;
  endLine?: number;
};

export type ApplyEditsItem = {
  path: string;
  hunks: ApplyEditsHunk[];
  /** SHA-256 of original file bytes; stale reads are rejected. */
  expectedHash?: string;
};

export type ApplyEditsArgs = {
  edits: ApplyEditsItem[];
  dryRun?: boolean;
  diff?: boolean;
  bestEffort?: boolean;
};

const MAX_FILE_BYTES = 512 * 1024;
const MAX_HUNK_CHARS = 16_000;

type ResolvedTarget = {
  relative: string;
  absolute: string;
  original: string;
  originalBytes: Buffer;
  updated: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

type RecoveryStatus = "applied" | "partial" | "precheck_failed" | "conflict" | "rolled_back" | "rollback_incomplete" | "cancelled" | "dry_run";
function outcome(content: string, status: RecoveryStatus, filesModified: string[] = [], errors: string[] = [], filesRolledBack: string[] = [], conflicts: string[] = []): ToolResult {
  const isError = !["applied", "partial", "dry_run"].includes(status);
  const details = { status, filesModified, filesRolledBack, conflicts, errors,
    retryable: false, nextAction: status === "rollback_incomplete" ? "inspect_affected_files" : conflicts.length > 0 || status === "conflict" ? "reread_conflicting_files" : isError || status === "partial" ? "review_errors" : "none" };
  return { content: `${content}\n\nRecovery: ${JSON.stringify(details)}`, structuredContent: details,
    ...(isError ? { isError: true } : {}), ...(status === "partial" || status === "rollback_incomplete" || (status === "dry_run" && errors.length > 0) ? { partial: true } : {}) };
}
function errorResult(message: string): ToolResult {
  return outcome(message, "precheck_failed", [], [message]);
}
const editQueues = new Map<string, Promise<void>>();
async function serializeEdits(root: string, signal: AbortSignal | undefined, work: () => Promise<ToolResult>): Promise<ToolResult> {
  // Global cooperative lock also covers nested/overlapping workspace roots.
  await realpath(root);
  const key = "process-wide-edits";
  const previous = editQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => gate);
  editQueues.set(key, tail);
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      previous,
      new Promise<void>(resolve => {
        onAbort = resolve;
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) resolve();
      }),
    ]);
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
  if (signal?.aborted) {
    // Release this queue entry only after its predecessor, so later callers
    // cannot leapfrog the still-running operation when this caller cancels.
    void previous.then(() => {
      release();
      if (editQueues.get(key) === tail) editQueues.delete(key);
    });
    return outcome("apply_edits cancelled; no files were written.", "cancelled");
  }
  try {
    if (signal?.aborted) return outcome("apply_edits cancelled; no files were written.", "cancelled");
    return await work();
  } finally {
    release();
    if (editQueues.get(key) === tail) editQueues.delete(key);
  }
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (text[cursor] === "\n") line += 1;
  }
  return line;
}

function matchPositions(text: string, target: string): number[] {
  const positions: number[] = [];
  let from = 0;
  while (from <= text.length - target.length) {
    const index = text.indexOf(target, from);
    if (index === -1) break;
    positions.push(index);
    from = index + 1;
  }
  return positions;
}

function filterByLineRange(text: string, positions: number[], startLine?: number, endLine?: number): number[] {
  if (startLine === undefined && endLine === undefined) return positions;
  return positions.filter((index) => {
    const line = lineNumberAt(text, index);
    return (startLine === undefined || line >= startLine) && (endLine === undefined || line <= endLine);
  });
}

function makeDiff(relative: string, before: string, after: string): string {
  const beforeLines = before.split("\n");
  const afterLines = after.split("\n");
  const rows: string[] = [`--- a/${relative}`, `+++ b/${relative}`];
  const max = Math.max(beforeLines.length, afterLines.length);
  let shown = 0;
  for (let index = 0; index < max && shown < 80; index += 1) {
    const beforeLine = beforeLines[index];
    const afterLine = afterLines[index];
    if (beforeLine === afterLine) continue;
    if (beforeLine !== undefined) rows.push(`-${index + 1}: ${beforeLine}`);
    if (afterLine !== undefined) rows.push(`+${index + 1}: ${afterLine}`);
    shown += 1;
  }
  if (shown >= 80) rows.push("[... diff truncated ...]");
  return rows.join("\n");
}

class EditConflictError extends Error {}

async function writeAtomic(absolute: string, bytes: Buffer, expected: Buffer, validatePath: () => Promise<boolean>): Promise<void> {
  const temp = `${absolute}.mini-agent-${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
  try {
    const originalStat = await stat(absolute);
    await writeFile(temp, bytes, { mode: originalStat.mode });
    const tempStat = await stat(temp);
    if (tempStat.size !== bytes.byteLength) throw new Error("temporary file size mismatch");
    if (process.platform !== "win32") await chmod(temp, originalStat.mode);
    if (!await validatePath() || !(await readFile(absolute)).equals(expected)) {
      throw new EditConflictError("Content or path changed before rename; re-read before retrying");
    }
    await rename(temp, absolute);
  } catch (error) {
    // Never fall back to a direct write: that could mutate the target while
    // reporting failure and leave the transaction unable to restore it.
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

export function createApplyEditsTool(cwd: string): Tool<ApplyEditsArgs> {
  return {
    name: "apply_edits",
    displayName: "Apply Edits",
    description: [
      "Apply exact text replacements across one or more existing workspace files in one call.",
      "All hunks are prechecked; write and rollback recheck content. Cooperative in-process serialization is not a cross-process transaction.",
      "Optional per-file expectedHash is the SHA-256 of original bytes. Recovery status and file lists are returned; re-read conflicts before retrying.",
      "If hunks arrives empty or malformed, do not retry the same shape: use individual edit calls.",
    ].join(" "),
    annotations: { destructiveHint: false, idempotentHint: false },
    capabilities: { writeWorkspace: true, requiresApproval: true },
    parameters: {
      type: "object",
      properties: {
        edits: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              expectedHash: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
              hunks: {
                type: "array",
                minItems: 1,
                items: {
                  type: "object",
                  properties: {
                    target: { type: "string" },
                    replacement: { type: "string" },
                    startLine: { type: "integer", minimum: 1 },
                    endLine: { type: "integer", minimum: 1 },
                  },
                  required: ["target", "replacement"],
                  additionalProperties: false,
                },
              },
            },
            required: ["path", "hunks"],
            additionalProperties: false,
          },
        },
        dryRun: { type: "boolean" },
        diff: { type: "boolean" },
        bestEffort: { type: "boolean" },
      },
      required: ["edits"],
      additionalProperties: false,
    },
    async execute(rawArgs, signal, execution): Promise<ToolResult> {
      try {
        return await serializeEdits(execution?.cwd ?? cwd, signal, async () => {
      const args = rawArgs as ApplyEditsArgs;
      if (!Array.isArray(args.edits) || args.edits.length === 0) {
        return errorResult("edits must be a non-empty array. If this structure was malformed, use individual edit calls.");
      }
      const normalizedPaths = new Set<string>();
      const targets: ResolvedTarget[] = [];
      const precheckErrors: string[] = [];
      const conflicts: string[] = [];
      // Sequential on purpose: measured against 24 x 83 KB files, a parallel
      // Promise.all read was ~4 ms *slower* than this loop. With the page cache
      // warm (the normal case) the reads are already sub-millisecond, so the
      // scheduling overhead dominates. Keep it serial and keep error order
      // deterministic.
      for (const [index, edit] of args.edits.entries()) {
        if (!isRecord(edit) || typeof edit.path !== "string" || !Array.isArray(edit.hunks) || edit.hunks.length === 0) {
          precheckErrors.push(`edits[${index}]: path and non-empty hunks array are required`);
          continue;
        }
        const resolved = await resolveWorkspaceWritePath(execution?.cwd ?? cwd, edit.path);
        if (!resolved.ok) {
          precheckErrors.push(`edits[${index}]: ${resolved.error}`);
          continue;
        }
        if (normalizedPaths.has(resolved.relative)) {
          precheckErrors.push(`edits[${index}]: duplicate path ${resolved.relative}`);
          continue;
        }
        normalizedPaths.add(resolved.relative);
        const buffer = await readFile(resolved.realTarget).catch(() => undefined);
        if (!buffer) {
          precheckErrors.push(`edits[${index}]: file not found: ${resolved.relative}`);
          continue;
        }
        if (buffer.byteLength > MAX_FILE_BYTES) {
          precheckErrors.push(`edits[${index}]: ${resolved.relative} exceeds ${MAX_FILE_BYTES} bytes; split the edit`);
          continue;
        }
        if (edit.expectedHash !== undefined) {
          if (typeof edit.expectedHash !== "string" || !/^[a-fA-F0-9]{64}$/.test(edit.expectedHash)) {
            precheckErrors.push(`edits[${index}]: expectedHash must be a SHA-256 hex digest`);
            continue;
          }
          if (createHash("sha256").update(buffer).digest("hex") !== edit.expectedHash.toLowerCase()) {
            conflicts.push(resolved.relative);
            precheckErrors.push(`${resolved.relative}: content hash changed; re-read before editing`);
            continue;
          }
        }
        const original = buffer.toString("utf8");
        if (original.includes("\u0000")) {
          precheckErrors.push(`edits[${index}]: binary file rejected: ${resolved.relative}`);
          continue;
        }
        let updated = original;
        let itemFailed = false;
        for (const [hunkIndex, hunk] of edit.hunks.entries()) {
          if (!isRecord(hunk) || typeof hunk.target !== "string" || typeof hunk.replacement !== "string" || !hunk.target) {
            precheckErrors.push(`edits[${index}].hunks[${hunkIndex}]: non-empty target and replacement are required`);
            itemFailed = true;
            break;
          }
          if (hunk.target.length > MAX_HUNK_CHARS || hunk.replacement.length > MAX_HUNK_CHARS) {
            precheckErrors.push(`edits[${index}].hunks[${hunkIndex}]: text exceeds ${MAX_HUNK_CHARS} characters`);
            itemFailed = true;
            break;
          }
          const positions = filterByLineRange(updated, matchPositions(updated, hunk.target), hunk.startLine, hunk.endLine);
          if (positions.length !== 1) {
            const originalPositions = filterByLineRange(original, matchPositions(original, hunk.target), hunk.startLine, hunk.endLine);
            const lines = originalPositions.slice(0, 5).map((position) => lineNumberAt(original, position));
            const hint = originalPositions.length !== positions.length
              ? ` (${originalPositions.length} match(es) before earlier replacements)`
              : "";
            precheckErrors.push(
              `edits[${index}].hunks[${hunkIndex}]: target must match exactly once${hint}; found ${positions.length}${lines.length ? ` near lines ${lines.join(", ")}` : ""}`,
            );
            itemFailed = true;
            break;
          }
          updated = updated.slice(0, positions[0]!) + hunk.replacement + updated.slice(positions[0]! + hunk.target.length);
        }
        if (itemFailed) continue;
        targets.push({ relative: resolved.relative, absolute: resolved.realTarget, original, originalBytes: buffer, updated });
      }

      if (precheckErrors.length > 0 && !args.bestEffort) {
        return outcome([
          "apply_edits precheck failed; no files were written.",
          ...precheckErrors,
          "Use exact unique text or provide startLine/endLine. Do not retry a malformed hunks array; use individual edit calls.",
        ].join("\n"), conflicts.length ? "conflict" : "precheck_failed", [], precheckErrors, [], conflicts);
      }

      const writable = targets;
      if (args.dryRun) {
        const body = writable.map((target) =>
          args.diff ? makeDiff(target.relative, target.original, target.updated) : `${target.relative}: ${target.updated.length} chars`
        ).join("\n\n");
        const preview = outcome([
          precheckErrors.length ? `Skipped ${precheckErrors.length} invalid item(s):\n${precheckErrors.join("\n")}` : "",
          body || "No valid edits to apply.",
        ].filter(Boolean).join("\n\n"), "dry_run", [], precheckErrors, [], conflicts);
        if (precheckErrors.length) preview.partial = true;
        return preview;
      }
      if (!writable.length && precheckErrors.length) return outcome("No valid edits to apply.", conflicts.length ? "conflict" : "precheck_failed", [], precheckErrors, [], conflicts);

      const written: ResolvedTarget[] = [];
      const writeErrors: string[] = [];
      let cancelled = false;
      for (const target of writable) {
        try {
          if (signal?.aborted) { cancelled = true; throw new Error("Cancelled before write"); }
          const checked = await resolveWorkspaceWritePath(execution?.cwd ?? cwd, target.relative);
          const current = checked.ok && checked.realTarget === target.absolute ? await readFile(target.absolute) : undefined;
          if (!current?.equals(target.originalBytes)) {
            conflicts.push(target.relative);
            throw new Error("Content changed after planning; re-read before retrying");
          }
          if (signal?.aborted) { cancelled = true; throw new Error("Cancelled before write"); }
          await writeAtomic(target.absolute, Buffer.from(target.updated, "utf8"), target.originalBytes, async () => {
            if (signal?.aborted) { cancelled = true; throw new Error("Cancelled before rename"); }
            const resolved = await resolveWorkspaceWritePath(execution?.cwd ?? cwd, target.relative);
            return resolved.ok && resolved.realTarget === target.absolute;
          });
          written.push(target);
        } catch (error) {
          if (error instanceof EditConflictError && !conflicts.includes(target.relative)) conflicts.push(target.relative);
          writeErrors.push(`${target.relative}: ${error instanceof Error ? error.message : String(error)}`);
          break;
        }
      }
      if (signal?.aborted && !writeErrors.length) { cancelled = true; writeErrors.push("Cancelled after write"); }
      if (writeErrors.length > 0) {
        const rollbackErrors: string[] = [];
        const rolledBack: string[] = [];
        for (const target of [...written].reverse()) {
          try {
            const checked = await resolveWorkspaceWritePath(execution?.cwd ?? cwd, target.relative);
            const current = checked.ok && checked.realTarget === target.absolute ? await readFile(target.absolute) : undefined;
            if (!current?.equals(Buffer.from(target.updated, "utf8"))) {
              conflicts.push(target.relative);
              throw new Error("Content changed after write; rollback would overwrite another change");
            }
            await writeAtomic(target.absolute, target.originalBytes, Buffer.from(target.updated, "utf8"), async () => {
              const resolved = await resolveWorkspaceWritePath(execution?.cwd ?? cwd, target.relative);
              return resolved.ok && resolved.realTarget === target.absolute;
            });
            rolledBack.push(target.relative);
          } catch (error) {
            if (error instanceof EditConflictError && !conflicts.includes(target.relative)) conflicts.push(target.relative);
            rollbackErrors.push(`${target.relative}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        return outcome([
          "apply_edits failed; wrote no partial changes where rollback succeeded.",
          `write errors:\n${writeErrors.join("\n")}`,
          rollbackErrors.length ? `rollback errors:\n${rollbackErrors.join("\n")}` : "rollback completed",
        ].join("\n\n"), rollbackErrors.length ? "rollback_incomplete" : cancelled ? "cancelled" : conflicts.length ? "conflict" : "rolled_back",
          written.filter(t => !rolledBack.includes(t.relative)).map(t => t.relative), [...precheckErrors, ...writeErrors, ...rollbackErrors], rolledBack, conflicts);
      }

      const diffs = args.diff ? writable.map((target) => makeDiff(target.relative, target.original, target.updated)).join("\n\n") : undefined;
      return outcome([
          `Applied ${writable.length} file(s) with conflict checks and rollback protection.`,
          precheckErrors.length ? `Skipped ${precheckErrors.length} invalid item(s):\n${precheckErrors.join("\n")}` : "",
          diffs,
        ].filter(Boolean).join("\n\n"), precheckErrors.length ? "partial" : "applied", writable.map(t => t.relative), precheckErrors, [], conflicts);
        });
      } catch (error) {
        return errorResult(`apply_edits failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
