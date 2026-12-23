import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, utimes, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { pruneSpills, spillRetentionMs, writeSpill } from "../src/tools/read-spill.ts";

async function withDataDir<T>(fn: (env: NodeJS.ProcessEnv, spillsDir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "spill-retention-"));
  try {
    const env = { AGENT_DATA_DIR: dir } as NodeJS.ProcessEnv;
    const spillsDir = path.join(dir, "spills");
    return await fn(env, spillsDir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("read_spill retention", () => {
  it("removes only spill files older than the retention window", async () => {
    await withDataDir(async (env, spillsDir) => {
      // writeSpill piggybacks a throttled fire-and-forget prune on every
      // write. Under a stalled event loop (loaded CI) that prune's readdir
      // can run AFTER the utimes below and steal the removal this test
      // asserts on, so shield the writes with a retention window the
      // opportunistic prune can never breach; the explicit pruneSpills call
      // below passes its own retentionMs and is unaffected.
      const shieldEnv: NodeJS.ProcessEnv = {
        ...env,
        MINI_AGENT_SPILL_RETENTION_MS: String(365 * 24 * 60 * 60 * 1000),
      };
      const oldId = await writeSpill("old content", shieldEnv);
      const freshId = await writeSpill("fresh content", shieldEnv);
      const now = Date.now();
      const longAgo = new Date(now - 10 * 24 * 60 * 60 * 1000);
      await utimes(path.join(spillsDir, `${oldId}.txt`), longAgo, longAgo);

      const removed = await pruneSpills({ now, retentionMs: 7 * 24 * 60 * 60 * 1000 }, shieldEnv);

      assert.equal(removed, 1);
      const remaining = await readdir(spillsDir);
      assert.deepEqual(remaining, [`${freshId}.txt`]);
    });
  });

  it("ignores non-spill files in the spills directory", async () => {
    await withDataDir(async (env, spillsDir) => {
      await mkdir(spillsDir, { recursive: true });
      const stray = path.join(spillsDir, "notes.txt");
      await writeFile(stray, "keep me");
      const longAgo = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
      await utimes(stray, longAgo, longAgo);

      const removed = await pruneSpills({ now: Date.now(), retentionMs: 1000 }, env);

      assert.equal(removed, 0);
      assert.deepEqual(await readdir(spillsDir), ["notes.txt"]);
    });
  });

  it("returns 0 when the spills directory does not exist", async () => {
    await withDataDir(async (env) => {
      assert.equal(await pruneSpills({}, env), 0);
    });
  });

  it("honors MINI_AGENT_SPILL_RETENTION_MS and falls back on invalid values", () => {
    assert.equal(spillRetentionMs({ MINI_AGENT_SPILL_RETENTION_MS: "5000" } as NodeJS.ProcessEnv), 5000);
    assert.equal(spillRetentionMs({ MINI_AGENT_SPILL_RETENTION_MS: "nope" } as NodeJS.ProcessEnv), 7 * 24 * 60 * 60 * 1000);
    assert.equal(spillRetentionMs({ MINI_AGENT_SPILL_RETENTION_MS: "-1" } as NodeJS.ProcessEnv), 7 * 24 * 60 * 60 * 1000);
  });
});
