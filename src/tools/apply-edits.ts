import { randomUUID } from "node:crypto";
import { readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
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

function errorResult(message: string): ToolResult {
  return { content: message, isError: true };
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

async function writeAtomic(absolute: string, bytes: Buffer): Promise<void> {
  const temp = `${absolute}.mini-agent-${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(temp, bytes);
  try {
    const tempStat = await stat(temp);
    if (tempStat.size !== bytes.byteLength) throw new Error("temporary file size mismatch");
    await rename(temp, absolute);
  } catch (error) {
    // A failed rename leaves the temp file behind; without this unlink it
    // would pile up next to the target (cross-device mounts hit this path
    // every time). Best-effort: the fallback write and the original error
    // matter more than the cleanup result.
    await unlink(temp).catch(() => undefined);
    await writeFile(absolute, bytes).catch(() => undefined);
    throw error;
  }
}

export function createApplyEditsTool(cwd: string): Tool<ApplyEditsArgs> {
  return {
    name: "apply_edits",
    displayName: "Apply Edits",
    description: [
      "Apply exact text replacements across one or more existing workspace files in one call.",
      "All hunks are prechecked in memory; any failure rolls back files already written in this call.",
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
    async execute(rawArgs, _signal, execution): Promise<ToolResult> {
      const args = rawArgs as ApplyEditsArgs;
      if (!Array.isArray(args.edits) || args.edits.length === 0) {
        return errorResult("edits must be a non-empty array. If this structure was malformed, use individual edit calls.");
      }
      const normalizedPaths = new Set<string>();
      const targets: ResolvedTarget[] = [];
      const precheckErrors: string[] = [];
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
        return errorResult([
          "apply_edits precheck failed; no files were written.",
          ...precheckErrors,
          "Use exact unique text or provide startLine/endLine. Do not retry a malformed hunks array; use individual edit calls.",
        ].join("\n"));
      }

      const writable = targets;
      if (args.dryRun) {
        const body = writable.map((target) =>
          args.diff ? makeDiff(target.relative, target.original, target.updated) : `${target.relative}: ${target.updated.length} chars`
        ).join("\n\n");
        return {
          content: [
            precheckErrors.length ? `Skipped ${precheckErrors.length} invalid item(s):\n${precheckErrors.join("\n")}` : "",
            body || "No valid edits to apply.",
          ].filter(Boolean).join("\n\n"),
          partial: precheckErrors.length > 0,
        };
      }

      const written: ResolvedTarget[] = [];
      const writeErrors: string[] = [];
      for (const target of writable) {
        try {
          await writeAtomic(target.absolute, Buffer.from(target.updated, "utf8"));
          written.push(target);
        } catch (error) {
          writeErrors.push(`${target.relative}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (writeErrors.length > 0) {
        const rollbackErrors: string[] = [];
        for (const target of written.reverse()) {
          try {
            await writeAtomic(target.absolute, target.originalBytes);
          } catch (error) {
            rollbackErrors.push(`${target.relative}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        return errorResult([
          "apply_edits failed; wrote no partial changes where rollback succeeded.",
          `write errors:\n${writeErrors.join("\n")}`,
          rollbackErrors.length ? `rollback errors:\n${rollbackErrors.join("\n")}` : "rollback completed",
        ].join("\n\n"));
      }

      const diffs = args.diff ? writable.map((target) => makeDiff(target.relative, target.original, target.updated)).join("\n\n") : undefined;
      return {
        content: [
          `Applied ${writable.length} file(s) atomically.`,
          precheckErrors.length ? `Skipped ${precheckErrors.length} invalid item(s):\n${precheckErrors.join("\n")}` : "",
          diffs,
        ].filter(Boolean).join("\n\n"),
        partial: precheckErrors.length > 0,
      };
    },
  };
}
