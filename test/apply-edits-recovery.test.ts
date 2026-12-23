import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApplyEditsTool } from "../src/tools/apply-edits.ts";
async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "edit-recovery-"));
  try { await writeFile(path.join(root, "a.txt"), "original"); await run(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}
const hunk = { target: "original", replacement: "updated" };
test("stale expected hash rejects without touching file", async () => {
  await fixture(async root => {
    const result = await createApplyEditsTool(root).execute({ edits: [{ path: "a.txt", expectedHash: "0".repeat(64), hunks: [hunk] }] });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.status, "conflict");
    assert.deepEqual(result.structuredContent?.filesModified, []);
    assert.equal(await readFile(path.join(root, "a.txt"), "utf8"), "original");
  });
});
test("valid hash applies and returns machine readable outcome", async () => {
  await fixture(async root => {
    const expectedHash = createHash("sha256").update("original").digest("hex");
    const result = await createApplyEditsTool(root).execute({ edits: [{ path: "a.txt", expectedHash, hunks: [hunk] }] });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent?.status, "applied");
    assert.deepEqual(result.structuredContent?.filesModified, ["a.txt"]);
    assert.equal(await readFile(path.join(root, "a.txt"), "utf8"), "updated");
  });
});
test("competing calls cannot both replace the same original content", async () => {
  await fixture(async root => {
    const outcomes = await Promise.all(["one", "two"].map(replacement => createApplyEditsTool(root).execute({ edits: [{ path: "a.txt", hunks: [{ target: "original", replacement }] }] })));
    assert.equal(outcomes.filter(result => !result.isError).length, 1);
    assert.ok(["one", "two"].includes(await readFile(path.join(root, "a.txt"), "utf8")));
  });
});
test("abort before invocation never writes and dry run reports no modified files", async () => {
  await fixture(async root => {
    const controller = new AbortController(); controller.abort();
    const result = await createApplyEditsTool(root).execute({ edits: [{ path: "a.txt", hunks: [hunk] }] }, controller.signal);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.status, "cancelled");
    const dry = await createApplyEditsTool(root).execute({ edits: [{ path: "a.txt", hunks: [hunk] }], dryRun: true });
    assert.equal(dry.structuredContent?.status, "dry_run");
    assert.deepEqual(dry.structuredContent?.filesModified, []);
    assert.equal(await readFile(path.join(root, "a.txt"), "utf8"), "original");
  });
});
test("best effort distinguishes partial results and reports rejected files", async () => {
  await fixture(async root => {
    const result = await createApplyEditsTool(root).execute({ bestEffort: true, edits: [{ path: "a.txt", hunks: [hunk] }, { path: "missing", hunks: [hunk] }] });
    assert.equal(result.partial, true);
    assert.equal(result.structuredContent?.status, "partial");
    assert.deepEqual(result.structuredContent?.filesModified, ["a.txt"]);
    assert.ok((result.structuredContent?.errors as unknown[]).length);
  });
});
test("write failure rolls back earlier files and reports restored paths", async () => {
  await fixture(async root => {
    // Valid target name, but adding the atomic temp suffix exceeds NAME_MAX.
    const longName = "b".repeat(240);
    await writeFile(path.join(root, longName), "original");
    const result = await createApplyEditsTool(root).execute({ edits: [
      { path: "a.txt", hunks: [hunk] }, { path: longName, hunks: [hunk] },
    ] });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.status, "rolled_back");
    assert.deepEqual(result.structuredContent?.filesRolledBack, ["a.txt"]);
    assert.deepEqual(result.structuredContent?.filesModified, []);
    assert.equal(await readFile(path.join(root, "a.txt"), "utf8"), "original");
    assert.equal(await readFile(path.join(root, longName), "utf8"), "original");
  });
});

test("overlapping workspace roots serialize edits to the same file", async () => {
  await fixture(async root => {
    await mkdir(path.join(root, "sub"));
    await writeFile(path.join(root, "sub", "a.txt"), "original");
    const results = await Promise.all([
      createApplyEditsTool(root).execute({ edits: [{ path: "sub/a.txt", hunks: [hunk] }] }),
      createApplyEditsTool(path.join(root, "sub")).execute({ edits: [{ path: "a.txt", hunks: [hunk] }] }),
    ]);
    assert.equal(results.filter(r => !r.isError).length, 1);
  });
});
test("late pre-rename conflicts preserve external content and request reread", async () => {
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  await fixture(async root => {
    const originalStat = fs.stat;
    // The temp-file stat is after planning and the first content check.
    fs.stat = (async (...args: Parameters<typeof fs.stat>) => {
      const result = await originalStat(...args);
      if (String(args[0]).includes(".mini-agent-")) await writeFile(path.join(root, "a.txt"), "external");
      return result;
    }) as typeof fs.stat;
    syncBuiltinESMExports();
    try {
      const result = await createApplyEditsTool(root).execute({ edits: [{ path: "a.txt", hunks: [hunk] }] });
      assert.equal(result.structuredContent?.status, "conflict");
      assert.deepEqual(result.structuredContent?.conflicts, ["a.txt"]);
      assert.equal(result.structuredContent?.nextAction, "reread_conflicting_files");
      assert.equal(await readFile(path.join(root, "a.txt"), "utf8"), "external");
    } finally { fs.stat = originalStat; syncBuiltinESMExports(); }
  });
});
test("partial and dry-run conflicts always request reread", async () => {
  await fixture(async root => {
    await writeFile(path.join(root, "b.txt"), "original");
    for (const dryRun of [true, false]) {
      const result = await createApplyEditsTool(root).execute({ bestEffort: true, dryRun, edits: [
        { path: "a.txt", expectedHash: "0".repeat(64), hunks: [hunk] },
        { path: "b.txt", hunks: [hunk] },
      ] });
      assert.equal(result.structuredContent?.nextAction, "reread_conflicting_files");
    }
  });
});
test("queued cancellation returns before the preceding edit finishes", async () => {
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  await fixture(async root => {
    const originalStat = fs.stat;
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { entered = resolve; });
    fs.stat = (async (...args: Parameters<typeof fs.stat>) => {
      if (String(args[0]).includes(".mini-agent-")) { entered(); await gate; }
      return originalStat(...args);
    }) as typeof fs.stat;
    syncBuiltinESMExports();
    const first = createApplyEditsTool(root).execute({ edits: [{ path: "a.txt", hunks: [hunk] }] });
    let second: ReturnType<ReturnType<typeof createApplyEditsTool>["execute"]> | undefined;
    try {
      await ready;
      const controller = new AbortController();
      second = createApplyEditsTool(root).execute({ edits: [{ path: "a.txt", hunks: [hunk] }] }, controller.signal);
      controller.abort();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([second, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("queued cancellation did not return")), 150); })]);
        assert.equal(result.structuredContent?.status, "cancelled");
      } finally { clearTimeout(timer); }
    } finally {
      release(); await first; if (second) await second;
      fs.stat = originalStat; syncBuiltinESMExports();
    }
  });
});
