import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { isIgnoredName, resolveWorkspacePath } from "../workspace.ts";
import { createGitTools } from "./git.ts";
import { createLsTool } from "./workspace-tools.ts";
import type { Tool, ToolResult } from "./types.ts";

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
const MAX_SEARCH_FILE_BYTES = 256 * 1024;
const DEFAULT_TEXT_LIMIT = 100;
const DEFAULT_GLOB_LIMIT = 1000;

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

/* ------------------------------------------------------------------ *
 * Single-pass scan
 *
 * Text and glob queries used to re-walk the tree and re-read every file once
 * per query: N queries meant N traversals and N full reads of the workspace.
 * Here one traversal per scope produces the file list, and one read per file
 * serves every query that accepts it.
 * ------------------------------------------------------------------ */

type FileEntry = { absolute: string; relative: string; size: number };

type ScopeScan = {
  files: FileEntry[];
  /**
   * Read on demand; `null` resolves for a file that is too large or binary.
   *
   * The *promise* is cached, not the resolved text: queries run concurrently,
   * so caching the value would let every query miss the cache before the first
   * read finished and read the same file once per query.
   */
  contents: Map<string, Promise<string | null>>;
  /**
   * Lines per file, cached separately from the raw text. Splitting a 5 MB tree
   * eight times (once per query) cost more than the matching itself.
   */
  lines: Map<string, Promise<string[] | null>>;
};

function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*" && pattern[index + 1] === "*") {
      source += ".*";
      index += 1;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

function makeGlobMatcher(pattern?: string): (relative: string) => boolean {
  if (!pattern) return () => true;
  const regex = globToRegExp(pattern.replace(/\\/g, "/"));
  return (relative) => regex.test(relative);
}

/** Walk once and return workspace-relative file entries. Symlinks are skipped. */
async function collectFiles(root: string, start: string, signal?: AbortSignal): Promise<FileEntry[]> {
  const files: FileEntry[] = [];
  const walk = async (current: string): Promise<void> => {
    if (signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (isIgnoredName(entry.name)) continue;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
      } else if (entry.isFile()) {
        const info = await stat(absolute).catch(() => undefined);
        if (!info?.isFile()) continue;
        files.push({ absolute, relative: path.relative(root, absolute).split(path.sep).join("/"), size: info.size });
      }
    }
  };
  const info = await stat(start).catch(() => undefined);
  if (info?.isFile()) {
    files.push({ absolute: start, relative: path.relative(root, start).split(path.sep).join("/"), size: info.size });
  } else if (info?.isDirectory()) {
    await walk(start);
  }
  return files;
}

async function readForSearch(scan: ScopeScan, entry: FileEntry): Promise<string | null> {
  const cached = scan.contents.get(entry.absolute);
  if (cached) return cached;
  const pending = (async (): Promise<string | null> => {
    if (entry.size > MAX_SEARCH_FILE_BYTES) return null;
    const buffer = await readFile(entry.absolute).catch(() => undefined);
    // A NUL byte means binary: searching it would produce noise, not matches.
    if (!buffer || buffer.includes(0)) return null;
    return buffer.toString("utf8");
  })();
  scan.contents.set(entry.absolute, pending);
  return pending;
}

function matcherSource(query: BatchSearchQuery): string {
  return query.literal ? query.pattern!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : query.pattern!;
}

function buildMatcher(query: BatchSearchQuery): RegExp {
  return new RegExp(matcherSource(query), query.ignoreCase ? "i" : "");
}

/**
 * One job per text query: its own matcher, limit, and accumulated output.
 * Grouping jobs that share a scope lets a single pass serve all of them.
 */
type TextJob = {
  index: number;
  query: BatchSearchQuery;
  matcher: RegExp;
  accept: (relative: string) => boolean;
  limit: number;
  /** files_with_matches needs one hit per file, not every matching line. */
  perFileOnly: boolean;
  output: string[];
};

