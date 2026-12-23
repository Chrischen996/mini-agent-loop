import { copyFile, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";

const execFileAsync = promisify(execFile);
const GIT_CONFIG_NULL = process.platform === "win32" ? "NUL" : os.devNull;

export type GitStatus = {
  root: string;
  branch: string;
  head: string;
  dirty: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
};

export type GitChangedFile = {
  path: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
};

export type GitCheckpoint = {
  id: string;
  label: string;
  root: string;
  branch: string;
  head: string;
  snapshot: string;
  /** Index tree at checkpoint time, so undo preserves staged vs unstaged state. */
  indexSnapshot?: string;
  /** Non-ignored files that were untracked at checkpoint time. */
  untrackedPaths?: string[];
  createdAt: number;
};

export type IsolatedBranch = {
  branch: string;
  path: string;
  base: string;
};

type GitCheckpointStore = {
  version: 1;
  checkpoints: Record<string, GitCheckpoint>;
};

function safeLabel(value: string): string {
  const label = value.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return label.slice(0, 48) || "checkpoint";
}

async function runGit(root: string, args: string[], options: { env?: NodeJS.ProcessEnv; maxBuffer?: number } = {}): Promise<string> {
  // `--no-optional-locks` stops read-only commands (`status`, `diff`) from
  // opportunistically refreshing `.git/index`: that refresh takes the real
  // index lock, so a status racing a checkpoint's `write-tree` made one of
  // them fail with `Unable to create '.git/index.lock'`. Commands that
  // genuinely need the index still take the lock, and those are serialized
  // through `withIndexLock` below.
  const result = await execFileAsync(
    "git",
    ["--no-optional-locks", "-c", "core.autocrlf=false", "-C", root, ...args],
    {
    cwd: root,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_GLOBAL: GIT_CONFIG_NULL,
      GIT_CONFIG_NOSYSTEM: "1",
      ...options.env,
    },
    maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
  });
  return result.stdout;
}

async function repositoryRoot(cwd: string): Promise<string> {
  const root = (await runGit(cwd, ["rev-parse", "--show-toplevel"])).trim();
  if (!root) throw new Error("Not inside a Git repository");
  return path.resolve(root);
}

/**
 * Per-repository queue for commands that mutate `.git/index`.
 *
 * `git write-tree` refreshes and locks the *real* index, so two concurrent
 * callers — two isolated branches, a checkpoint racing an isolation, or two
 * sub-agents in the same repo — make one of them die with
 * `Unable to create '.git/index.lock': File exists`. Git offers no retry for
 * that case, so serialize in-process per repository root. Commands that use a
 * private `GIT_INDEX_FILE` are unaffected and stay parallel.
 *
 * The map is keyed by resolved root. An entry is removed once its queue is idle;
 * it is kept while a later caller is still waiting, so a queued tail is never
 * replaced. This queue is per process only: separate processes can still race on
 * `.git/index.lock`.
 */
const indexQueues = new Map<string, Promise<void>>();

async function withIndexLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  const key = path.resolve(root);
  const previous = indexQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => gate);
  indexQueues.set(key, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    // Only the last waiter clears the entry; a later caller would otherwise
    // start a fresh chain and lose the ordering guarantee above.
    if (indexQueues.get(key) === tail) indexQueues.delete(key);
  }
}

async function readStore(root: string, checkpointDir: string): Promise<GitCheckpointStore> {
  const storePath = checkpointStorePath(root, checkpointDir);
  try {
    const parsed = JSON.parse(await readFile(storePath, "utf8")) as Partial<GitCheckpointStore>;
    if (parsed.version === 1 && parsed.checkpoints && typeof parsed.checkpoints === "object") {
      return { version: 1, checkpoints: parsed.checkpoints as Record<string, GitCheckpoint> };
    }
  } catch {
    // A missing or malformed local index does not make Git unusable.
  }
  return { version: 1, checkpoints: {} };
}

async function writeStore(root: string, checkpointDir: string, store: GitCheckpointStore): Promise<void> {
  const file = checkpointStorePath(root, checkpointDir);
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  await (await import("node:fs/promises")).rename(temporary, file);
}

