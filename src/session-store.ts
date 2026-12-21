import { appendFile, chmod, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { contentAsString } from "./content.ts";
import { isPermissionMode } from "./permissions.ts";
import type { AgentMessage } from "./types.ts";
import type { PermissionMode } from "./permissions.ts";
import type { ModelThinkingLevel } from "./pi-ai/types.ts";
import type { ThinkingMode } from "./thinking-policy.ts";
import type { SessionPhase, ExecutionPlan } from "./plan/types.ts";
import type { AskUserQuestion } from "./communication/ask-user.ts";
import { isTodoViewMode } from "./todo.ts";
import type { TodoItem, TodoStatus, TodoViewMode } from "./todo.ts";
import type { AgentRunPolicy } from "./loop.ts";
import type { LlmConfig } from "./llm/config.ts";

export type PersistedTodoItem = {
  id: string;
  content: string;
  activeForm?: string;
  status: TodoStatus;
  source?: TodoItem["source"];
  error?: string;
};

export type WebRunStatus = "running" | "completed" | "paused" | "interrupted" | "failed";
export type WebRunReason =
  | "iteration_limit_reached"
  /** @deprecated Use `iteration_limit_reached`; retained while old sessions are still read. */
  | "step_limit"
  | "budget_exhausted"
  | "safety_cap_reached"
  | "context_exhausted"
  | "stalled"
  | "waiting_user"
  | "user_stop"
  | "disconnected"
  | "server_restart"
  | "model_error"
  | "persistence_error";

export type WebRunBudgetUsage = {
  tokensUsed?: number;
  toolCallsUsed?: number;
  writeCallsUsed?: number;
  elapsedMs?: number;
};

export type WebRunState = {
  runId: string;
  status: WebRunStatus;
  reason?: WebRunReason;
  details?: string;
  stepsUsed: number;
  maxSteps: number;
  budgetUsage?: WebRunBudgetUsage;
  /** Usage across all allocations in this session, including the current allocation. */
  cumulativeBudgetUsage?: WebRunBudgetUsage;
  budgetPolicy?: AgentRunPolicy;
  budgetMode?: "new" | "remaining";
  lastFingerprint?: string;
  checkpointRevision: number;
  savedAt?: number;
};

type SessionCreatedEvent = {
  type: "session_created";
  sessionId: string;
  createdAt: number;
  modelId?: string;
  thinkingLevel?: ModelThinkingLevel;
  thinkingMode?: ThinkingMode;
  permissionMode?: PermissionMode;
  /** Unanswered model mode request, so a restart keeps the card answerable. */
  pendingModeRequest?: { mode: PermissionMode; reason: string };
  /** Unanswered model question, so a restart keeps the card answerable. */
  pendingQuestion?: AskUserQuestion;
  skillNames?: string[];
  phase?: SessionPhase;
  currentPlan?: ExecutionPlan;
  todos?: PersistedTodoItem[];
  todoVersion?: number;
  /** Todo panel view mode chosen with `/tasks`; restored on resume. */
  todoViewMode?: TodoViewMode;
  parentSessionId?: string;
  forkedFromMessage?: number;
  forkedFromMessageId?: string;
  workspaceId?: string;
  cwd?: string;
  origin?: ForeignSessionOrigin;
  modelConfig?: TuiModelConfigSnapshot;
  subagentModelConfigs?: Record<string, TuiModelConfigSnapshot>;
  workspaceSnapshot?: { generatedAt: number; content: string };
};

type SessionSnapshotEvent = {
  type: "session_snapshot";
  sessionId: string;
  createdAt: number;
  /** Wall-clock time of the latest write; used for resume/recency ordering. */
  lastActiveAt?: number;
  modelId?: string;
  thinkingLevel?: ModelThinkingLevel;
  thinkingMode?: ThinkingMode;
  permissionMode?: PermissionMode;
  /** Unanswered model mode request, so a restart keeps the card answerable. */
  pendingModeRequest?: { mode: PermissionMode; reason: string };
  /** Unanswered model question, so a restart keeps the card answerable. */
  pendingQuestion?: AskUserQuestion;
  skillNames?: string[];
  phase?: SessionPhase;
  currentPlan?: ExecutionPlan | null;
  messages: AgentMessage[];
  todos?: PersistedTodoItem[];
  todoVersion?: number;
  /** Todo panel view mode chosen with `/tasks`; restored on resume. */
  todoViewMode?: TodoViewMode;
  runState?: WebRunState | null;
  parentSessionId?: string;
  forkedFromMessage?: number;
  forkedFromMessageId?: string;
  workspaceId?: string;
  cwd?: string;
  origin?: ForeignSessionOrigin;
  modelConfig?: TuiModelConfigSnapshot;
  subagentModelConfigs?: Record<string, TuiModelConfigSnapshot>;
  workspaceSnapshot?: { generatedAt: number; content: string };
};

/**
 * Append-only delta on top of the last snapshot/delta. Only messages that
 * were appended are stored; metadata is repeated so a delta is self-describing
 * for fields like pending cards and phase.
 */
type SessionDeltaEvent = Omit<SessionSnapshotEvent, "type" | "messages"> & {
  type: "session_delta";
  appendedMessages: AgentMessage[];
};

type SessionEvent = SessionCreatedEvent | SessionSnapshotEvent | SessionDeltaEvent;

export type TuiModelConfigSnapshot = Omit<LlmConfig, "getApiKey" | "sessionId"> & {
  modelId: string;
};

export type ForeignSessionOrigin = {
  source: "claude" | "codex";
  sourceSessionId: string;
  sourcePath: string;
  importedAt: number;
};

export type PersistedSession = {
  id: string;
  createdAt: number;
  /** Wall-clock time of the latest snapshot write (resume/recency ordering). */
  lastActiveAt?: number;
  modelId?: string;
  thinkingLevel?: ModelThinkingLevel;
  thinkingMode?: ThinkingMode;
  permissionMode?: PermissionMode;
  /**
   * A model-initiated mode request that was still awaiting the user's A/D when
   * the snapshot was written. Persisted so a restart does not strand the
   * transcript with a "Requested a switch" tool result and no way to answer it.
   */
  pendingModeRequest?: { mode: PermissionMode; reason: string };
  /**
   * An unanswered `ask_user` question at snapshot time. Persisted for the same
   * reason: the transcript shows "Asked the user" and the card must survive a
   * restart so there is a way to answer it. Only the question content is
   * stored; the cursor/selection are view state rebuilt on restore.
   */
  pendingQuestion?: AskUserQuestion;
  /** Set when a legacy approval-mode session was safely restored as plan. */
  permissionModeMigratedFrom?: "approval";
  /** Currently active Skill names for this session. */
  skillNames?: string[];
  /** Current phase of the Plan-Act workflow. */
  phase?: SessionPhase;
  /** Currently active execution plan. */
  currentPlan?: ExecutionPlan;
  /** Stable project/workspace scope used to prevent cross-project resume. */
  workspaceId?: string;
  /** Session-bound project cwd, equivalent to Harness SessionHeader.cwd. */
  cwd?: string;
  messages: AgentMessage[];
  todos?: PersistedTodoItem[];
  todoVersion?: number;
  /** Todo panel view mode chosen with `/tasks`; restored on resume. */
  todoViewMode?: TodoViewMode;
  runState?: WebRunState | null;
  parentSessionId?: string;
  forkedFromMessage?: number;
  forkedFromMessageId?: string;
  /** Set when this session was created from a Claude Code or Codex transcript. */
  origin?: ForeignSessionOrigin;
  /** TUI-only model connection and role overrides. */
  modelConfig?: TuiModelConfigSnapshot;
  subagentModelConfigs?: Record<string, TuiModelConfigSnapshot>;
  /** Deterministic workspace summary generated once at session start. */
  workspaceSnapshot?: {
    generatedAt: number;
    content: string;
  };
};

/**
 * The subset of a persisted session that the write path needs to decide
 * whether it may append (`createdAt`, workspace scope) and what provenance to
 * preserve. Kept free of `messages` so the events-file header cache never
 * retains a second copy of the transcript.
 */
type SessionRecordHeader = Pick<
  PersistedSession,
  | "id"
  | "createdAt"
  | "workspaceId"
  | "origin"
  | "parentSessionId"
  | "forkedFromMessage"
  | "forkedFromMessageId"
>;

function sessionHeader(session: PersistedSession): SessionRecordHeader {
  return {
    id: session.id,
    createdAt: session.createdAt,
    workspaceId: session.workspaceId,
    origin: session.origin,
    parentSessionId: session.parentSessionId,
    forkedFromMessage: session.forkedFromMessage,
    forkedFromMessageId: session.forkedFromMessageId,
  };
}

/** Lightweight metadata for resume pickers (CLI `--resume`, TUI `/sessions`). */
export type PersistedSessionMeta = {
  id: string;
  createdAt: number;
  lastActiveAt: number;
  modelId?: string;
  /** Whether the transcript contains a user turn; optional for old meta files. */
  hasUserMessage?: boolean;
  messageCount: number;
  parentSessionId?: string;
  forkedFromMessageId?: string;
  workspaceId?: string;
  cwd?: string;
  preview: string;
};

type SessionRetentionRecord = {
  id: string;
  createdAt: number;
  lastActiveAt?: number;
  /** Whether this record should consume one of the retained session slots. */
  capacityEligible?: boolean;
};

function isSessionEvent(value: unknown): value is SessionEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as Partial<SessionEvent>;
  return (
    (event.type === "session_created"
      || event.type === "session_snapshot"
      || (event.type === "session_delta" && Array.isArray((event as Partial<SessionDeltaEvent>).appendedMessages))) &&
    typeof event.sessionId === "string"
  );
}