/**
 * A single alternation regex that gates which lines are worth testing per job.
 *
 * Flags are the *union* of the group's permissiveness: if any query is
 * case-insensitive the gate must be too. A too-permissive gate only costs
 * wasted individual tests; a too-strict one would drop real matches.
 *
 * Returns `undefined` when combining would be unsound. Backreferences and
 * named groups are numbered per pattern, so splicing several patterns into one
 * alternation would renumber them and silently match the wrong text. Those
 * groups fall back to per-job testing instead of risking a wrong answer.
 */
const UNSAFE_TO_COMBINE = /\\[1-9]|\\k<|\(\?<[=!]/;

function buildGate(jobs: TextJob[]): RegExp | undefined {
  const sources = jobs.map((job) => matcherSource(job.query));
  if (sources.some((source) => UNSAFE_TO_COMBINE.test(source))) return undefined;
  try {
    const ignoreCase = jobs.some((job) => job.query.ignoreCase === true);
    return new RegExp(sources.map((source) => `(?:${source})`).join("|"), ignoreCase ? "i" : "");
  } catch {
    // Duplicate named groups across patterns, or a construct that is invalid
    // once combined. Correctness over speed: test each job on its own.
    return undefined;
  }
}

/**
 * Serve every text job in one pass over the scope.
 *
 * Per-line work is: one gate test, then one test per still-open job only for
 * lines the gate accepted. A group of N queries therefore costs one scan of
 * the text instead of N, which is the whole point of the batch tool.
 *
 * Files are loaded in small concurrent batches. Folding N queries into one
 * pass made the reads strictly sequential, which cost more than the matching
 * saved; batching restores overlap while keeping memory bounded to one chunk.
 */
const READ_CHUNK = 16;

async function runTextJobs(scan: ScopeScan, jobs: TextJob[], signal?: AbortSignal): Promise<void> {
  const gate = jobs.length > 1 ? buildGate(jobs) : undefined;
  for (let start = 0; start < scan.files.length; start += READ_CHUNK) {
    if (signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    if (jobs.every((job) => job.output.length >= job.limit)) return;

    // Read a chunk concurrently, but decide eligibility per file below: a job
    // can reach its limit partway through a chunk, and a set captured at chunk
    // start would still contain it for the remaining files.
    const chunk = scan.files.slice(start, start + READ_CHUNK);
    const loaded = await Promise.all(chunk.map((entry) => linesForSearch(scan, entry)));

    for (let index = 0; index < chunk.length; index += 1) {
      const entry = chunk[index]!;
      const lines = loaded[index];
      if (!lines) continue;

      const open = new Set(jobs.filter((job) => job.output.length < job.limit && job.accept(entry.relative)));
      if (open.size === 0) continue;

      for (let lineIndex = 0; lineIndex < lines.length && open.size > 0; lineIndex += 1) {
        const line = lines[lineIndex]!;
        if (gate) {
          gate.lastIndex = 0;
          if (!gate.test(line)) continue;
        }
        for (const job of open) {
          // Lines are already split, so reset lastIndex instead of relying on /m.
          job.matcher.lastIndex = 0;
          if (!job.matcher.test(line)) continue;
          job.output.push(`${entry.relative}:${lineIndex + 1}: ${line}`);
          if (job.perFileOnly || job.output.length >= job.limit) open.delete(job);
        }
      }
    }
  }
}

async function linesForSearch(scan: ScopeScan, entry: FileEntry): Promise<string[] | null> {
  const cached = scan.lines.get(entry.absolute);
  if (cached) return cached;
  const pending = readForSearch(scan, entry).then((text) => (text === null ? null : text.split("\n")));
  scan.lines.set(entry.absolute, pending);
  return pending;
}

export function createBatchSearchTool(cwd: string): Tool<BatchSearchArgs> {
  const ls = createLsTool(cwd);
  const gitTools = createGitTools(cwd);
  const gitStatus = gitTools.find((tool) => tool.name === "git_status")!;
  const gitDiff = gitTools.find((tool) => tool.name === "git_diff")!;

  /** Per-call scans, shared by every text/glob query in that call. */
  const scanScope = (activeCwd: string, scope: string | undefined, scans: Map<string, Promise<ScopeScan>>, signal?: AbortSignal): Promise<ScopeScan> => {
    const key = scope ?? ".";
    let pending = scans.get(key);
    if (!pending) {
      pending = (async () => {
        const resolved = await resolveWorkspacePath(activeCwd, key);
        if (!resolved.ok) throw new Error(resolved.error);
        const files = await collectFiles(resolved.realCwd, resolved.realTarget, signal);
        return { files, contents: new Map<string, Promise<string | null>>(), lines: new Map<string, Promise<string[] | null>>() };
      })();
      scans.set(key, pending);
    }
    return pending;
  };

  return {
    name: "batch_search",
    displayName: "Batch Search",
    description: [
      "Run 1-20 independent read-only workspace queries in one call.",
      "Query types: text, glob, dir, git (status or diff). No arbitrary shell commands.",
      "All text/glob queries in a call share one directory walk and one read per file.",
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
    async execute(rawArgs, signal, execution): Promise<ToolResult> {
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
      const activeCwd = execution?.cwd ?? cwd;
      const scans = new Map<string, Promise<ScopeScan>>();

      // Group text queries by the scope they read, so one walk and one pass
      // serve every query aimed at the same directory. Queries keep their own
      // index so results still come back in input order.
      const textJobs = new Map<string, TextJob[]>();
      const settled: PromiseSettledResult<string>[] = new Array(queries.length);
      for (const [index, query] of queries.entries()) {
        if (query.type !== "text") continue;
        const key = query.path ?? ".";
        const job: TextJob = {
          index,
          query,
          matcher: buildMatcher(query),
          accept: makeGlobMatcher(query.glob),
          limit: Math.min(query.maxResults ?? DEFAULT_TEXT_LIMIT, DEFAULT_TEXT_LIMIT),
          perFileOnly: query.outputMode === "files_with_matches",
          output: [],
        };
        const group = textJobs.get(key);
        if (group) group.push(job);
        else textJobs.set(key, [job]);
      }

      const others = queries.map(async (query, index): Promise<void> => {
        if (query.type === "text") return;
        switch (query.type) {
          case "dir": {
            const result = await ls.execute({ ...(query.path ? { path: query.path } : {}) }, signal);
            if (result.isError) throw new Error(typeof result.content === "string" ? result.content : "directory listing failed");
            settled[index] = { status: "fulfilled", value: String(result.content ?? "") };
            return;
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
            settled[index] = { status: "fulfilled", value: String(result.content ?? "") };
            return;
          }
          case "glob": {
            const scan = await scanScope(activeCwd, query.path, scans, signal);
            const limit = Math.min(query.maxResults ?? DEFAULT_GLOB_LIMIT, DEFAULT_GLOB_LIMIT);
            const matches = makeGlobMatcher(query.pattern);
            const found: string[] = [];
            for (const entry of scan.files) {
              if (!matches(entry.relative)) continue;
              found.push(entry.relative);
              if (found.length >= limit) break;
            }
            settled[index] = { status: "fulfilled", value: found.length ? found.join("\n") : "No matches" };
            return;
          }
        }
      });

      const textGroups = [...textJobs.values()].map(async (group): Promise<void> => {
        const scan = await scanScope(activeCwd, group[0]!.query.path, scans, signal);
        await runTextJobs(scan, group, signal);
        for (const job of group) {
          settled[job.index] = { status: "fulfilled", value: job.output.length ? job.output.join("\n") : "No matches" };
        }
      });

      const outcomes = await Promise.allSettled([...others, ...textGroups]);
      // Any group that threw leaves its queries unset; record those as rejected
      // so the per-segment error reporting still works.
      const failures = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
      for (let index = 0; index < settled.length; index += 1) {
        if (settled[index] === undefined) {
          settled[index] = failures[0]
            ? { status: "rejected", reason: failures[0].reason }
            : { status: "fulfilled", value: "No matches" };
        }
      }

      const bodies = settled.map((outcome, index) => {
        if (outcome.status === "fulfilled") return shapeText(queries[index]!, outcome.value);
        return `ERROR: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`;
      });      const budgets = allocateBudgets(bodies.map((body) => body.length), total);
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
