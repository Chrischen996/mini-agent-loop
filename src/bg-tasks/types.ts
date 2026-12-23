// Public shapes for background tasks.
//
// Split out of manager.ts, which owns the manager itself. These are the
// interfaces the CLI, tools and TUI share, so they are worth a module that does
// not drag in the tmux/process backends to be imported.

import type { BgBackendKind } from "./backend.js";

export interface BgTaskSummary {
  taskId: string;
  name: string;
  command: string;
  cwd: string;
  status: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  signal?: string | null;
  ownedByCurrentInstance: boolean;
  sessionName: string;
  socketName: string;
  logPath: string;
  backend: BgBackendKind;
  pid?: number;
  attachCommand?: string;
  reason?: string;
  tags?: string[];
  ownerSessionId?: string;
}

export interface LogChunk {
  taskId: string;
  text: string;
  offset: number;
  nextOffset: number;
  endOfLog: boolean;
}

export interface LogSearchOptions {
  search?: string;
  context?: number;
  level?: "debug" | "info" | "warn" | "error";
  reverse?: boolean;
  /** Maximum number of matches returned before `truncated` becomes true. */
  maxMatches?: number;
}

export interface LogSearchResult {
  taskId: string;
  matches: string[];
  matchCount: number;
  truncated: boolean;
}

const MAX_SEARCH_MATCHES = 200;

/**
 * Settled tasks older than this retention window are removed by the health
 * check sweep, so `reconcile()`/`checkTaskHealth()` keep scanning only recent
 * directories instead of every task this instance ever ran. Generous by
 * design: `bg_status`/`bg_logs`/`bg_wait` must still work long after a task
 * finishes. Override with MINI_AGENT_BG_RETENTION_MS (tests use small values).
 */
const DEFAULT_TASK_RETENTION_MS = 60 * 60 * 1000;

/**
 * How long the in-memory task-id cache is trusted before the next readdir.
 * Tasks are created and pruned only through this manager (or a sibling
 * session sharing the instance store), so a short TTL catches cross-session
 * activity without paying a directory scan on every 5s health check.
 * Override with MINI_AGENT_BG_LIST_CACHE_MS (tests use small values).
 */
const DEFAULT_TASK_LIST_CACHE_MS = 60_000;

function taskRetentionMs(): number {
  const raw = Number(process.env.MINI_AGENT_BG_RETENTION_MS);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_TASK_RETENTION_MS;
}

function taskListCacheMs(): number {
  const raw = Number(process.env.MINI_AGENT_BG_LIST_CACHE_MS);
  return Number.isSafeInteger(raw) && raw >= 0 ? raw : DEFAULT_TASK_LIST_CACHE_MS;
}

export interface StartTaskInput {
  command?: string;
  template?: string;
  cwd?: string;
  name?: string;
  timeoutSeconds?: number;
  depends_on?: string[];
  strategy?: "all" | "any";
  tags?: string[];
  priority?: "high" | "normal" | "low";
  maxConcurrent?: number;
  cpuLimit?: number;
  memoryLimit?: string;
  notifyOnCompletion?: boolean;
  ownerSessionId?: string;
}

export interface SnapshotInput {
  taskId: string;
  include?: string[];
}

export interface ReplayInput {
  snapshot: string;
}

export interface SendTaskInput {
  text?: string;
  enter?: boolean;
  key?: "ctrl_c" | "ctrl_d" | "ctrl_z" | "up" | "down" | "left" | "right";
}

export interface WaitResult {
  mode: "any" | "all";
  completed: BgTaskSummary[];
  pending: string[];
  timedOut: boolean;
}

type CompletionSubscription = {
  listener: (task: BgTaskSummary) => void;
  sessionId?: string;
  isActive: () => boolean;
};

