/**
 * Median-of-N measurement for the batch_search single-pass change.
 * Machine noise on a shared laptop is large enough that a single run can
 * reverse the sign of a real effect, so every figure here is a median.
 *
 *   npx tsx scripts/measure-batch.ts <root> [runs]
 */

import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(process.argv[2] ?? ".");
const runs = Number(process.argv[3] ?? 7);

const mod = await import(pathToFileURL(path.join(root, "src/tools/batch-search.ts")).href);
const workspace = path.join(root, "src");
const tool = mod.createBatchSearchTool(workspace);

const patterns = ["createHash", "AbortSignal", "readFile", "resolveWorkspace", "structuredContent", "isError", "spillId", "lineNumberAt"];
const query = (pattern: string) => ({ type: "text", pattern, outputMode: "files_with_matches" });

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

const batched: number[] = [];
const separate: number[] = [];

for (let run = 0; run < runs; run += 1) {
  // Warm the OS page cache on the first run only; every run after that sees
  // the same conditions, so the comparison stays fair.
  let startedAt = performance.now();
  await tool.execute({ queries: patterns.map(query) });
  if (run > 0) batched.push(performance.now() - startedAt);

  startedAt = performance.now();
  for (const pattern of patterns) await tool.execute({ queries: [query(pattern)] });
  if (run > 0) separate.push(performance.now() - startedAt);
}

const b = median(batched);
const s = median(separate);
console.log(`root: ${root}`);
console.log(`runs: ${runs - 1} measured (first discarded as warm-up)`);
console.log(`1 call  / ${patterns.length} queries : ${b.toFixed(0)} ms  [${batched.map((v) => v.toFixed(0)).join(", ")}]`);
console.log(`${patterns.length} calls / 1 query   : ${s.toFixed(0)} ms  [${separate.map((v) => v.toFixed(0)).join(", ")}]`);
console.log(`ratio                : ${(s / b).toFixed(2)}x`);