const STORE_LOCK_RETRY_MS = 25;
const STORE_LOCK_TIMEOUT_MS = 10_000;
const STORE_LOCK_STALE_MS = 30_000;

/**
 * Run `operation` while holding the store's cross-process lock.
 *
 * `createCheckpoint` is a read-modify-write: it reads the whole store, adds one
 * entry and writes it back. Two concurrent checkpoints — the automatic
 * `git_checkpoint` before a write and a model-issued one, or two sub-agents in
 * the same repo — would otherwise interleave and the later write would silently
 * drop the earlier entry. The store file is keyed by repository root, so an
 * in-process queue is not enough: separate worker processes share it. This uses
 * the same `mkdir` mutex as `SessionStore`, with staleness takeover so a crashed
 * holder cannot wedge checkpoints forever.
 */
async function withStoreLock<T>(root: string, checkpointDir: string, operation: () => Promise<T>): Promise<T> {
  const lockPath = `${checkpointStorePath(root, checkpointDir)}.lock`;
  await mkdir(path.dirname(lockPath), { recursive: true });
  const token = randomUUID();
  const deadline = Date.now() + STORE_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      await mkdir(lockPath);
      // The owner token lets release check that the lock is still ours.
      await writeFile(path.join(lockPath, "owner"), token, "utf8");
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let stale = false;
      try {
        const info = await stat(lockPath);
        stale = Date.now() - info.mtimeMs > STORE_LOCK_STALE_MS;
      } catch (statError) {
        // Released between mkdir and stat: retry immediately.
        if ((statError as NodeJS.ErrnoException).code === "ENOENT") continue;
        // Any other stat failure falls through to the deadline and backoff below,
        // so the loop still times out.
      }
      if (stale) {
        await rm(lockPath, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for the checkpoint store lock: ${lockPath}`);
      await new Promise((resolve) => setTimeout(resolve, STORE_LOCK_RETRY_MS));
    }
  }
  try {
    const heartbeat = setInterval(() => {
      void utimes(lockPath, new Date(), new Date()).catch(() => undefined);
    }, Math.max(1_000, Math.floor(STORE_LOCK_STALE_MS / 3)));
    heartbeat.unref?.();
    try {
      return await operation();
    } finally {
      clearInterval(heartbeat);
    }
  } finally {
    // Remove the lock only if it still carries our token: a stale takeover may
    // have replaced it while this operation ran.
    const owner = await readFile(path.join(lockPath, "owner"), "utf8").catch(() => undefined);
    if (owner === token) await rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
  }
}

function checkpointStorePath(root: string, checkpointDir: string): string {
  const key = createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 24);
  return path.join(checkpointDir, key + ".json");
}

async function snapshotTree(root: string): Promise<string> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "mini-agent-index-"));
  const index = path.join(tempDir, "index");
  try {
    const head = (await runGit(root, ["rev-parse", "HEAD"])).trim();
    // The first write-tree refreshes the shared index, so it needs the lock;
    // everything after it runs against the private GIT_INDEX_FILE copy.
    const indexTree = (await withIndexLock(root, async () => (await runGit(root, ["write-tree"])).trim()));
    await runGit(root, ["read-tree", indexTree], { env: { GIT_INDEX_FILE: index } });
    await runGit(root, ["add", "-A"], { env: { GIT_INDEX_FILE: index } });
    const tree = (await runGit(root, ["write-tree"], { env: { GIT_INDEX_FILE: index } })).trim();
    return (await runGit(root, ["commit-tree", tree, "-p", head, "-m", "mini-agent checkpoint"], {
      env: {
        GIT_INDEX_FILE: index,
        GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? "mini-agent",
        GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? "mini-agent@localhost",
        GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "mini-agent",
        GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? "mini-agent@localhost",
      },
    })).trim();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export class GitWorkflow {
  readonly cwd: string;
  readonly checkpointDir: string;
  readonly worktreeDir: string;

  constructor(cwd: string, options: { checkpointDir?: string; worktreeDir?: string } = {}) {
    this.cwd = path.resolve(cwd);
    this.checkpointDir = path.resolve(
      options.checkpointDir
        ?? process.env.MINI_AGENT_CHECKPOINT_DIR
        ?? path.join(os.homedir(), ".mini-agent", "checkpoints"),
    );
    this.worktreeDir = path.resolve(
      options.worktreeDir
        ?? process.env.MINI_AGENT_WORKTREE_DIR
        ?? path.join(os.homedir(), ".mini-agent", "worktrees"),
    );
  }

  async status(): Promise<GitStatus> {
    const root = await repositoryRoot(this.cwd);
    const [branch, head, porcelain] = await Promise.all([
      runGit(root, ["branch", "--show-current"]),
      runGit(root, ["rev-parse", "HEAD"]),
      runGit(root, ["status", "--porcelain=v1"]),
    ]);
    let staged = 0;
    let unstaged = 0;
    let untracked = 0;
    for (const line of porcelain.split("\n")) {
      if (!line) continue;
      if (line.startsWith("??")) { untracked += 1; continue; }
      if (line[0] && line[0] !== " ") staged += 1;
      if (line[1] && line[1] !== " ") unstaged += 1;
    }
    return { root, branch: branch.trim(), head: head.trim(), dirty: Boolean(porcelain.trim()), staged, unstaged, untracked };
  }

  async changedFiles(): Promise<GitChangedFile[]> {
    const root = await repositoryRoot(this.cwd);
    const porcelain = await runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const records = porcelain.split("\0");
    const files: GitChangedFile[] = [];
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index]!;
      if (record.length < 4) continue;
      const status = record.slice(0, 2);
      const filePath = record.slice(3);
      const untracked = status === "??";
      files.push({
        path: filePath,
        status,
        staged: !untracked && status[0] !== " ",
        unstaged: !untracked && status[1] !== " ",
        untracked,
      });
      // Porcelain v1 -z emits a second NUL-delimited path for renames/copies.
      if (status.includes("R") || status.includes("C")) index += 1;
    }
    return files.sort((left, right) => left.path.localeCompare(right.path));
  }

  async diffPath(relativePath: string): Promise<string> {
    const root = await repositoryRoot(this.cwd);
    const file = (await this.changedFiles()).find((candidate) => candidate.path === relativePath);
    if (!file) throw new Error(`Not a changed workspace file: ${relativePath}`);
    if (file.untracked) return diffUntrackedFile(root, relativePath);

    const [staged, unstaged] = await Promise.all([
      file.staged ? runGit(root, ["diff", "--cached", "--no-ext-diff", "--binary", "--no-color", "--", relativePath]) : "",
      file.unstaged ? runGit(root, ["diff", "--no-ext-diff", "--binary", "--no-color", "--", relativePath]) : "",
    ]);
    return [staged, unstaged].filter(Boolean).join("\n") || "(no text diff available)";
  }

  async diff(options: { staged?: boolean; path?: string } = {}): Promise<string> {
    const root = await repositoryRoot(this.cwd);
    const args = ["diff", "--no-ext-diff", "--binary", "--no-color"];
    if (options.staged) args.push("--cached");
    if (options.path) args.push("--", options.path);
    return runGit(root, args, { maxBuffer: 8 * 1024 * 1024 });
  }

  async createCheckpoint(label = "checkpoint"): Promise<GitCheckpoint> {
    const status = await this.status();
    const indexSnapshot = (await withIndexLock(status.root, async () => (await runGit(status.root, ["write-tree"])).trim()));
    const untrackedPaths = (await runGit(status.root, ["ls-files", "--others", "--exclude-standard"]))
      .split("\n")
      .filter(Boolean);
    const snapshot = await snapshotTree(status.root);
    const checkpoint: GitCheckpoint = {
      id: `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
      label: safeLabel(label),
      root: status.root,
      branch: status.branch,
      head: status.head,
      snapshot,
      indexSnapshot,
      untrackedPaths,
      createdAt: Date.now(),
    };
    await runGit(status.root, ["update-ref", `refs/mini-agent/checkpoints/${checkpoint.id}`, snapshot]);
    // Read-modify-write under the store lock so a concurrent checkpoint in
    // this process or another worker cannot drop this entry.
    await withStoreLock(status.root, this.checkpointDir, async () => {
      const store = await readStore(status.root, this.checkpointDir);
      store.checkpoints[checkpoint.id] = checkpoint;
      await writeStore(status.root, this.checkpointDir, store);
    });
    return checkpoint;
  }

  async listCheckpoints(): Promise<GitCheckpoint[]> {
    const root = await repositoryRoot(this.cwd);
    const store = await readStore(root, this.checkpointDir);
    return Object.values(store.checkpoints).sort((a, b) => b.createdAt - a.createdAt);
  }

  async undo(checkpointId: string): Promise<GitCheckpoint> {
    const root = await repositoryRoot(this.cwd);
    const store = await readStore(root, this.checkpointDir);
    const checkpoint = store.checkpoints[checkpointId];
    if (!checkpoint) throw new Error(`Git checkpoint not found: ${checkpointId}`);
    if (path.resolve(checkpoint.root) !== root) throw new Error("Checkpoint belongs to another repository");
    if (checkpoint.indexSnapshot) {
      await runGit(root, ["restore", "--source", checkpoint.snapshot, "--worktree", "--no-overlay", "."]);
      await runGit(root, ["read-tree", checkpoint.indexSnapshot]);
    } else {
      // Backward compatibility for checkpoints created before indexSnapshot.
      await runGit(root, ["restore", "--source", checkpoint.snapshot, "--staged", "--worktree", "--no-overlay", "."]);
    }
    const expected = new Set(checkpoint.untrackedPaths
      ?? (await runGit(root, ["ls-tree", "-r", "--name-only", checkpoint.snapshot])).split("\n").filter(Boolean));
    const untracked = (await runGit(root, ["ls-files", "--others", "--exclude-standard"])).split("\n").filter(Boolean);
    for (const relative of untracked) {
      if (expected.has(relative)) continue;
      const absolute = path.join(root, relative);
      const info = await stat(absolute).catch(() => undefined);
      if (!info) continue;
      await rm(absolute, { recursive: info.isDirectory(), force: true });
    }
    return checkpoint;
  }

  async createIsolatedBranch(label = "task"): Promise<IsolatedBranch> {
    const status = await this.status();
    // Snapshot dirty state (index + working tree) without touching the source
    // index or worktree, so the new agent sees the same project contents while
    // keeping its own checkout.
    const indexSnapshot = status.dirty
      ? await withIndexLock(status.root, async () => (await runGit(status.root, ["write-tree"])).trim())
      : undefined;
    const workingTreeSnapshot = status.dirty ? await snapshotTree(status.root) : undefined;
    const branch = `mini-agent/${safeLabel(label)}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const baseDir = this.worktreeDir;
    await (await import("node:fs/promises")).mkdir(baseDir, { recursive: true });
    const target = path.join(baseDir, branch.slice("mini-agent/".length));
    await runGit(status.root, ["worktree", "add", "-b", branch, target, status.head]);
    if (indexSnapshot && workingTreeSnapshot) {
      try {
        await runGit(target, ["read-tree", indexSnapshot]);
        await runGit(target, ["restore", "--source", workingTreeSnapshot, "--worktree", "--no-overlay", "."]);
      } catch (error) {
        await runGit(status.root, ["worktree", "remove", "--force", target]).catch(() => undefined);
        await runGit(status.root, ["branch", "-D", branch]).catch(() => undefined);
        throw error;
      }
    }
    return { branch, path: target, base: status.head };
  }

  async isRegisteredWorktree(target: string): Promise<boolean> {
    const root = await repositoryRoot(this.cwd);
    const paths = (await runGit(root, ["worktree", "list", "--porcelain"]))
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => path.resolve(line.slice("worktree ".length)));
    const [targetPath, entries] = await Promise.all([
      realpath(target).catch(() => path.resolve(target)),
      Promise.all(paths.map((entry) => realpath(entry).catch(() => entry))),
    ]);
    return entries.includes(targetPath);
  }

  /**
   * Best-effort re-attach a previously created worktree at `target` from
   * `branch` (subagent resume/restart). Returns false when the worktree can
   * no longer be rehydrated so the caller falls back to the shared workspace.
   */
  async rehydrateWorktree(target: string, branch: string): Promise<boolean> {
    try {
      if (await this.isRegisteredWorktree(target)) return true;
      await runGit(this.cwd, ["worktree", "prune"]);
      const absolute = path.resolve(target);
      if ((await stat(absolute).catch(() => undefined))?.isDirectory()) {
        throw new Error("worktree directory exists but is not registered");
      }
      await runGit(this.cwd, ["worktree", "add", absolute, branch]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Remove a registered subagent worktree directory, keeping its branch so
   * the changes stay mergeable (or can be re-added later). Returns false
   * when the worktree is not registered under this repository.
   */
  async removeWorktree(target: string): Promise<boolean> {
    try {
      if (!await this.isRegisteredWorktree(target)) return false;
      const root = await repositoryRoot(this.cwd);
      const absolute = path.resolve(target);
      if ((await stat(absolute).catch(() => undefined))?.isDirectory()) {
        await runGit(root, ["worktree", "remove", "--force", absolute]);
      }
      // Covers both stale registrations (directory already gone) and cleanup
      // of the registration after a successful removal.
      await runGit(root, ["worktree", "prune"]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Pin a worktree's HEAD to a durable snapshot ref (Grok Build-style
   * `refs/mini-agent/subagents/<id>`), so the changes stay recoverable after
   * the worktree directory is reclaimed. Returns the snapshot head.
   */
  async snapshotWorktreeToRef(worktreePath: string, ref: string): Promise<string> {
    const head = (await runGit(worktreePath, ["rev-parse", "HEAD"])).trim();
    await runGit(worktreePath, ["update-ref", ref, head]);
    return head;
  }

  /**
   * Pin `branch`'s HEAD to a durable snapshot ref from the repository root,
   * so reclamation works even when the worktree directory is already gone.
   * Returns the snapshot head.
   */
  async snapshotBranchToRef(branch: string, ref: string): Promise<string> {
    const root = await repositoryRoot(this.cwd);
    const head = (await runGit(root, ["rev-parse", `refs/heads/${branch}`])).trim();
    await runGit(root, ["update-ref", ref, head]);
    return head;
  }

  private static readonly GIT_IDENTITY_ENV = {
    GIT_AUTHOR_NAME: "mini-agent",
    GIT_AUTHOR_EMAIL: "mini-agent@localhost",
    GIT_COMMITTER_NAME: "mini-agent",
    GIT_COMMITTER_EMAIL: "mini-agent@localhost",
  };

  /**
   * Commit any uncommitted changes inside a subagent worktree so the branch
   * is a faithful snapshot before merge or reclamation. Returns the worktree
   * HEAD; `changed` is false when nothing needed committing.
   */
  async commitWorktreeChanges(worktreePath: string, message: string): Promise<{ changed: boolean; head: string }> {
    const dirty = (await runGit(worktreePath, ["status", "--porcelain"])).trim();
    const head = (await runGit(worktreePath, ["rev-parse", "HEAD"])).trim();
    if (!dirty) return { changed: false, head };
    await runGit(worktreePath, ["add", "-A"], { env: GitWorkflow.GIT_IDENTITY_ENV });
    await runGit(worktreePath, ["commit", "-m", message], { env: GitWorkflow.GIT_IDENTITY_ENV });
    return { changed: true, head: (await runGit(worktreePath, ["rev-parse", "HEAD"])).trim() };
  }

  /**
   * Merge `branch` into the repository's current HEAD (the live checkout's
   * branch). Best-effort: on conflict or a dirty live tree the merge is
   * aborted and the conflicting files (when any) are reported so the caller
   * can resolve manually. The worktree is left untouched either way.
   */
  async mergeBranchIntoCurrent(
    branch: string,
  ): Promise<{ merged: boolean; head?: string; commits?: number; conflicts: string[]; error?: string }> {
    const root = await repositoryRoot(this.cwd);
    try {
      await runGit(root, ["rev-parse", "--verify", `refs/heads/${branch}`]);
    } catch {
      return { merged: false, conflicts: [], error: `Branch ${branch} does not exist.` };
    }
    const before = (await runGit(root, ["rev-parse", "--verify", "HEAD"])).trim();
    try {
      await runGit(root, ["merge", "--no-ff", branch], { env: GitWorkflow.GIT_IDENTITY_ENV });
      const after = (await runGit(root, ["rev-parse", "HEAD"])).trim();
      const commits = Number((await runGit(root, ["rev-list", "--count", `${before}..${after}`])).trim()) || 0;
      return { merged: true, head: after, commits, conflicts: [] };
    } catch (error) {
      const conflicts = (await runGit(root, ["diff", "--name-only", "--diff-filter=U"]).catch(() => ""))
        .split("\n").filter(Boolean);
      await runGit(root, ["merge", "--abort"]).catch(() => undefined);
      const message = error instanceof Error ? error.message : String(error);
      return {
        merged: false,
        conflicts,
        error: conflicts.length
          ? `Merge conflict in: ${conflicts.join(", ")} (aborted). Resolve manually with: git merge ${branch}`
          : `Merge into the current branch was refused (the live checkout may have uncommitted changes): ${message}`,
      };
    }
  }
}

/**
 * Prepare a freshly created isolated worktree for running a worker inside it
 * (shared by goal workers and subagent worktree isolation): link the source
 * checkout's `node_modules` when present and copy its `.env`. Best-effort;
 * neither source file is required.
 */
export async function setupIsolatedWorktreeEnvironment(sourceCwd: string, worktreeCwd: string): Promise<void> {
  const sourceNodeModules = path.join(sourceCwd, "node_modules");
  const targetNodeModules = path.join(worktreeCwd, "node_modules");
  const sourceStat = await lstat(sourceNodeModules).catch(() => undefined);
  if (sourceStat?.isDirectory() && !sourceStat.isSymbolicLink()) {
    const sourceRealPath = await realpath(sourceNodeModules);
    const worktreeRealPath = await realpath(worktreeCwd);
    const relativePath = path.relative(worktreeRealPath, sourceRealPath);
    if (relativePath && !relativePath.startsWith("..") && !path.isAbsolute(relativePath)) {
      await symlink(relativePath, targetNodeModules, "dir").catch(() => undefined);
    }
  }
  await copyFile(path.join(sourceCwd, ".env"), path.join(worktreeCwd, ".env"))
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
}

const MAX_UNTRACKED_DIFF_BYTES = 512 * 1024;

async function diffUntrackedFile(root: string, relativePath: string): Promise<string> {
  const absolutePath = path.resolve(root, relativePath);
  const fromRoot = path.relative(root, absolutePath);
  if (fromRoot === ".." || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) {
    throw new Error(`Changed file is outside the repository: ${relativePath}`);
  }

  const info = await lstat(absolutePath);
  let content: Buffer;
  let mode: string;
  if (info.isSymbolicLink()) {
    content = Buffer.from(await readlink(absolutePath), "utf8");
    mode = "120000";
  } else {
    if (!info.isFile()) return `Untracked path is not a regular file: ${relativePath}`;
    if (info.size > MAX_UNTRACKED_DIFF_BYTES) {
      return `Untracked file is too large to render (${info.size} bytes): ${relativePath}`;
    }
    content = await readFile(absolutePath);
    mode = info.mode & 0o111 ? "100755" : "100644";
  }
  if (content.includes(0)) return `Binary untracked file: ${relativePath}`;

  const text = content.toString("utf8").replace(/\r\n?/g, "\n");
  const hasTrailingNewline = text.endsWith("\n");
  const lines = text.split("\n");
  if (hasTrailingNewline) lines.pop();
  const safePath = relativePath.replace(/[\r\n\t]/g, "?");
  const hunk = lines.length > 0
    ? `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}`
    : "@@ -0,0 +0,0 @@";
  const noNewlineMarker = !hasTrailingNewline && lines.length > 0 ? "\n\\ No newline at end of file" : "";
  return [
    `diff --git a/${safePath} b/${safePath}`,
    `new file mode ${mode}`,
    "--- /dev/null",
    `+++ b/${safePath}`,
    hunk + noNewlineMarker,
    "",
  ].join("\n");
}

export async function createGitWorkflow(cwd: string, options?: { checkpointDir?: string; worktreeDir?: string }): Promise<GitWorkflow> {
  const root = await repositoryRoot(cwd);
  return new GitWorkflow(root, options);
}
