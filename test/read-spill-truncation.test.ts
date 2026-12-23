import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createReadSpillTool, writeSpill } from "../src/tools/read-spill.ts";
import { truncateToolResultText } from "../src/loop.ts";

describe("read_spill overflow truncation", () => {
  it("spills the omitted middle of an oversized tool result and recovers it", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "mini-agent-spill-trunc-"));
    const previous = process.env.AGENT_DATA_DIR;
    process.env.AGENT_DATA_DIR = dataDir;
    try {
      const marker = "MIDDLE_MARKER_9f31";
      const content = "A".repeat(21_000) + marker + "B".repeat(21_000);
      const truncated = await truncateToolResultText(content);
      assert.match(truncated, /characters omitted — full text spilled to read_spill id: spill_/);
      const match = truncated.match(/read_spill id: (spill_[a-z0-9_]+)/);
      assert.ok(match, "truncation notice must name the spill id");
      assert.ok(!truncated.includes(marker), "the omitted middle must not stay inline");

      const read = await createReadSpillTool().execute({ spillId: match[1]! });
      assert.equal(read.isError, undefined);
      const recovered = String(read.content);
      assert.ok(recovered.includes(marker), "read_spill must return the omitted middle");
      assert.ok(recovered.includes("A".repeat(100)));
    } finally {
      if (previous === undefined) delete process.env.AGENT_DATA_DIR;
      else process.env.AGENT_DATA_DIR = previous;
      await import("node:fs/promises").then((fs) => fs.rm(dataDir, { recursive: true, force: true }));
    }
  });

  it("falls back to a plain truncation notice when the gap is small", async () => {
    // 33,600 chars total → omitted middle = 33,600 - 32,000 = 1,600 < 8k.
    const content = "x".repeat(33_600);
    const truncated = await truncateToolResultText(content);
    assert.match(truncated, /\[\.\.\. 1,600 characters omitted \.\.\.\]/);
    assert.doesNotMatch(truncated, /read_spill id:/);
  });

  it("still works through writeSpill when AGENT_DATA_DIR is isolated", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "mini-agent-spill-dir-"));
    const env = { AGENT_DATA_DIR: dataDir };
    const id = await writeSpill("spill-body", env);
    const file = path.join(dataDir, "spills", `${id}.txt`);
    assert.equal(await readFile(file, "utf8"), "spill-body");
    await import("node:fs/promises").then((fs) => fs.rm(dataDir, { recursive: true, force: true }));
  });
});