export type SessionStoreOptions = {
  /** Maximum number of sessions to retain. Default: 100. */
  maxSessions?: number;
  /** Session time-to-live in milliseconds. Default: 30 days. */
  sessionTtlMs?: number;
  /**
   * Number of record events (snapshots + deltas) tolerated in `events.jsonl`
   * before the file is rewritten to keep only the latest snapshot. Mirrors Claude Code's
   * transcript compaction: append-only writes stay cheap, while the file does
   * not grow without bound. Default: 20.
   */
  compactThreshold?: number;
  /** Only expose sessions belonging to this workspace when set. */
  workspaceId?: string;
  /** Store this workspace under a readable project directory. */
  projectPath?: string;
};

const DEFAULT_MAX_SESSIONS = 100;
const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000; // 30 days
const DEFAULT_COMPACT_THRESHOLD = 20;
const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

const MAX_PROJECT_DIRECTORY_BYTES = 200;

/** Build a bounded, readable directory component from an absolute project path. */
export function projectDirectoryName(projectPath: string): string {
  const normalized = path.resolve(projectPath);
  let readable = "";
  for (const character of normalized) {
    if (character === "/" || character === "\\" || character === ":") {
      readable += "-";
      continue;
    }
    const code = character.codePointAt(0)!;
    if (/[<>"|?*]/.test(character) || code < 32) {
      readable += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
      continue;
    }
    readable += character;
  }

  const bounded: string[] = [];
  let bytes = 0;
  for (const character of readable) {
    const size = Buffer.byteLength(character);
    if (bytes + size > MAX_PROJECT_DIRECTORY_BYTES) break;
    bounded.push(character);
    bytes += size;
  }
  return bounded.join("").replace(/^-+|-+$/g, "") || "root";
}

export function projectSessionDirectory(dataDir: string, projectPath: string): string {
  return path.join(path.resolve(dataDir), "projects", projectDirectoryName(projectPath));
}

export function isValidSessionId(sessionId: string): boolean {
  return SESSION_ID_PATTERN.test(sessionId);
}

/**
 * Shared data root for persisted state (sessions, memory, documents).
 * Resolution: AGENT_DATA_DIR env → ~/.mini-agent. Mirrors the server default.
 * `env` is injectable so tests and embedded callers can isolate the root without
 * mutating `process.env`; existing zero-arg callers are unaffected.
 */
export function getDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(
    env.AGENT_DATA_DIR ?? path.join(os.homedir(), ".mini-agent"),
  );
}

