/**
 * Archiving for finished sub-agent task records.
 *
 * `.subagent-tasks/` keeps one JSON file per task and nothing ever removes
 * them, so the directory grows without bound. Archiving moves *terminal*
 * records into `.subagent-tasks/archive/<YYYY-MM>/` with a plain `rename()`
 * (atomic, zero-copy on the same filesystem), which keeps the live scan
 * directory small without destroying history.
 *
 * The live registry only reads `sub_[0-9a-f-]{36}.json` files directly inside
 * the storage root, so archived records are invisible to it by construction —
 * no registry changes are required.
 *
 * Deliberately conservative: a record is archived only when it is terminal,
 * has a parseable `endedAt`, is older than the threshold, holds no lock, and
 * has no undelivered background wake. Anything ambiguous is skipped and
 * reported, never guessed at.
 */
import { chmod, copyFile, lstat, mkdir, readdir, readFile, rename, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { SubagentTaskRecord, SubagentTaskStatus } from "./task-registry.ts";

/** Sub-directory (inside the storage root) that holds archived records. */
export const ARCHIVE_DIR = "archive";

/** Default age, in days, before a terminal record becomes archivable. */
export const DEFAULT_ARCHIVE_DAYS = 30;

/**
 * Statuses that may be archived. `interrupted` is excluded on purpose: those
 * tasks can still be restarted via `claimInterruptedForRestart`, so moving them
 * away would silently drop a resumable task. `queued`/`running` are live.
 */
export const ARCHIVABLE_STATUSES: readonly SubagentTaskStatus[] = ["completed", "failed", "cancelled"];

const TASK_FILE = /^sub_[a-f0-9-]{36}\.json$/i;
const TASK_ID = /^sub_[a-f0-9-]{36}$/i;
const MONTH_DIR = /^\d{4}-\d{2}$/;

export type ArchiveCandidate = {
  taskId: string;
  status: SubagentTaskStatus;
  endedAt: string;
  from: string;
  to: string;
};

export type ArchiveSkip = {
  file: string;
  reason: string;
};

export type ArchiveResult = {
  storageRoot: string;
  archiveRoot: string;
  thresholdDays: number;
  dryRun: boolean;
  candidates: ArchiveCandidate[];
  archived: ArchiveCandidate[];
  skipped: ArchiveSkip[];
  failures: { file: string; error: string }[];
};

export type ArchiveOptions = {
  /** Minimum age in days. Defaults to `DEFAULT_ARCHIVE_DAYS`. */
  olderThanDays?: number;
  /** Plan only: report candidates without touching the filesystem. */
  dryRun?: boolean;
  /** Clock override for deterministic tests. */
  now?: Date;
  /** Statuses eligible for archiving. Defaults to `ARCHIVABLE_STATUSES`. */
  statuses?: readonly SubagentTaskStatus[];
};

/** Resolve the threshold from `MINI_AGENT_ARCHIVE_DAYS`, else the default. */
export function resolveArchiveDays(env: Record<string, string | undefined> = process.env): number {
  const raw = env["MINI_AGENT_ARCHIVE_DAYS"]?.trim();
  if (raw && /^\d+$/.test(raw)) return Number(raw);
  return DEFAULT_ARCHIVE_DAYS;
}

/** `YYYY-MM` bucket for an `endedAt` timestamp, or undefined when unusable. */
export function archiveMonth(endedAt: string): string | undefined {
  const parsed = Date.parse(endedAt);
  if (!Number.isFinite(parsed)) return undefined;
  const month = new Date(parsed).toISOString().slice(0, 7);
  return MONTH_DIR.test(month) ? month : undefined;
}

/** True when a background wake is still owed to the user for this record. */
function hasUndeliveredWake(record: SubagentTaskRecord): boolean {
  return Boolean(
    record.runInBackground
      && !record.wakeDelivered
      && !record.wakeSuppressed
      && !record.completionConsumed
      && !record.blockWaited,
  );
}

/** Validate one candidate file and produce its archive plan, or a skip reason. */
async function planRecord(
  storageRoot: string,
  file: string,
  statuses: readonly SubagentTaskStatus[],
  cutoffMs: number,
): Promise<{ candidate: ArchiveCandidate } | { skip: ArchiveSkip }> {
  const from = join(storageRoot, file);
  const skip = (reason: string) => ({ skip: { file, reason } });

  const fileStat = await lstat(from).catch(() => undefined);
  if (!fileStat) return skip("stat failed");
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) return skip("not a regular file");
  // A live writer holds `<task>.json.lock`; never move a file mid-write.
  if (await lstat(`${from}.lock`).catch(() => undefined)) return skip("locked by a writer");

  const parsed = await readFile(from, "utf8")
    .then((text) => JSON.parse(text) as SubagentTaskRecord)
    .catch(() => undefined);
  if (!parsed) return skip("unreadable or invalid JSON");
  if (!TASK_ID.test(parsed.taskId) || parsed.taskId !== file.slice(0, -5)) return skip("taskId does not match filename");
  if (!statuses.includes(parsed.status)) return skip(`status ${parsed.status} is not archivable`);
  if (!parsed.endedAt) return skip("missing endedAt");
  const endedMs = Date.parse(parsed.endedAt);
  if (!Number.isFinite(endedMs)) return skip("unparseable endedAt");
  if (endedMs > cutoffMs) return skip("younger than the threshold");
  if (hasUndeliveredWake(parsed)) return skip("background wake not delivered yet");
  // Worktree bookkeeping reads these records by task id (GC reclaims the
  // directory, subagent_merge merges the branch). Archiving one that still has
  // such work pending would make that work unreachable.
  if (parsed.worktreePath && !parsed.worktreeReclaimed) return skip("worktree not reclaimed yet");
  if (parsed.worktreeBranch && !parsed.worktreeMerged) return skip("worktree branch not merged yet");
  const month = archiveMonth(parsed.endedAt);
  if (!month) return skip("unparseable endedAt");

  return {
    candidate: {
      taskId: parsed.taskId,
      status: parsed.status,
      endedAt: parsed.endedAt,
      from,
      to: join(storageRoot, ARCHIVE_DIR, month, file),
    },
  };
}

