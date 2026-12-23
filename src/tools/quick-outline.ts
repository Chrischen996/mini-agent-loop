import { readFile, stat } from "node:fs/promises";
import { resolveWorkspacePath } from "../workspace.ts";
import type { Tool, ToolResult } from "./types.ts";

export type QuickOutlineArgs = {
  path: string;
  maxLines?: number;
};

const MAX_FILE_BYTES = 512 * 1024;
const MAX_LINES = 400;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeRelativePath(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  if (value.includes("\0") || value.startsWith("/") || value.includes(":\\")) return undefined;
  const normalized = value.replace(/\\/g, "/");
  if (normalized.split("/").includes("..")) return undefined;
  return normalized;
}

function outlineText(relative: string, text: string, maxLines: number): string {
  const lines = text.split("\n");
  const rows: string[] = [`# ${relative}`];
  const patterns: Array<[RegExp, string]> = [
    [/^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)/, "symbol"],
    [/^\s*(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/, "symbol"],
    [/^\s*public\s+(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/, "method"],
    [/^\s*(?:private|protected)\s+(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/, "method"],
    [/^\s*(?:it|test|describe)\s*\(\s*["'`]([^"'`]+)["'`]/, "test"],
    [/^\s*#{1,6}\s+(.+)$/, "heading"],
    [/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, "symbol"],
  ];
  let shown = 0;
  for (let index = 0; index < lines.length && shown < maxLines; index += 1) {
    const line = lines[index]!;
    let label: string | undefined;
    for (const [pattern, kind] of patterns) {
      const match = line.match(pattern);
      if (match?.[1]) {
        label = `${kind}:${match[1]}`;
        break;
      }
    }
    if (label) {
      rows.push(`L${index + 1} ${label}`);
      shown += 1;
    }
  }
  if (shown === 0) rows.push("No lightweight outline symbols found.");
  rows.push(`[${lines.length} lines total]`);
  return rows.join("\n");
}

export function createQuickOutlineTool(cwd: string): Tool<QuickOutlineArgs> {
  return {
    name: "quick_outline",
    displayName: "Quick Outline",
    description: "Build a lightweight line/symbol outline for one workspace file before reading full ranges.",
    annotations: { readOnlyHint: true, idempotentHint: true },
    capabilities: { readWorkspace: true },
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative file path" },
        maxLines: { type: "integer", minimum: 20, maximum: MAX_LINES },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(rawArgs, signal, execution): Promise<ToolResult> {
      if (signal?.aborted) throw Object.assign(new Error("Operation aborted"), { name: "AbortError" });
      const relative = safeRelativePath(rawArgs.path);
      if (!relative) return { content: "path must be a workspace-relative file path", isError: true };
      const activeCwd = execution?.cwd ?? cwd;
      const resolved = await resolveWorkspacePath(activeCwd, relative);
      if (!resolved.ok) return { content: resolved.error, isError: true };
      const info = await stat(resolved.realTarget).catch(() => undefined);
      if (!info?.isFile()) return { content: `Not a file: ${relative}`, isError: true };
      if (info.size > MAX_FILE_BYTES) return { content: `File exceeds ${MAX_FILE_BYTES} bytes; narrow with read offset/limit`, isError: true };
      const text = await readFile(resolved.realTarget, "utf8");
      if (text.includes("\u0000")) return { content: `Binary file rejected: ${relative}`, isError: true };
      const maxLines = isRecord(rawArgs) && typeof rawArgs.maxLines === "number" ? Math.min(rawArgs.maxLines, MAX_LINES) : 120;
      return { content: outlineText(relative, text, maxLines) };
    },
  };
}
