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

