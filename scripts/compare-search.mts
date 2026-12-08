/**
 * Equivalence check: the rewritten batch_search must return the same matches
 * as the pre-rewrite version (HEAD) for the same inputs.
 *
 * Both sides search the same stable workspace (HEAD's own src), so a diff can
 * only come from the search implementation, never from files this session
 * edited.
 *
 *   npx tsx scripts/compare-search.mts
 */

import path from "node:path";
import { pathToFileURL } from "node:url";

const workspace = path.resolve(".bench-head/src");
const patterns = ["createHash", "AbortSignal", "readFile", "resolveWorkspace", "structuredContent", "isError", "spillId", "lineNumberAt"];
const modes = ["files_with_matches", "count", "content"] as const;

const load = async (root: string) => {
  try {
    const module = await import(pathToFileURL(path.join(root, "src/tools/batch-search.ts")).href);
    return module.createBatchSearchTool(workspace);
  } catch (error) {
    if ((error as { code?: string })?.code === "ERR_MODULE_NOT_FOUND") {
      throw new Error(
        `Cannot load batch-search.ts from ${root}.\n` +
        "Create the baseline tree first:\n" +
        "  scripts/prepare-bench-baseline.sh HEAD",
      );
    }
    throw error;
  }
};

const strip = (text: string): string => text.replace(/^\[\d+\/\d+\][^\n]*\n/, "").trim();

let differences = 0;
const after = await load(".");
const before = await load(".bench-head");

for (const mode of modes) {
  console.log(`\n=== ${mode} ===`);
  for (const pattern of patterns) {
    const queries = [{ type: "text", pattern, outputMode: mode }];
    const got = strip(String((await after.execute({ queries })).content));
    const want = strip(String((await before.execute({ queries })).content));
    if (got === want) {
      console.log(`  same  ${pattern} (${got.split("\n").length} lines)`);
      continue;
    }
    differences += 1;
    const gotLines = new Set(got.split("\n"));
    const wantLines = new Set(want.split("\n"));
    console.log(`  DIFF  ${pattern}: new=${gotLines.size} old=${wantLines.size}`);
    const missing = [...wantLines].filter((line) => !gotLines.has(line)).slice(0, 3);
    const extra = [...gotLines].filter((line) => !wantLines.has(line)).slice(0, 3);
    if (missing.length) console.log(`        missing: ${missing.join(" | ")}`);
    if (extra.length) console.log(`        extra:   ${extra.join(" | ")}`);
  }
}

// Multi-query ordering must still follow the input order.
console.log("\n=== ordering (mixed types) ===");
const mixed = [
  { type: "glob", pattern: "*.ts" },
  { type: "text", pattern: "createHash", outputMode: "files_with_matches" },
  { type: "text", pattern: "isError", outputMode: "count" },
  { type: "glob", pattern: "*.md" },
];
const mixedOut = String((await after.execute({ queries: mixed })).content);
const order = [1, 2, 3, 4].map((n) => mixedOut.indexOf(`[${n}/4]`));
const ordered = order.every((value, index) => value >= 0 && (index === 0 || value > order[index - 1]!));
console.log(`  segments present and in order: ${ordered}`);
if (!ordered) differences += 1;

console.log(`\ndifferences: ${differences}`);
process.exitCode = differences === 0 ? 0 : 1;
