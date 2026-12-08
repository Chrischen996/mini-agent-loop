/**
 * Does parallel precheck reading actually help apply_edits?
 *
 * Six tiny files cannot show it. This uses 24 files of ~120 KB each, which is
 * where one serial read per file starts to cost real time.
 *
 *   npx tsx scripts/measure-edit.ts <root> [runs]
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(process.argv[2] ?? ".");
const runs = Number(process.argv[3] ?? 5);
const mod = await import(pathToFileURL(path.join(root, "src/tools/apply-edits.ts")).href);

const FILE_COUNT = 24;
const LINES = 3000;

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

const samples: number[] = [];
let bytes = 0;

for (let run = 0; run < runs; run += 1) {
  const workspace = await mkdtemp(path.join(tmpdir(), "measure-edit-"));
  const body = Array.from({ length: LINES }, (_, index) => `export const row${index} = ${index};`).join("\n");
  const files: string[] = [];
  for (let index = 0; index < FILE_COUNT; index += 1) {
    const name = `file${index}.ts`;
    files.push(name);
    await writeFile(path.join(workspace, name), `${body}\n`, "utf8");
    bytes = Buffer.byteLength(body, "utf8");
  }

  const tool = mod.createApplyEditsTool(workspace);
  const startedAt = performance.now();
  const result = await tool.execute({
    edits: files.map((file, index) => ({
      path: file,
      hunks: [{ target: `export const row${LINES - 1} = ${LINES - 1};`, replacement: `export const row${LINES - 1} = ${index};` }],
    })),
  });
  const elapsed = performance.now() - startedAt;
  if ((result as any).isError) throw new Error(String((result as any).content).slice(0, 300));
  if (run > 0) samples.push(elapsed);

  await rm(workspace, { recursive: true, force: true });
}

console.log(`root: ${root}`);
console.log(`${FILE_COUNT} files x ~${Math.round(bytes / 1024)} KB, ${runs - 1} measured`);
console.log(`median: ${median(samples).toFixed(0)} ms  [${samples.map((v) => v.toFixed(0)).join(", ")}]`);
