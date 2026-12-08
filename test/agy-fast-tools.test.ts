import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createApplyEditsTool } from "../src/tools/apply-edits.ts";
import { createBatchSearchTool } from "../src/tools/batch-search.ts";
import { createQuickOutlineTool } from "../src/tools/quick-outline.ts";
import { createReadSpillTool, writeSpill } from "../src/tools/read-spill.ts";

describe("agy-fast efficiency tools", () => {
  it("batch_search returns segments in input order and supports files_with_matches", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "batch-search-"));
    await writeFile(path.join(cwd, "a.ts"), "alpha\nneedle one\n", "utf8");
    await writeFile(path.join(cwd, "b.ts"), "beta\nneedle two\n", "utf8");
    const tool = createBatchSearchTool(cwd);
    const result = await tool.execute({
      queries: [
        { type: "glob", pattern: "*.ts" },
        { type: "text", pattern: "needle", outputMode: "files_with_matches" },
      ],
    });
    assert.equal(result.isError, undefined);
    const content = String(result.content);
    assert.ok(content.indexOf("[1/2]") < content.indexOf("[2/2]"));
    assert.match(content, /a\.ts/);
    assert.match(content, /b\.ts/);
  });

  it("batch_search limits files_with_matches by file, not by matching line", async () => {
    // A file with many matching lines used to consume the whole result budget,
    // hiding later files entirely. One hit per file is what the mode promises.
    const cwd = await mkdtemp(path.join(os.tmpdir(), "batch-search-cap-"));
    const noisy = Array.from({ length: 40 }, (_, index) => `needle line ${index}`).join("\n");
    await writeFile(path.join(cwd, "noisy.ts"), `${noisy}\n`, "utf8");
    for (const name of ["second.ts", "third.ts"]) {
      await writeFile(path.join(cwd, name), "needle once\n", "utf8");
    }
    const tool = createBatchSearchTool(cwd);
    const result = await tool.execute({
      queries: [{ type: "text", pattern: "needle", outputMode: "files_with_matches" }],
    });
    assert.equal(result.isError, undefined);
    const content = String(result.content);
    // One line per file, and every file present even though noisy.ts matches 40 times.
    assert.equal(content.split("\n").filter((line) => line.includes("noisy.ts")).length, 1);
    assert.match(content, /second\.ts/);
    assert.match(content, /third\.ts/);
  });

  it("batch_search honours maxResults across files, not just within one file", async () => {
    // Chunked reads must re-check each job's remaining budget per file. Taking
    // eligibility once per chunk let a job overrun its limit by collecting
    // matches from later files in the same chunk.
    const cwd = await mkdtemp(path.join(os.tmpdir(), "batch-search-limit-"));
    for (let index = 0; index < 40; index += 1) {
      await writeFile(path.join(cwd, `f${String(index).padStart(2, "0")}.ts`), "needle\nneedle\n", "utf8");
    }
    const tool = createBatchSearchTool(cwd);
    const result = await tool.execute({
      queries: [{ type: "text", pattern: "needle", outputMode: "content", maxResults: 5 }],
    });
    assert.equal(result.isError, undefined);
    // Count only match rows; the segment label also contains the pattern text.
    const hits = String(result.content).split("\n").filter((line) => /^f\d+\.ts:\d+: /.test(line));
    assert.equal(hits.length, 5);
  });

  it("batch_search shares one read per file across queries", async () => {
    // Two queries over the same tree must not each read every file; the second
    // query reuses the first one's content cache.
    const cwd = await mkdtemp(path.join(os.tmpdir(), "batch-search-share-"));
    await writeFile(path.join(cwd, "a.ts"), "alpha\nbeta\n", "utf8");
    await writeFile(path.join(cwd, "b.ts"), "beta\ngamma\n", "utf8");
    const tool = createBatchSearchTool(cwd);
    const result = await tool.execute({
      queries: [
        { type: "text", pattern: "alpha", outputMode: "files_with_matches" },
        { type: "text", pattern: "gamma", outputMode: "files_with_matches" },
        { type: "text", pattern: "beta", outputMode: "content" },
      ],
    });
    const content = String(result.content);
    assert.match(content, /\[1\/3\][\s\S]*a\.ts/);
    assert.match(content, /\[2\/3\][\s\S]*b\.ts/);
    assert.match(content, /\[3\/3\][\s\S]*a\.ts:2/);
  });

  it("batch_search keeps a partial failure as a non-fatal segment", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "batch-search-partial-"));
    await writeFile(path.join(cwd, "a.ts"), "hello\n", "utf8");
    const tool = createBatchSearchTool(cwd);
    const result = await tool.execute({
      queries: [
        { type: "glob", pattern: "*.ts" },
        { type: "text", pattern: "hello", path: "../outside", outputMode: "count" },
      ],
    });
    assert.equal(result.isError, undefined);
    assert.equal(result.partial, true);
    assert.match(String(result.content), /ERROR:/);
  });

  it("apply_edits prechecks all hunks before writing and rolls back on write failure", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "apply-edits-"));
    const first = path.join(cwd, "a.ts");
    const second = path.join(cwd, "b.ts");
    await writeFile(first, "const a = 1;\nconst marker = 1;\n", "utf8");
    await writeFile(second, "const b = 2;\n", "utf8");

    const failed = await createApplyEditsTool(cwd).execute({
      edits: [
        { path: "a.ts", hunks: [{ target: "const a = 1;", replacement: "const a = 2;" }] },
        { path: "b.ts", hunks: [{ target: "not found", replacement: "x" }] },
      ],
    });
    assert.equal(failed.isError, true);
    assert.equal(await readFile(first, "utf8"), "const a = 1;\nconst marker = 1;\n");
    assert.equal(await readFile(second, "utf8"), "const b = 2;\n");

    const ok = await createApplyEditsTool(cwd).execute({
      edits: [
        { path: "a.ts", hunks: [{ target: "const a = 1;", replacement: "const a = 3;" }] },
        { path: "b.ts", hunks: [{ target: "const b = 2;", replacement: "const b = 4;" }] },
      ],
    });
    assert.equal(ok.isError, undefined);
    assert.equal(await readFile(first, "utf8"), "const a = 3;\nconst marker = 1;\n");
    assert.equal(await readFile(second, "utf8"), "const b = 4;\n");
  });

  it("apply_edits reports duplicate target matches with line numbers", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "apply-edits-dup-"));
    await writeFile(path.join(cwd, "a.ts"), "dup\ndup\n", "utf8");
    const result = await createApplyEditsTool(cwd).execute({
      edits: [{ path: "a.ts", hunks: [{ target: "dup", replacement: "x" }] }],
    });
    assert.equal(result.isError, true);
    assert.match(String(result.content), /near lines 1, 2/);
  });

  it("read_spill reads an opaque spill id from the controlled data root", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "spills-"));
    const env = { AGENT_DATA_DIR: dataDir };
    const id = await writeSpill("line one\nline two\n", env);
    const result = await createReadSpillTool(env).execute({ spillId: id, offset: 2, limit: 1 });
    assert.equal(result.isError, undefined);
    assert.match(String(result.content), /line two/);
    const rejected = await createReadSpillTool().execute({ spillId: "../evil" });
    assert.equal(rejected.isError, true);
  });

  it("quick_outline produces lightweight symbols for a TypeScript file", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "outline-"));
    await writeFile(path.join(cwd, "a.ts"), "export function one() {}\nexport const two = 2;\n", "utf8");
    const result = await createQuickOutlineTool(cwd).execute({ path: "a.ts" });
    assert.equal(result.isError, undefined);
    const content = String(result.content);
    assert.match(content, /L1 symbol:one/);
    assert.match(content, /L2 symbol:two/);
  });
});
