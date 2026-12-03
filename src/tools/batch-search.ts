import type { Tool, ToolResult } from "./types.ts";
import { createFindTool, createGrepTool, createLsTool } from "./workspace-tools.ts";
import { createGitTools } from "./git.ts";

export type BatchSearchQueryType = "text" | "glob" | "dir" | "git";
export type BatchSearchOutputMode = "content" | "files_with_matches" | "count";

export type BatchSearchQuery = {
  type: BatchSearchQueryType;
  pattern?: string;
  path?: string;
  glob?: string;
  ignoreCase?: boolean;
  literal?: boolean;
  outputMode?: BatchSearchOutputMode;
  maxResults?: number;
  /** For git queries: status (default) or diff. */
  gitOperation?: "status" | "diff";
  staged?: boolean;
};

export type BatchSearchArgs = {
  queries: BatchSearchQuery[];
  maxChars?: number;
};

const MAX_QUERIES = 20;
const DEFAULT_MAX_CHARS = 12_000;
const MIN_SEGMENT_CHARS = 240;
const MAX_SEGMENT_CHARS = 8_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseQuery(value: unknown, index: number): { query?: BatchSearchQuery; error?: string } {
  if (!isRecord(value)) return { error: `query ${index + 1} must be an object` };
  const type = value.type;
  if (type !== "text" && type !== "glob" && type !== "dir" && type !== "git") {
    return { error: `query ${index + 1} has unsupported type ${String(type)}` };
  }
  const outputMode = value.outputMode ?? (type === "git" ? "content" : "files_with_matches");
  if (outputMode !== "content" && outputMode !== "files_with_matches" && outputMode !== "count") {
    return { error: `query ${index + 1} has unsupported outputMode ${String(outputMode)}` };
  }
  const query: BatchSearchQuery = {
    type,
    outputMode,
    ...(nonEmptyString(value.pattern) ? { pattern: nonEmptyString(value.pattern) } : {}),
    ...(nonEmptyString(value.path) ? { path: nonEmptyString(value.path) } : {}),
    ...(nonEmptyString(value.glob) ? { glob: nonEmptyString(value.glob) } : {}),
    ...(value.ignoreCase === true ? { ignoreCase: true } : {}),
    ...(value.literal === true ? { literal: true } : {}),
    ...(typeof value.maxResults === "number" && Number.isInteger(value.maxResults) && value.maxResults > 0
      ? { maxResults: Math.min(value.maxResults, 200) }
      : {}),
    ...(value.gitOperation === "diff" ? { gitOperation: "diff" as const } : { gitOperation: "status" as const }),
    ...(value.staged === true ? { staged: true } : {}),
  };
  if ((type === "text" || type === "glob") && !query.pattern) {
    return { error: `query ${index + 1} (${type}) requires pattern` };
  }
  if (type === "git" && query.gitOperation === "diff" && query.path) {
    if (query.path.startsWith("/") || query.path.split(/[\\/]/).includes("..")) {
      return { error: `query ${index + 1} (git diff) path must be workspace-relative and stay inside the repository` };
    }
  }
  return { query };
}

function filesFromMatches(text: string): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line) continue;
    const colon = line.indexOf(":");
    const file = colon === -1 ? line : line.slice(0, colon);
    if (file && !seen.has(file)) {
      seen.add(file);
      files.push(file);
    }
  }
  return files;
}

function shapeText(query: BatchSearchQuery, text: string): string {
  if (query.outputMode === "files_with_matches") {
    const files = query.type === "text" ? filesFromMatches(text) : text.split("\n").filter(Boolean);
    return files.length ? files.join("\n") : "No matches";
  }
  if (query.outputMode === "count") {
    const lines = text.split("\n").filter(Boolean);
    const files = query.type === "text" ? filesFromMatches(text) : query.type === "glob" ? lines : [];
    if (query.type === "text") return `${lines.length} match(es) in ${files.length} file(s)`;
    if (query.type === "glob") return `${lines.length} file(s)`;
    if (query.type === "dir") return `${lines.length} entr${lines.length === 1 ? "y" : "ies"}`;
    return `${lines.length} line(s)`;
  }
  return text || "(no output)";
}

function trimSegment(text: string, budget: number): string {
  if (text.length <= budget) return text;
  if (budget <= 32) return `${text.slice(0, Math.max(0, budget - 8))}\n[...]`;
  const head = Math.floor(budget * 0.7);
  const tail = budget - head - 12;
  return `${text.slice(0, head)}\n[... truncated ...]\n${text.slice(-tail)}`;
}

function allocateBudgets(lengths: number[], total: number): number[] {
  if (lengths.length === 0) return [];
  const base = Math.min(MIN_SEGMENT_CHARS, Math.floor(total / lengths.length));
  const budgets = lengths.map(() => base);
  let remaining = total - base * lengths.length;
  const pending = lengths.map((length, index) => ({ index, over: Math.max(0, length - base) })).filter((item) => item.over > 0);
  while (remaining > 0 && pending.length > 0) {
    const totalOver = pending.reduce((sum, item) => sum + item.over, 0);
    if (totalOver <= 0) break;
    let distributed = 0;
    for (const item of pending) {
      const share = Math.max(1, Math.floor((remaining * item.over) / totalOver));
      const capped = Math.min(share, Math.max(0, lengths[item.index]! - budgets[item.index]!));
      budgets[item.index]! += capped;
      distributed += capped;
      item.over -= capped;
    }
    if (distributed === 0) break;
    remaining -= distributed;
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      if (pending[index]!.over <= 0) pending.splice(index, 1);
    }
  }
  return budgets.map((budget, index) => Math.min(budget, MAX_SEGMENT_CHARS, lengths[index] ?? budget));
}

