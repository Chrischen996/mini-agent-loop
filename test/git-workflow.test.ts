import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm as removeFs, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import { GitWorkflow } from "../src/git/workflow.ts";

const execFileAsync = promisify(execFile);
/** Git/worktree teardown can still hold files open on a loaded CI box. */
const rm = (
  target: string,
  options: { recursive?: boolean; force?: boolean } = {},
): Promise<void> => removeFs(target, {
  recursive: true,
  force: true,
  maxRetries: 10,
  retryDelay: 50,
  ...options,
});
async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execFileAsync("git", ["-C", cwd, ...args], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "mini-agent", GIT_AUTHOR_EMAIL: "mini-agent@example.invalid", GIT_COMMITTER_NAME: "mini-agent", GIT_COMMITTER_EMAIL: "mini-agent@example.invalid" },
  });
  return result.stdout;
}

describe("GitWorkflow", () => {
  it("lists staged, unstaged, and untracked workspace files", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-git-changes-"));
    try {
      await git(root, "init", "-q");
      await git(root, "config", "core.autocrlf", "false");
      await writeFile(path.join(root, "tracked.txt"), "base\n", "utf8");
      await git(root, "add", "tracked.txt");
      await git(root, "commit", "-qm", "initial");

      await writeFile(path.join(root, "tracked.txt"), "staged\n", "utf8");
      await git(root, "add", "tracked.txt");
      await writeFile(path.join(root, "tracked.txt"), "staged\nunstaged\n", "utf8");
      await writeFile(path.join(root, "new file.txt"), "new\n", "utf8");

      const workflow = new GitWorkflow(root);
      const changedFiles = await (workflow as unknown as {
        changedFiles: () => Promise<Array<{ path: string; status: string }>>;
      }).changedFiles();
      assert.deepEqual(changedFiles, [
        { path: "new file.txt", status: "??", staged: false, unstaged: false, untracked: true },
        { path: "tracked.txt", status: "MM", staged: true, unstaged: true, untracked: false },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("shows a file diff for staged and unstaged changes and for new files", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-git-file-diff-"));
    try {
      await git(root, "init", "-q");
      await git(root, "config", "core.autocrlf", "false");
      await writeFile(path.join(root, "tracked.txt"), "base\n", "utf8");
      await git(root, "add", "tracked.txt");
      await git(root, "commit", "-qm", "initial");

      await writeFile(path.join(root, "tracked.txt"), "base\nstaged line\n", "utf8");
      await git(root, "add", "tracked.txt");
      await writeFile(path.join(root, "tracked.txt"), "base\nstaged line\nunstaged line\n", "utf8");
      await writeFile(path.join(root, "new file.txt"), "new line\n", "utf8");

      const workflow = new GitWorkflow(root);
      const fileDiff = (workflow as unknown as { diffPath: (file: string) => Promise<string> }).diffPath;
      const tracked = await fileDiff.call(workflow, "tracked.txt");
      const added = await fileDiff.call(workflow, "new file.txt");
      assert.match(tracked, /\+staged line/);
      assert.match(tracked, /\+unstaged line/);
      assert.match(added, /diff --git a\/new file\.txt b\/new file\.txt/);
      assert.match(added, /\+new line/);
      await assert.rejects(fileDiff.call(workflow, "../outside.txt"), /changed workspace file/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("creates a checkpoint and restores tracked and untracked changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-git-"));
    try {
      await git(root, "init", "-q");
      await git(root, "config", "core.autocrlf", "false");
      await writeFile(path.join(root, "tracked.txt"), "one\n", "utf8");
      await git(root, "add", "tracked.txt");
      await git(root, "commit", "-qm", "initial");
      const workflow = new GitWorkflow(root, { checkpointDir: path.join(root, "checkpoint-index") });
      await writeFile(path.join(root, "tracked.txt"), "checkpoint\n", "utf8");
      await writeFile(path.join(root, "new.txt"), "new\n", "utf8");
      await writeFile(path.join(root, "staged.txt"), "staged at checkpoint\n", "utf8");
      await git(root, "add", "staged.txt");
      const checkpoint = await workflow.createCheckpoint("before change");
      await writeFile(path.join(root, "tracked.txt"), "broken\n", "utf8");
      await writeFile(path.join(root, "new.txt"), "changed\n", "utf8");
      await writeFile(path.join(root, "staged.txt"), "broken staged\n", "utf8");
      await git(root, "add", "staged.txt");
      await writeFile(path.join(root, "extra.txt"), "extra\n", "utf8");
      await workflow.undo(checkpoint.id);
      assert.equal(await readFile(path.join(root, "tracked.txt"), "utf8"), "checkpoint\n");
      assert.equal(await readFile(path.join(root, "new.txt"), "utf8"), "new\n");
      assert.equal(await readFile(path.join(root, "staged.txt"), "utf8"), "staged at checkpoint\n");
      const restoredStatus = await git(root, "status", "--porcelain");
      assert.match(restoredStatus, /^ M tracked\.txt$/m);
      assert.match(restoredStatus, /^A  staged\.txt$/m);
      assert.match(restoredStatus, /^\?\? new\.txt$/m);
      await assert.rejects(readFile(path.join(root, "extra.txt"), "utf8"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("snapshots a dirty source into isolated branches without changing it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-git-status-"));
    try {
      await git(root, "init", "-q");
      await git(root, "config", "core.autocrlf", "false");
      await writeFile(path.join(root, "tracked.txt"), "one\n", "utf8");
      await git(root, "add", "tracked.txt");
      await git(root, "commit", "-qm", "initial");
      const worktreeDir = `${root}-worktrees`;
      const workflow = new GitWorkflow(root, { checkpointDir: path.join(root, "checkpoint-index"), worktreeDir });
      const status = await workflow.status();
      assert.equal(status.dirty, false);
      await writeFile(path.join(root, "tracked.txt"), "dirty\n", "utf8");
      await writeFile(path.join(root, "untracked.txt"), "new file\n", "utf8");
      const [isolated, concurrent] = await Promise.all([
        workflow.createIsolatedBranch("task"),
        workflow.createIsolatedBranch("task"),
      ]);
      assert.match(isolated.branch, /^mini-agent\/task-/);
      assert.notEqual(isolated.branch, concurrent.branch);
      assert.notEqual(isolated.path, concurrent.path);
      assert.equal(await workflow.isRegisteredWorktree(isolated.path), true, await git(root, "worktree", "list", "--porcelain"));
      assert.equal(await workflow.isRegisteredWorktree(concurrent.path), true);
      assert.equal(await readFile(path.join(isolated.path, "tracked.txt"), "utf8"), "dirty\n");
      assert.equal(await readFile(path.join(concurrent.path, "tracked.txt"), "utf8"), "dirty\n");
      assert.equal(await readFile(path.join(isolated.path, "untracked.txt"), "utf8"), "new file\n");
      assert.equal(await readFile(path.join(concurrent.path, "untracked.txt"), "utf8"), "new file\n");
      assert.equal(await readFile(path.join(root, "tracked.txt"), "utf8"), "dirty\n");
      assert.equal(await readFile(path.join(root, "untracked.txt"), "utf8"), "new file\n");
      assert.match(await git(root, "status", "--porcelain"), /^ M tracked\.txt$/m);
      assert.match(await git(root, "status", "--porcelain"), /^\?\? untracked\.txt$/m);
      await git(root, "worktree", "remove", "--force", isolated.path);
      await git(root, "worktree", "remove", "--force", concurrent.path);
      assert.equal(await workflow.isRegisteredWorktree(isolated.path), false);
      await rm(worktreeDir, { recursive: true, force: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("creates an isolated worktree from the dirty workspace snapshot without changing the source", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-git-dirty-worktree-"));
    const isolatedPaths: string[] = [];
    try {
      await git(root, "init", "-q");
      await git(root, "config", "core.autocrlf", "false");
      await writeFile(path.join(root, ".gitignore"), "", "utf8");
      await writeFile(path.join(root, "tracked.txt"), "one\n", "utf8");
      await writeFile(path.join(root, "deleted.txt"), "remove me\n", "utf8");
      await writeFile(path.join(root, "ignored-when-modified.txt"), "one\n", "utf8");
      await git(root, "add", "-A");
      await git(root, "commit", "-qm", "initial");

      await writeFile(path.join(root, ".gitignore"), "ignored-when-modified.txt\nignored-untracked.txt\n", "utf8");
      await writeFile(path.join(root, "tracked.txt"), "staged\n", "utf8");
      await git(root, "add", "tracked.txt");
      await writeFile(path.join(root, "tracked.txt"), "staged\nunstaged\n", "utf8");
      await writeFile(path.join(root, "staged-only.txt"), "staged only\n", "utf8");
      await git(root, "add", "staged-only.txt");
      await writeFile(path.join(root, "ignored-when-modified.txt"), "modified tracked\n", "utf8");
      await rm(path.join(root, "deleted.txt"));
      await writeFile(path.join(root, "untracked.txt"), "new file\n", "utf8");
      await writeFile(path.join(root, "ignored-staged.txt"), "explicitly staged ignored file\n", "utf8");
      await git(root, "add", "-f", "ignored-staged.txt");
      await writeFile(path.join(root, "ignored-untracked.txt"), "skip me\n", "utf8");

      const workflow = new GitWorkflow(root, { worktreeDir: `${root}-worktrees` });
      const sourceStatusBefore = await git(root, "status", "--porcelain");
      const sourceIndexBefore = await git(root, "write-tree");
      const [isolated, concurrent] = await Promise.all([
        workflow.createIsolatedBranch("dirty task"),
        workflow.createIsolatedBranch("dirty task peer"),
      ]);
      isolatedPaths.push(isolated.path, concurrent.path);

      for (const worktree of [isolated, concurrent]) {
        assert.equal(await git(worktree.path, "rev-parse", "HEAD"), `${worktree.base}\n`);
        assert.equal(await readFile(path.join(worktree.path, "tracked.txt"), "utf8"), "staged\nunstaged\n");
        assert.equal(await readFile(path.join(worktree.path, "staged-only.txt"), "utf8"), "staged only\n");
        assert.equal(await readFile(path.join(worktree.path, "ignored-when-modified.txt"), "utf8"), "modified tracked\n");
        assert.equal(await readFile(path.join(worktree.path, "untracked.txt"), "utf8"), "new file\n");
        assert.equal(await readFile(path.join(worktree.path, "ignored-staged.txt"), "utf8"), "explicitly staged ignored file\n");
        await assert.rejects(readFile(path.join(worktree.path, "deleted.txt"), "utf8"));
        await assert.rejects(readFile(path.join(worktree.path, "ignored-untracked.txt"), "utf8"));
      }

      const isolatedStatus = await git(isolated.path, "status", "--porcelain");
      assert.match(isolatedStatus, /^MM tracked\.txt$/m);
      assert.match(isolatedStatus, /^A  staged-only\.txt$/m);
      assert.match(isolatedStatus, /^ D deleted\.txt$/m);
      assert.match(isolatedStatus, /^\?\? untracked\.txt$/m);
      assert.match(isolatedStatus, /^A  ignored-staged\.txt$/m);
      assert.match(isolatedStatus, /^ M ignored-when-modified\.txt$/m);
      assert.equal(await git(root, "status", "--porcelain"), sourceStatusBefore);
      assert.equal(await git(root, "write-tree"), sourceIndexBefore);
      assert.equal(await readFile(path.join(root, "tracked.txt"), "utf8"), "staged\nunstaged\n");
      assert.equal(await workflow.isRegisteredWorktree(isolated.path), true);
      assert.equal(await workflow.isRegisteredWorktree(concurrent.path), true);
    } finally {
      for (const isolatedPath of isolatedPaths) {
        await git(root, "worktree", "remove", "--force", isolatedPath).catch(() => undefined);
      }
      await rm(`${root}-worktrees`, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  });

  it("serializes index-mutating snapshots so concurrent checkpoints cannot collide on index.lock", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-git-index-lock-"));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), "mini-agent-git-index-lock-store-"));
    try {
      await git(root, "init", "-q");
      await git(root, "config", "core.autocrlf", "false");
      await writeFile(path.join(root, "tracked.txt"), "one\n", "utf8");
      await git(root, "add", "tracked.txt");
      await git(root, "commit", "-qm", "initial");
      await writeFile(path.join(root, "tracked.txt"), "dirty\n", "utf8");

      // `git write-tree` locks the real index. Without serialization one of
      // these loses the race and fails with `Unable to create '.git/index.lock'`.
      const workflow = new GitWorkflow(root, {
        // Snapshotting runs `git add -A`; keep the store out of the worktree so
        // concurrent store temp files are not mistaken for user changes.
        checkpointDir,
        worktreeDir: `${root}-worktrees`,
      });
      const results = await Promise.all([
        workflow.createCheckpoint("one"),
        workflow.createCheckpoint("two"),
        workflow.createCheckpoint("three"),
        workflow.createIsolatedBranch("parallel"),
      ]);

      const checkpoints = results.slice(0, 3) as Array<{ id: string; indexSnapshot?: string }>;
      assert.equal(new Set(checkpoints.map((checkpoint) => checkpoint.id)).size, 3);
      for (const checkpoint of checkpoints) {
        assert.ok(checkpoint.indexSnapshot, "each checkpoint records the index tree");
      }

      // The store is a read-modify-write file. Every concurrent checkpoint must
      // still be listed: an unlocked write-back would drop the earlier entries.
      const listed = await workflow.listCheckpoints();
      assert.deepEqual(
        listed.map((checkpoint) => checkpoint.id).sort(),
        checkpoints.map((checkpoint) => checkpoint.id).sort(),
        "every checkpoint must survive the concurrent store writes",
      );

      const isolated = results[3] as { path: string; branch: string };
      assert.equal(await readFile(path.join(isolated.path, "tracked.txt"), "utf8"), "dirty\n");
      assert.match(await git(root, "status", "--porcelain"), /^ M tracked\.txt$/m);
      await git(root, "worktree", "remove", "--force", isolated.path);
      await git(root, "branch", "-D", isolated.branch);
    } finally {
      await rm(checkpointDir, { recursive: true, force: true });
      await rm(`${root}-worktrees`, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps every entry when many checkpoints race on the shared store", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mini-agent-git-store-race-"));
    try {
      await git(root, "init", "-q");
      await git(root, "config", "core.autocrlf", "false");
      await writeFile(path.join(root, "tracked.txt"), "one\n", "utf8");
      await git(root, "add", "tracked.txt");
      await git(root, "commit", "-qm", "initial");
      await writeFile(path.join(root, "tracked.txt"), "dirty\n", "utf8");

      // The store must live OUTSIDE the repository: `snapshotTree` runs
      // `git add -A`, which would otherwise try to stage the store's own
      // temporary files and fail once they are renamed away. The real default
      // (`~/.mini-agent/checkpoints`) is outside the workspace for the same
      // reason.
      const checkpointDir = await mkdtemp(path.join(os.tmpdir(), "mini-agent-git-store-race-store-"));
      const workflow = new GitWorkflow(root, {
        checkpointDir,
        worktreeDir: `${root}-worktrees`,
      });
      // but it does not by itself prove the lock works. Each checkpoint runs
      // several `git` subprocesses before it touches the store, and that spread
      // is usually enough to keep the read-modify-write windows from overlapping.
      // The lock's real guarantee is cross-process, which a single-process test
      // cannot reproduce; this case is here so a future change that serializes
      // the writes incorrectly still fails loudly.
      const created = await Promise.all(
        Array.from({ length: 10 }, (_, index) => workflow.createCheckpoint(`race-${index}`)),
      );
      const listed = await workflow.listCheckpoints();
      assert.equal(listed.length, created.length, "a concurrent write-back must not drop entries");
      assert.deepEqual(
        listed.map((checkpoint) => checkpoint.id).sort(),
        created.map((checkpoint) => checkpoint.id).sort(),
      );
      await rm(checkpointDir, { recursive: true, force: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