/**
 * Canonical form of a workspace path for equality checks. Separators, repeated
 * slashes, trailing slashes and Windows drive-letter case can differ between
 * writers, so sessions are compared by this form instead of the raw string.
 */
export function normalizeWorkspaceId(workspaceId: string): string {
  let normalized = workspaceId.trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (normalized.length > 1 && normalized.endsWith("/") && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  // Windows paths are case-insensitive by default.
  if (/^[A-Za-z]:/.test(normalized)) {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

export function sameWorkspaceId(a: string, b: string): boolean {
  return a === b || normalizeWorkspaceId(a) === normalizeWorkspaceId(b);
}

export class SessionStore {
  private readonly root: string;
  private readonly maxSessions: number;
  private readonly sessionTtlMs: number;
  private readonly compactThreshold: number;
  private readonly workspaceId: string | undefined;
  /** Per-session record-event counters (snapshot + delta) for compaction. */
  private readonly snapshotCounts = new Map<string, number>();
  /**
   * Header of the last known session record, keyed by the events file's
   * (size, mtime).
   *
   * The write path (`create` / `upsert` / `save`) only needs the record's
   * existence, `createdAt`, workspace and fork provenance. It used to obtain
   * them by re-reading and `JSON.parse`-ing the whole `events.jsonl`, which
   * holds up to `compactThreshold` full transcript snapshots. On a long
   * session every checkpoint therefore parsed tens of megabytes on the TUI
   * main thread, and the terminal front end eventually reported "window not
   * responding". Our own writes refresh this cache without parsing; an
   * external write changes size or mtime and falls back to a real parse, so
   * multi-process safety is unchanged.
   */
  private readonly headerCache = new Map<
    string,
    { size: number; mtimeMs: number; header: SessionRecordHeader }
  >();
  /**
   * Last state written by this store, used to turn an append-only history
   * update into a small `session_delta` instead of a full snapshot. The
   * fingerprint guards multi-process writers: an external append forces a
   * self-contained snapshot so a delta never lands on a foreign base.
   */
  private readonly lastPersisted = new Map<
    string,
    { messages: AgentMessage[]; size: number; mtimeMs: number }
  >();

  constructor(dataDir?: string, options: SessionStoreOptions = {}) {
    const configuredRoot = path.resolve(
      dataDir ?? process.env.AGENT_DATA_DIR ?? path.join(os.homedir(), ".mini-agent", "sessions"),
    );
    this.root = options.projectPath
      ? projectSessionDirectory(configuredRoot, options.projectPath)
      : configuredRoot;
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.compactThreshold = options.compactThreshold ?? DEFAULT_COMPACT_THRESHOLD;
    this.workspaceId = options.workspaceId;
  }

  async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true });
  }

  async loadAll(): Promise<Map<string, PersistedSession>> {
    await this.initialize();
    const sessions = new Map<string, PersistedSession>();
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch {
      return sessions;
    }

    for (const name of names) {
      if (!isValidSessionId(name)) continue;
      let parsed = await this.parseEventsFile(name);
      if (parsed && this.isLegacyUnscoped(parsed)) {
        parsed = await this.claimLegacy(parsed);
      }
      if (parsed && this.matchesWorkspace(parsed)) {
        sessions.set(parsed.id, parsed);
      }
    }
    // Evict expired sessions and enforce the cap without letting a
    // system-only bootstrap record displace a conversation that can actually
    // be resumed. Empty records remain counted for compatibility with the
    // existing maxSessions contract.
    await this.evict(sessions);
    return sessions;
  }

  /** Load a single session by id, or undefined when it does not exist. */
  async load(sessionId: string): Promise<PersistedSession | undefined> {
    if (!isValidSessionId(sessionId)) return undefined;
    let session = await this.parseEventsFile(sessionId);
    if (session && this.isLegacyUnscoped(session)) session = await this.claimLegacy(session);
    if (!session || !this.matchesWorkspace(session)) return undefined;
    if (this.isExpired(session)) {
      await this.remove(session.id).catch(() => {});
      return undefined;
    }
    return session;
  }

  /**
   * Lightweight session metadata for resume pickers (CLI `--resume`, TUI
   * `/sessions`). Ordered most-recently-active first.
   */
  async listSessions(): Promise<PersistedSessionMeta[]> {
    await this.initialize();
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch {
      return [];
    }

    const listed = await Promise.all(
      names
        .filter((name) => isValidSessionId(name))
        .map(async (name): Promise<{
          meta?: PersistedSessionMeta;
          record: SessionRetentionRecord;
        } | undefined> => {
          const meta = await this.readMetaFile(name);
          if (meta && this.matchesWorkspace(meta)) {
            const record: SessionRetentionRecord = {
              id: meta.id,
              createdAt: meta.createdAt,
              lastActiveAt: meta.lastActiveAt,
              capacityEligible: meta.hasUserMessage ?? Boolean(meta.preview.trim()),
            };
            // Older metadata has no role information. A non-empty preview is
            // enough to identify a resumable record without reopening it;
            // empty previews, including a system-only marker, fall through to
            // the transcript check. The snapshot is written before meta.json,
            // so this also recovers a user turn when the process stopped
            // between those two writes.
            if (meta.hasUserMessage !== false && (meta.hasUserMessage === true || meta.preview.trim())) {
              return { meta, record };
            }
          }

          // Legacy sessions have no workspace binding (and older metadata may
          // also be unscoped). Read the transcript once so the first workspace
          // that opens the record can claim it safely under the session lock.
          if (!meta || meta.workspaceId === undefined || this.matchesWorkspace(meta)) {
            let session = await this.parseEventsFile(name);
            if (session && this.isLegacyUnscoped(session)) session = await this.claimLegacy(session);
            if (session && this.matchesWorkspace(session)) {
              const hasUserMessage = this.hasUserMessage(session);
              return {
                meta: hasUserMessage ? this.sessionMeta(session) : undefined,
                record: {
                  id: session.id,
                  createdAt: session.createdAt,
                  lastActiveAt: session.lastActiveAt,
                  capacityEligible: hasUserMessage,
                },
              };
            }
          }
          return undefined;
        }),
    );

    const metas: PersistedSessionMeta[] = [];
    const retentionRecords = new Map<string, SessionRetentionRecord>();
    for (const entry of listed) {
      if (!entry) continue;
      retentionRecords.set(entry.record.id, entry.record);
      if (entry.meta) metas.push(entry.meta);
    }

    const retention = this.retainSessionIds(retentionRecords.values());
    await Promise.all(retention.evictedIds.map((id) => this.remove(id).catch(() => {})));
    return metas
      .filter((meta) => retention.retainedIds.has(meta.id))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  /**
   * Remove sessions that exceed TTL or the max session count.
   * Deletes evicted sessions from disk and mutates the provided map.
   */
  async evict(sessions: Map<string, PersistedSession>): Promise<string[]> {
    const retention = this.retainSessionIds(
      [...sessions.values()].map((session) => ({
        ...session,
        capacityEligible: session.messages.length === 0 || this.hasUserMessage(session),
      })),
    );
    for (const id of retention.evictedIds) sessions.delete(id);
    await Promise.all(retention.evictedIds.map((id) => this.remove(id).catch(() => {})));
    return retention.evictedIds;
  }

  async create(session: PersistedSession): Promise<void> {
    this.assertSessionId(session.id);
    await this.withSessionLock(session.id, async () => {
      if (await this.readSessionHeader(session.id)) {
        throw new Error(`Session already exists: ${session.id}`);
      }
      await this.createLocked(session);
    });
  }

  /**
   * Atomically create or update a session. Entry points use this for both
   * turn-start recovery checkpoints and turn-end snapshots, so a first write
   * cannot race another process into duplicate session_created records.
   */
  async upsert(session: PersistedSession): Promise<PersistedSession> {
    this.assertSessionId(session.id);
    let persisted: PersistedSession = session;
    await this.withSessionLock(session.id, async () => {
      const existing = await this.readSessionHeader(session.id);
      if (existing) {
        this.assertWritable(existing, session.id);
        persisted = {
          ...session,
          createdAt: existing.createdAt,
          workspaceId: session.workspaceId ?? existing.workspaceId ?? this.workspaceId,
          origin: session.origin ?? existing.origin,
          parentSessionId: session.parentSessionId ?? existing.parentSessionId,
          forkedFromMessage: session.forkedFromMessage ?? existing.forkedFromMessage,
          forkedFromMessageId: session.forkedFromMessageId ?? existing.forkedFromMessageId,
        };
        await this.saveLocked(persisted);
        return;
      }
      persisted = {
        ...session,
        workspaceId: session.workspaceId ?? this.workspaceId,
      };
      await this.createLocked(persisted);
    });
    return persisted;
  }

  /** Import a legacy session without making migration look like new activity. */
  async importSession(session: PersistedSession): Promise<PersistedSession> {
    this.assertSessionId(session.id);
    let imported = session;
    await this.withSessionLock(session.id, async () => {
      const existing = await this.parseEventsFile(session.id);
      if (existing) {
        imported = existing;
        return;
      }
      imported = {
        ...session,
        lastActiveAt: session.lastActiveAt ?? session.createdAt,
        workspaceId: this.workspaceId ?? session.workspaceId,
      };
      await this.createLocked(imported, false);
    });
    return imported;
  }

  private async createLocked(session: PersistedSession, updateActivity = true): Promise<void> {
    this.snapshotCounts.set(session.id, 0);
    await this.append({
      type: "session_created",
      sessionId: session.id,
      createdAt: session.createdAt,
      modelId: session.modelId,
      thinkingLevel: session.thinkingLevel,
      thinkingMode: session.thinkingMode,
      permissionMode: session.permissionMode,
      pendingModeRequest: session.pendingModeRequest,
      pendingQuestion: session.pendingQuestion,
      skillNames: session.skillNames,
      phase: session.phase,
      currentPlan: session.currentPlan,
      todos: session.todos,
      todoVersion: session.todoVersion,
      todoViewMode: session.todoViewMode,
      parentSessionId: session.parentSessionId,
      forkedFromMessage: session.forkedFromMessage,
      forkedFromMessageId: session.forkedFromMessageId,
      workspaceId: session.workspaceId ?? this.workspaceId,
      cwd: session.cwd,
      origin: session.origin,
      modelConfig: session.modelConfig,
      subagentModelConfigs: session.subagentModelConfigs,
      workspaceSnapshot: session.workspaceSnapshot,
    });
    await this.rememberHeader(session.id, session);
    await this.saveLocked(session, updateActivity);
  }

  async save(session: PersistedSession): Promise<void> {
    this.assertSessionId(session.id);
    await this.withSessionLock(session.id, async () => {
      const existing = await this.readSessionHeader(session.id);
      if (existing) this.assertWritable(existing, session.id);
      await this.saveLocked(session);
    });
  }

  private async saveLocked(session: PersistedSession, updateActivity = true): Promise<void> {
    this.ensureMessageIds(session.messages);
    const lastActiveAt = updateActivity
      ? Date.now()
      : session.lastActiveAt ?? session.createdAt;
    const previous = this.lastPersisted.get(session.id);
    const canDelta = previous !== undefined
      && this.isAppendOnly(previous.messages, session.messages)
      && await this.matchesPersistedFingerprint(session.id, previous);
    const event = canDelta
      ? this.deltaEvent(
        { ...session, lastActiveAt },
        lastActiveAt,
        session.messages.slice(previous!.messages.length),
      )
      : this.snapshotEvent({ ...session, lastActiveAt });
    await this.append(event);
    // Refresh the base before meta/compaction so a failure after the append
    // cannot make the next save replay these messages as another delta.
    await this.rememberPersisted(session.id, session);
    await this.writeMeta(this.sessionMeta({ ...session, lastActiveAt }));
    // Our own append just changed the file fingerprint; refresh it here so the
    // next checkpoint can use the cached header instead of re-parsing every
    // snapshot in the log.
    await this.rememberHeader(session.id, { ...session, lastActiveAt });
    // Keep the append-only log bounded (Claude Code-style transcript compaction).
    const count = (this.snapshotCounts.get(session.id) ?? 0) + 1;
    this.snapshotCounts.set(session.id, count);
    if (count >= this.compactThreshold) {
      await this.compactLocked({ ...session, lastActiveAt });
    }
  }

  /**
   * Rewrite `events.jsonl` keeping only the latest snapshot. Append-only
   * writes stay the fast path; compaction is the rare exception.
   */
  async compact(session: PersistedSession): Promise<void> {
    this.assertSessionId(session.id);
    await this.withSessionLock(session.id, () => this.compactLocked(session));
  }

  private async compactLocked(session: PersistedSession): Promise<void> {
    this.ensureMessageIds(session.messages);
    const directory = path.join(this.root, session.id);
    await mkdir(directory, { recursive: true });
    const snapshot = JSON.stringify(this.snapshotEvent(session));
    await this.writeAtomic(path.join(directory, "events.jsonl"), `${snapshot}\n`);
    await this.writeMeta(this.sessionMeta(session));
    this.snapshotCounts.set(session.id, 1);
    await this.rememberHeader(session.id, session);
    await this.rememberPersisted(session.id, session);
  }

  async clearMessages(sessionId: string, session: PersistedSession): Promise<void> {
    const clearedSession: PersistedSession = { ...session, messages: [] };
    await this.save(clearedSession);
  }

  async remove(sessionId: string): Promise<void> {
    this.assertSessionId(sessionId);
    await this.withSessionLock(sessionId, async () => {
      this.snapshotCounts.delete(sessionId);
      this.headerCache.delete(sessionId);
      this.lastPersisted.delete(sessionId);
      await rm(path.join(this.root, sessionId), { recursive: true, force: true });
    });
  }

  private snapshotEvent(session: PersistedSession): SessionSnapshotEvent {
    return {
      type: "session_snapshot",
      sessionId: session.id,
      createdAt: session.createdAt,
      lastActiveAt: session.lastActiveAt ?? Date.now(),
      modelId: session.modelId,
      thinkingLevel: session.thinkingLevel,
      thinkingMode: session.thinkingMode,
      permissionMode: session.permissionMode,
      pendingModeRequest: session.pendingModeRequest,
      pendingQuestion: session.pendingQuestion,
      skillNames: session.skillNames,
      phase: session.phase,
      messages: session.messages,
      todos: session.todos,
      todoVersion: session.todoVersion,
      todoViewMode: session.todoViewMode,
      runState: session.runState ?? null,
      parentSessionId: session.parentSessionId,
      forkedFromMessage: session.forkedFromMessage,
      forkedFromMessageId: session.forkedFromMessageId,
      workspaceId: session.workspaceId ?? this.workspaceId,
      cwd: session.cwd,
      origin: session.origin,
      modelConfig: session.modelConfig,
      subagentModelConfigs: session.subagentModelConfigs,
      workspaceSnapshot: session.workspaceSnapshot,
      // null is intentional: it clears a previously persisted plan.
      currentPlan: session.currentPlan ?? null,
    };
  }

  private deltaEvent(
    session: PersistedSession,
    lastActiveAt: number,
    appendedMessages: AgentMessage[],
  ): SessionDeltaEvent {
    const snapshot = this.snapshotEvent({ ...session, lastActiveAt });
    const { type: _type, messages: _messages, ...fields } = snapshot;
    return {
      type: "session_delta",
      ...fields,
      appendedMessages,
    };
  }

  /**
   * Merge one snapshot or delta onto the current record.
   *
   * Shared by both event types so a delta cannot silently drift from the
   * snapshot merge rules (pending cards clearing, `null` plan/run-state
   * clearing, and fallback fields).
   */
  private applySnapshotEvent(
    current: PersistedSession | undefined,
    parsed: SessionSnapshotEvent | SessionDeltaEvent,
    messages: AgentMessage[],
  ): PersistedSession {
    return {
      id: parsed.sessionId,
      createdAt: parsed.createdAt,
      lastActiveAt: parsed.lastActiveAt ?? current?.lastActiveAt,
      modelId: parsed.modelId ?? current?.modelId,
      thinkingLevel: parsed.thinkingLevel ?? current?.thinkingLevel,
      thinkingMode: parsed.thinkingMode ?? current?.thinkingMode,
      permissionMode: isPermissionMode(parsed.permissionMode) ? parsed.permissionMode : isPermissionMode(current?.permissionMode) ? current.permissionMode : undefined,
      ...((parsed as { permissionMode?: unknown }).permissionMode === "approval" || current?.permissionModeMigratedFrom === "approval"
        ? { permissionModeMigratedFrom: "approval" as const }
        : {}),
      skillNames: parsed.skillNames ?? current?.skillNames,
      // A newer snapshot/delta that resolved the request omits the field,
      // which must clear the older pending card rather than keep it alive.
      pendingModeRequest: parsed.pendingModeRequest,
      pendingQuestion: parsed.pendingQuestion,
      phase: parsed.phase ?? current?.phase,
      currentPlan: parsed.currentPlan === null ? undefined : parsed.currentPlan ?? current?.currentPlan,
      messages,
      todos: parsed.todos ?? current?.todos ?? [],
      todoVersion: parsed.todoVersion ?? current?.todoVersion ?? 0,
      // Unknown/missing values keep the previous record instead of throwing,
      // so restoring a session written before the field existed is a no-op.
      todoViewMode: isTodoViewMode(parsed.todoViewMode)
        ? parsed.todoViewMode
        : isTodoViewMode(current?.todoViewMode) ? current.todoViewMode : undefined,
      runState: parsed.runState === null ? undefined : (parsed.runState ?? current?.runState),
      parentSessionId: parsed.parentSessionId ?? current?.parentSessionId,
      forkedFromMessage: parsed.forkedFromMessage ?? current?.forkedFromMessage,
      forkedFromMessageId: parsed.forkedFromMessageId ?? current?.forkedFromMessageId,
      workspaceId: parsed.workspaceId ?? current?.workspaceId,
      cwd: parsed.cwd ?? current?.cwd,
      origin: parsed.origin ?? current?.origin,
      modelConfig: parsed.modelConfig ?? current?.modelConfig,
      subagentModelConfigs: parsed.subagentModelConfigs ?? current?.subagentModelConfigs,
      workspaceSnapshot: parsed.workspaceSnapshot ?? current?.workspaceSnapshot,
    };
  }

  private async parseEventsFile(name: string): Promise<PersistedSession | undefined> {
    const filePath = path.join(this.root, name, "events.jsonl");
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch {
      return undefined;
    }

    let current: PersistedSession | undefined;
    let snapshotCount = 0;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!isSessionEvent(parsed) || parsed.sessionId !== name) continue;
        if (parsed.type === "session_created") {
          current ??= {
            id: parsed.sessionId,
            createdAt: parsed.createdAt,
            modelId: parsed.modelId,
            thinkingLevel: parsed.thinkingLevel,
            thinkingMode: parsed.thinkingMode,
            permissionMode: isPermissionMode(parsed.permissionMode) ? parsed.permissionMode : "plan",
            ...((parsed as { permissionMode?: unknown }).permissionMode === "approval"
              ? { permissionModeMigratedFrom: "approval" as const }
              : {}),
            skillNames: parsed.skillNames,
            pendingModeRequest: parsed.pendingModeRequest,
            pendingQuestion: parsed.pendingQuestion,
            phase: parsed.phase,
            currentPlan: parsed.currentPlan,
            messages: [],
            todos: parsed.todos ?? [],
            todoVersion: parsed.todoVersion ?? 0,
            parentSessionId: parsed.parentSessionId,
            forkedFromMessage: parsed.forkedFromMessage,
            forkedFromMessageId: parsed.forkedFromMessageId,
            workspaceId: parsed.workspaceId,
            cwd: parsed.cwd,
            origin: parsed.origin,
            modelConfig: parsed.modelConfig,
            subagentModelConfigs: parsed.subagentModelConfigs,
            workspaceSnapshot: parsed.workspaceSnapshot,
          };
        } else if (parsed.type === "session_snapshot" && Array.isArray(parsed.messages)) {
          snapshotCount += 1;
          current = this.applySnapshotEvent(current, parsed, parsed.messages);
        } else if (parsed.type === "session_delta" && Array.isArray(parsed.appendedMessages)) {
          if (!current) continue;
          snapshotCount += 1;
          current = this.applySnapshotEvent(current, parsed, [...current.messages, ...parsed.appendedMessages]);
        }
      } catch {
        // Ignore one malformed JSONL record and recover later snapshots.
      }
    }
    if (!current) return undefined;
    this.snapshotCounts.set(name, snapshotCount);
    this.ensureMessageIds(current.messages);
    await this.rememberHeader(name, current);
    await this.rememberPersisted(name, current);
    return current;
  }

  /**
   * Header-only read for the write path.
   *
   * `save` / `upsert` / `create` only need the record's existence and
   * provenance, but used to call `parseEventsFile` and therefore parse every
   * snapshot in the append-only log on every checkpoint. The fingerprint cache
   * is refreshed by our own writes; an external writer changes size/mtime and
   * falls back to the full parse.
   */
  private async readSessionHeader(name: string): Promise<SessionRecordHeader | undefined> {
    const filePath = path.join(this.root, name, "events.jsonl");
    let fileStat: Awaited<ReturnType<typeof stat>>;
    try {
      fileStat = await stat(filePath);
    } catch {
      this.headerCache.delete(name);
      return undefined;
    }
    const cached = this.headerCache.get(name);
    if (cached && cached.size === fileStat.size && cached.mtimeMs === fileStat.mtimeMs) {
      return cached.header;
    }
    const parsed = await this.parseEventsFile(name);
    return parsed ? sessionHeader(parsed) : undefined;
  }

  /** Refresh the fingerprint cache after a write this store performed. */
  private async rememberHeader(name: string, session: PersistedSession): Promise<void> {
    try {
      const fileStat = await stat(path.join(this.root, name, "events.jsonl"));
      this.headerCache.set(name, {
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
        header: sessionHeader(session),
      });
    } catch {
      this.headerCache.delete(name);
    }
  }

  /** True when `messages` only appended to the previously persisted array. */
  private isAppendOnly(previous: readonly AgentMessage[], messages: readonly AgentMessage[]): boolean {
    if (messages.length < previous.length) return false;
    for (let index = 0; index < previous.length; index++) {
      if (previous[index] !== messages[index]) return false;
    }
    return true;
  }

  /** Guard against appending a delta on top of another process's write. */
  private async matchesPersistedFingerprint(
    name: string,
    previous: { size: number; mtimeMs: number },
  ): Promise<boolean> {
    try {
      const fileStat = await stat(path.join(this.root, name, "events.jsonl"));
      return fileStat.size === previous.size && fileStat.mtimeMs === previous.mtimeMs;
    } catch {
      return false;
    }
  }

  private async rememberPersisted(name: string, session: PersistedSession): Promise<void> {
    try {
      const fileStat = await stat(path.join(this.root, name, "events.jsonl"));
      this.lastPersisted.set(name, {
        messages: [...session.messages],
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
      });
    } catch {
      this.lastPersisted.delete(name);
    }
  }

  private async append(event: SessionEvent): Promise<void> {
    const directory = path.join(this.root, event.sessionId);
    const eventsPath = path.join(directory, "events.jsonl");
    await mkdir(directory, { recursive: true });
    await appendFile(
      eventsPath,
      `${JSON.stringify(event)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    await chmod(eventsPath, 0o600).catch(() => {});
  }

  private matchesWorkspace(session: { workspaceId?: string }): boolean {
    if (this.workspaceId === undefined) return true;
    return session.workspaceId !== undefined && sameWorkspaceId(session.workspaceId, this.workspaceId);
  }

  private isLegacyUnscoped(session: { workspaceId?: string }): boolean {
    return this.workspaceId !== undefined && session.workspaceId === undefined;
  }

  private assertWritable(session: { workspaceId?: string }, sessionId: string): void {
    if (!this.matchesWorkspace(session) && !this.isLegacyUnscoped(session)) {
      throw new Error(`Cannot write session from another workspace: ${sessionId}`);
    }
  }

  /**
   * Older releases stored sessions in one global directory without a scope.
   * There is no historical workspace value to recover, so the first scoped
   * process that opens such a session claims it. The lock and compacted
   * snapshot make that claim visible to other processes before they resume it.
   */
  private async claimLegacy(session: PersistedSession): Promise<PersistedSession> {
    if (this.workspaceId === undefined || session.workspaceId !== undefined) return session;
    return this.withSessionLock(session.id, async () => {
      const latest = await this.parseEventsFile(session.id);
      if (!latest || latest.workspaceId !== undefined) return latest ?? session;
      const claimed = { ...latest, workspaceId: this.workspaceId };
      await this.compactLocked(claimed);
      return claimed;
    });
  }

  private sessionMeta(session: PersistedSession): PersistedSessionMeta {
    const firstUser = session.messages.find((message) => message.role === "user");
    return {
      id: session.id,
      createdAt: session.createdAt,
      lastActiveAt: session.lastActiveAt ?? session.createdAt,
      modelId: session.modelId,
      hasUserMessage: firstUser !== undefined,
      messageCount: session.messages.filter((message) => message.role !== "system").length,
      parentSessionId: session.parentSessionId,
      forkedFromMessageId: session.forkedFromMessageId,
      workspaceId: session.workspaceId ?? this.workspaceId,
      cwd: session.cwd,
      preview: firstUser ? contentAsString(firstUser.content).slice(0, 80) : "",
    };
  }

  private async readMetaFile(name: string): Promise<PersistedSessionMeta | undefined> {
    try {
      const value = JSON.parse(
        await readFile(path.join(this.root, name, "meta.json"), "utf8"),
      ) as Partial<PersistedSessionMeta>;
      if (
        value.id !== name ||
        typeof value.createdAt !== "number" ||
        typeof value.lastActiveAt !== "number" ||
        typeof value.messageCount !== "number" ||
        typeof value.preview !== "string"
      ) return undefined;
      return {
        id: value.id,
        createdAt: value.createdAt,
        lastActiveAt: value.lastActiveAt,
        modelId: value.modelId,
        hasUserMessage: typeof value.hasUserMessage === "boolean" ? value.hasUserMessage : undefined,
        messageCount: value.messageCount,
        parentSessionId: value.parentSessionId,
        forkedFromMessageId: value.forkedFromMessageId,
        workspaceId: value.workspaceId,
        preview: value.preview,
      };
    } catch {
      return undefined;
    }
  }

  private hasUserMessage(session: PersistedSession): boolean {
    return session.messages.some((message) => message.role === "user");
  }

  private async writeMeta(meta: PersistedSessionMeta): Promise<void> {
    await this.writeAtomic(
      path.join(this.root, meta.id, "meta.json"),
      `${JSON.stringify(meta)}\n`,
    );
  }

  /**
   * Backfill IDs for old transcripts and for callers that build messages
   * directly. The content plus visible position makes legacy IDs repeatable
   * across loads while preserving explicitly assigned IDs.
   */
  private ensureMessageIds(messages: AgentMessage[]): void {
    const seen = new Set<string>();
    for (const [index, message] of messages.entries()) {
      let id = message.id;
      if (!id || seen.has(id)) {
        const fingerprint = JSON.stringify({
          index,
          role: message.role,
          content: message.content,
          ...(message.role === "assistant" ? { toolCalls: message.toolCalls, thinking: message.thinking } : {}),
          ...(message.role === "tool"
            ? { toolCallId: message.toolCallId, name: message.name, isError: message.isError }
            : {}),
        });
        id = `msg_${createHash("sha256").update(fingerprint).digest("hex").slice(0, 24)}`;
        let suffix = 1;
        while (seen.has(id)) id = `${id}-${suffix++}`;
        message.id = id;
      }
      seen.add(id);
    }
  }

  private retainSessionIds(
    records: Iterable<SessionRetentionRecord>,
  ): {
    retainedIds: Set<string>;
    evictedIds: string[];
  } {
    const candidates = [...records];
    const now = Date.now();
    const active = candidates.filter((record) => {
      return !this.isExpired(record, now);
    });
    const activeIds = new Set(active.map((record) => record.id));
    const evictedIds = candidates
      .filter((record) => !activeIds.has(record.id))
      .map((record) => record.id);
    const capacityCandidates = active.filter((record) => record.capacityEligible !== false);
    if (capacityCandidates.length > this.maxSessions) {
      const excess = [...capacityCandidates]
        .sort((a, b) => {
          const aLastActiveAt = a.lastActiveAt ?? a.createdAt;
          const bLastActiveAt = b.lastActiveAt ?? b.createdAt;
          return aLastActiveAt - bLastActiveAt;
        })
        .slice(0, capacityCandidates.length - this.maxSessions);
      evictedIds.push(...excess.map((record) => record.id));
    }
    const evictedSet = new Set(evictedIds);
    return {
      retainedIds: new Set(active.filter((record) => !evictedSet.has(record.id)).map((record) => record.id)),
      evictedIds,
    };
  }

  private isExpired(
    record: { createdAt: number; lastActiveAt?: number },
    now = Date.now(),
  ): boolean {
    const lastActiveAt = record.lastActiveAt ?? record.createdAt;
    return now - lastActiveAt > this.sessionTtlMs;
  }

  private async writeAtomic(filePath: string, contents: string): Promise<void> {
    const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await writeFile(tempPath, contents, { encoding: "utf8", mode: 0o600 });
      await rename(tempPath, filePath);
      await chmod(filePath, 0o600).catch(() => {});
    } finally {
      await rm(tempPath, { force: true }).catch(() => {});
    }
  }

  private async withSessionLock<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    this.assertSessionId(sessionId);
    const directory = path.join(this.root, sessionId);
    const lockPath = path.join(directory, ".lock");
    await mkdir(directory, { recursive: true });
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    while (true) {
      try {
        await mkdir(lockPath);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          const lockStat = await stat(lockPath);
          if (Date.now() - lockStat.mtimeMs > LOCK_STALE_MS) {
            await rm(lockPath, { recursive: true, force: true });
            continue;
          }
        } catch {
          // The owner may have released the lock between mkdir and stat.
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for session lock: ${sessionId}`);
        }
        await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
      }
    }
    try {
      const heartbeat = setInterval(() => {
        void utimes(lockPath, new Date(), new Date()).catch(() => {});
      }, Math.max(1_000, Math.floor(LOCK_STALE_MS / 3)));
      heartbeat.unref?.();
      try {
        return await operation();
      } finally {
        clearInterval(heartbeat);
      }
    } finally {
      await rm(lockPath, { recursive: true, force: true }).catch(() => {});
    }
  }

  private assertSessionId(sessionId: string): void {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`Invalid session id: ${sessionId}`);
    }
  }
}