export function createBatchSearchTool(cwd: string): Tool<BatchSearchArgs> {
  const grep = createGrepTool(cwd);
  const find = createFindTool(cwd);
  const ls = createLsTool(cwd);
  const gitTools = createGitTools(cwd);
  const gitStatus = gitTools.find((tool) => tool.name === "git_status")!;
  const gitDiff = gitTools.find((tool) => tool.name === "git_diff")!;

  const runQuery = async (query: BatchSearchQuery, signal?: AbortSignal): Promise<string> => {
    switch (query.type) {
      case "text": {
        const result = await grep.execute({
          pattern: query.pattern!,
          ...(query.path ? { path: query.path } : {}),
          ...(query.glob ? { glob: query.glob } : {}),
          ...(query.ignoreCase ? { ignoreCase: true } : {}),
          ...(query.literal ? { literal: true } : {}),
          ...(query.maxResults ? { limit: Math.min(query.maxResults, 100) } : {}),
        }, signal);
        if (result.isError) throw new Error(typeof result.content === "string" ? result.content : "text search failed");
        return String(result.content ?? "");
      }
      case "glob": {
        const result = await find.execute({
          pattern: query.pattern!,
          ...(query.path ? { path: query.path } : {}),
          ...(query.maxResults ? { limit: Math.min(query.maxResults, 1000) } : {}),
        }, signal);
        if (result.isError) throw new Error(typeof result.content === "string" ? result.content : "glob search failed");
        return String(result.content ?? "");
      }
      case "dir": {
        const result = await ls.execute({ ...(query.path ? { path: query.path } : {}) }, signal);
        if (result.isError) throw new Error(typeof result.content === "string" ? result.content : "directory listing failed");
        return String(result.content ?? "");
      }
      case "git": {
        const tool = query.gitOperation === "diff" ? gitDiff : gitStatus;
        const result = await tool.execute(
          query.gitOperation === "diff"
            ? { ...(query.staged ? { staged: true } : {}), ...(query.path ? { path: query.path } : {}) }
            : {},
          signal,
        );
        if (result.isError) throw new Error(typeof result.content === "string" ? result.content : "git query failed");
        return String(result.content ?? "");
      }
    }
  };

  return {
    name: "batch_search",
    displayName: "Batch Search",
    description: [
      "Run 1-20 independent read-only workspace queries in one call.",
      "Query types: text, glob, dir, git (status or diff). No arbitrary shell commands.",
      "Prefer outputMode files_with_matches/count first; use content only on narrowed results.",
      "Results are returned in input order; each segment has its own error and truncation marker.",
    ].join(" "),
    annotations: { readOnlyHint: true, idempotentHint: true },
    capabilities: { readWorkspace: true },
    parameters: {
      type: "object",
      properties: {
        queries: {
          type: "array",
          minItems: 1,
          maxItems: MAX_QUERIES,
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["text", "glob", "dir", "git"] },
              pattern: { type: "string" },
              path: { type: "string" },
              glob: { type: "string" },
              ignoreCase: { type: "boolean" },
              literal: { type: "boolean" },
              outputMode: { type: "string", enum: ["content", "files_with_matches", "count"] },
              maxResults: { type: "integer", minimum: 1, maximum: 200 },
              gitOperation: { type: "string", enum: ["status", "diff"] },
              staged: { type: "boolean" },
            },
            required: ["type"],
            additionalProperties: false,
          },
        },
        maxChars: { type: "integer", minimum: 1000, maximum: 32000 },
      },
      required: ["queries"],
      additionalProperties: false,
    },
    async execute(rawArgs, signal): Promise<ToolResult> {
      const args = rawArgs as BatchSearchArgs;
      if (!Array.isArray(args.queries) || args.queries.length === 0 || args.queries.length > MAX_QUERIES) {
        return {
          content: `queries must contain 1-${MAX_QUERIES} items. If this structure was malformed, use individual read/grep/find/ls tools instead of retrying the same shape.`,
          isError: true,
        };
      }
      const parsed = args.queries.map(parseQuery);
      const invalid = parsed.find((item) => item.error);
      if (invalid?.error) return { content: invalid.error, isError: true };
      const queries = parsed.map((item) => item.query!);
      const total = Math.min(Math.max(args.maxChars ?? DEFAULT_MAX_CHARS, 1000), 32000);

      const settled = await Promise.allSettled(queries.map((query) => runQuery(query, signal)));
      const bodies = settled.map((outcome, index) => {
        if (outcome.status === "fulfilled") return shapeText(queries[index]!, outcome.value);
        return `ERROR: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`;
      });
      const budgets = allocateBudgets(bodies.map((body) => body.length), total);
      const segments = bodies.map((body, index) => {
        const query = queries[index]!;
        const label = `[${index + 1}/${queries.length}] ${query.type}${query.pattern ? ` pattern=${query.pattern}` : ""}${query.path ? ` path=${query.path}` : ""}${query.outputMode ? ` output=${query.outputMode}` : ""}`;
        return `${label}\n${trimSegment(body, budgets[index]!)}`;
      });
      const allFailed = settled.every((outcome) => outcome.status === "rejected");
      const content = segments.join("\n\n---\n\n");
      return allFailed ? { content, isError: true, partial: false } : { content, partial: settled.some((outcome) => outcome.status === "rejected") };
    },
  };
}