/** Move one file, falling back to copy+unlink across filesystem boundaries. */
async function moveFile(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  try {
    await rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await copyFile(from, to);
    await chmod(to, 0o600).catch(() => undefined);
    await unlink(from);
  }
}

/**
 * Archive terminal records older than `olderThanDays`.
 *
 * `dryRun` (the default) only reports what would move. Real runs move files one
 * by one and collect per-file failures instead of aborting the batch.
 */
export async function archiveTerminalRecords(
  storageRoot: string,
  options: ArchiveOptions = {},
): Promise<ArchiveResult> {
  const thresholdDays = options.olderThanDays ?? DEFAULT_ARCHIVE_DAYS;
  const dryRun = options.dryRun ?? true;
  const statuses = options.statuses ?? ARCHIVABLE_STATUSES;
  const now = options.now ?? new Date();
  const cutoffMs = now.getTime() - thresholdDays * 24 * 60 * 60 * 1000;
  const archiveRoot = join(storageRoot, ARCHIVE_DIR);

  const result: ArchiveResult = {
    storageRoot,
    archiveRoot,
    thresholdDays,
    dryRun,
    candidates: [],
    archived: [],
    skipped: [],
    failures: [],
  };

  const entries = await readdir(storageRoot, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });

  for (const entry of entries) {
    if (!entry.isFile() || !TASK_FILE.test(entry.name)) continue;
    const planned = await planRecord(storageRoot, entry.name, statuses, cutoffMs);
    if ("skip" in planned) {
      result.skipped.push(planned.skip);
      continue;
    }
    result.candidates.push(planned.candidate);
  }

  if (dryRun) return result;

  for (const candidate of result.candidates) {
    try {
      await moveFile(candidate.from, candidate.to);
      result.archived.push(candidate);
    } catch (error) {
      result.failures.push({
        file: basename(candidate.from),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}

export type ArchivedRecord = {
  taskId: string;
  month: string;
  path: string;
};

/** List archived record files, optionally restricted to one `YYYY-MM` bucket. */
export async function listArchivedRecords(
  storageRoot: string,
  month?: string,
): Promise<ArchivedRecord[]> {
  const archiveRoot = join(storageRoot, ARCHIVE_DIR);
  const months = month ? [month] : await readdir(archiveRoot).catch(() => [] as string[]);
  const records: ArchivedRecord[] = [];
  for (const bucket of months) {
    if (!MONTH_DIR.test(bucket)) continue;
    const dir = join(archiveRoot, bucket);
    const files = await readdir(dir).catch(() => [] as string[]);
    for (const file of files) {
      if (!TASK_FILE.test(file)) continue;
      records.push({ taskId: file.slice(0, -5), month: bucket, path: join(dir, file) });
    }
  }
  return records.sort((a, b) => a.month.localeCompare(b.month) || a.taskId.localeCompare(b.taskId));
}

/**
 * Move one archived record back into the live storage root. Refuses to clobber
 * an existing live file, so a restore can never overwrite a newer record.
 */
export async function restoreArchivedTask(
  storageRoot: string,
  taskId: string,
): Promise<{ restored: string } | { error: string }> {
  if (!TASK_ID.test(taskId)) return { error: `not a task id: ${taskId}` };
  const archived = (await listArchivedRecords(storageRoot)).find((record) => record.taskId === taskId);
  if (!archived) return { error: `no archived record for ${taskId}` };
  const target = join(storageRoot, `${taskId}.json`);
  if (await lstat(target).catch(() => undefined)) return { error: `a live record already exists at ${target}` };
  await moveFile(archived.path, target);
  return { restored: target };
}
