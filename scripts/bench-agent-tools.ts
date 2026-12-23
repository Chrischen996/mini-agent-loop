/**
 * Tool-level before/after benchmark.
 *
 * Runs the same fixed task set against two source roots:
 *   --root .            (current working tree, tools after the upgrade)
 *   --root .bench-head  (git archive of HEAD, tools before the upgrade)
 *
 * Metrics per scenario: wall-clock ms, tool calls needed, bytes returned to
 * the model, and a correctness flag. Correctness matters as much as speed: a
 * faster tool that silently corrupts a file is not a win.
 *
 * Usage:
 *   npx tsx scripts/bench-agent-tools.ts --root . --json
 *   npx tsx scripts/bench-agent-tools.ts --root .bench-head --json
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

type Scenario = {
  name: string;
  wallMs: number;
  toolCalls: number;
  bytes: number;
  correct: boolean;
  detail: Record<string, unknown>;
};

const root = (() => {
  const index = process.argv.indexOf("--root");
  const value = index >= 0 ? process.argv[index + 1] : ".";
  return path.resolve(value ?? ".");
})();
const asJson = process.argv.includes("--json");

async function load(relative: string): Promise<any> {
  const url = pathToFileURL(path.join(root, relative)).href;
  try {
    return await import(url);
  } catch (error) {
    // The most common cause by far is a missing --root tree, and the raw
    // module error points at the wrong thing entirely.
    if ((error as { code?: string })?.code === "ERR_MODULE_NOT_FOUND") {
      throw new Error(
        `Cannot load ${relative} from ${root}.\n` +
        "If this is the baseline side, create it first:\n" +
        "  scripts/prepare-bench-baseline.sh HEAD\n" +
        "Then run with --root .bench-head.",
      );
    }
    throw error;
  }
}

function bytesOf(result: unknown): number {
  const content = (result as { content?: unknown })?.content;
  if (typeof content === "string") return Buffer.byteLength(content, "utf8");
  if (Array.isArray(content)) {
    return content.reduce((sum, part) => sum + (typeof (part as any)?.text === "string" ? Buffer.byteLength((part as any).text, "utf8") : 0), 0);
  }
  return 0;
}

async function timed<T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const startedAt = performance.now();
  const value = await work();
  return { value, ms: performance.now() - startedAt };
}

async function makeWorkspace(prefix: string): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

/* ------------------------------------------------------------------ *
 * A. validate_workspace: serial (HEAD) vs dependency-graph parallel
 * ------------------------------------------------------------------ */

const VALIDATE_SLEEP_MS = 400;

async function scenarioValidate(validateModule: any): Promise<Scenario> {
  const workspace = await makeWorkspace("bench-validate-");
  const script = (ms: number) => `node -e "setTimeout(()=>{},${ms})"`;
  await writeFile(
    path.join(workspace, "package.json"),
    JSON.stringify(
      {
        name: "bench-validate",
        version: "0.0.0",
        scripts: {
          test: script(VALIDATE_SLEEP_MS),
          typecheck: script(VALIDATE_SLEEP_MS),
          build: script(VALIDATE_SLEEP_MS),
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  // The upgraded module exports ValidationTask-aware options; HEAD only knows
  // `steps`, which it runs strictly in sequence.
  const supportsTasks = typeof validateModule.runValidation === "function"
    && (await readFile(path.join(root, "src/validation.ts"), "utf8")).includes("runTaskValidation");

  const { value: report, ms } = await timed(() =>
    validateModule.runValidation(
      supportsTasks
        ? {
            workspace,
            concurrency: 3,
            tasks: [
              { id: "unit", step: "test" },
              { id: "types", step: "typecheck" },
              { id: "bundle", step: "build" },
            ],
            timeoutMs: 60_000,
          }
        : { workspace, steps: ["test", "typecheck", "build"], timeoutMs: 60_000 },
    ),
  );

  const steps = Array.isArray(report?.steps) ? report.steps : [];
  const perStep = steps.map((step: any) => ({
    name: step.id ?? step.name,
    status: step.status ?? (step.ok ? "passed" : "failed"),
    ms: (step.finishedAt ?? 0) - (step.startedAt ?? 0),
  }));
  // Overlap check: with parallelism, total wall time must be well under the sum.
  const sumMs = perStep.reduce((sum: number, step: any) => sum + step.ms, 0);
  const overlapped = sumMs > 0 ? ms < sumMs * 0.8 : false;

  await rm(workspace, { recursive: true, force: true });
  return {
    name: "validate_workspace (3 steps x 400ms)",
    wallMs: Math.round(ms),
    toolCalls: 1,
    bytes: 0,
    correct: Boolean(report?.ok) && perStep.length === 3,
    detail: { mode: supportsTasks ? "tasks+concurrency=3" : "sequential steps", steps: perStep, sumOfStepMs: sumMs, overlapped },
  };
}

/* ------------------------------------------------------------------ *
 * B. apply_edits: happy path across N files
 * ------------------------------------------------------------------ */

const EDIT_FILES = 6;

async function seedEditWorkspace(prefix: string): Promise<{ workspace: string; files: string[] }> {
  const workspace = await makeWorkspace(prefix);
  const files: string[] = [];
  for (let index = 0; index < EDIT_FILES; index += 1) {
    const name = `file${index}.ts`;
    files.push(name);
    await writeFile(path.join(workspace, name), `const value${index} = ${index};\nconst marker${index} = "keep";\n`, "utf8");
  }
  return { workspace, files };
}

function editArgs(files: string[], options: { breakAt?: number } = {}): { edits: any[] } {
  return {
    edits: files.map((file, index) => ({
      path: file,
      hunks: [
        {
          target: options.breakAt === index ? "this text does not exist" : `const value${index} = ${index};`,
          replacement: options.breakAt === index ? "x" : `const value${index} = ${index + 100};`,
        },
      ],
    })),
  };
}

async function scenarioEditHappy(applyEditsModule: any): Promise<Scenario> {
  const { workspace, files } = await seedEditWorkspace("bench-edit-ok-");
  const tool = applyEditsModule.createApplyEditsTool(workspace);
  const { value: result, ms } = await timed(() => tool.execute(editArgs(files)));

  let correct = !(result as any)?.isError;
  for (let index = 0; index < files.length; index += 1) {
    const text = await readFile(path.join(workspace, files[index]!), "utf8");
    if (!text.includes(`const value${index} = ${index + 100};`)) correct = false;
    if (!text.includes(`const marker${index} = "keep";`)) correct = false;
  }

  await rm(workspace, { recursive: true, force: true });
  return {
    name: `apply_edits happy path (${EDIT_FILES} files)`,
    wallMs: Math.round(ms),
    toolCalls: 1,
    bytes: bytesOf(result),
    correct,
    detail: { status: (result as any)?.structuredContent?.status ?? "(no structuredContent)" },
  };
}

/* ------------------------------------------------------------------ *
 * C. apply_edits: failure path (file #2 cannot match)
 * ------------------------------------------------------------------ */

async function scenarioEditFailure(applyEditsModule: any): Promise<Scenario> {
  const { workspace, files } = await seedEditWorkspace("bench-edit-fail-");
  const tool = applyEditsModule.createApplyEditsTool(workspace);
  const { value: result, ms } = await timed(() => tool.execute(editArgs(files, { breakAt: 1 })));

  // Correctness = no file left half-modified.
  let untouched = true;
  for (let index = 0; index < files.length; index += 1) {
    const text = await readFile(path.join(workspace, files[index]!), "utf8");
    if (!text.includes(`const value${index} = ${index};`)) untouched = false;
  }

  const structured = (result as any)?.structuredContent;
  await rm(workspace, { recursive: true, force: true });
  return {
    name: `apply_edits failure path (file 2 of ${EDIT_FILES} fails)`,
    wallMs: Math.round(ms),
    toolCalls: 1,
    bytes: bytesOf(result),
    correct: untouched,
    detail: {
      status: structured?.status ?? "(no structuredContent)",
      filesModified: structured?.filesModified ?? "unknown",
      filesRolledBack: structured?.filesRolledBack ?? "unknown",
      nextAction: structured?.nextAction ?? "unknown",
      rolledBackToOriginal: untouched,
    },
  };
}

/* ------------------------------------------------------------------ *
 * D. apply_edits: stale plan detection
 *
 * The agent read the file, then someone else appended to it. The hunk target
 * still exists, so a tool without a staleness check applies the edit and
 * reports success -- the model now believes the file is something it is not.
 * ------------------------------------------------------------------ */

async function scenarioEditStalePlan(applyEditsModule: any): Promise<Scenario> {
  const workspace = await makeWorkspace("bench-edit-staleplan-");
  const file = "config.ts";
  const planned = `export const a = 1;\n`;
  await writeFile(path.join(workspace, file), planned, "utf8");
  const expectedHash = (await import("node:crypto")).createHash("sha256").update(planned).digest("hex");

  // A concurrent writer appends a line the agent has never seen.
  await writeFile(path.join(workspace, file), `${planned}export const b = 2;\n`, "utf8");

  const tool = applyEditsModule.createApplyEditsTool(workspace);
  const args: any = { edits: [{ path: file, hunks: [{ target: "export const a = 1;", replacement: "export const a = 10;" }] }] };
  const supportsHash = JSON.stringify(tool.parameters ?? {}).includes("expectedHash");
  if (supportsHash) args.edits[0].expectedHash = expectedHash;

  const { value: result, ms } = await timed(() => tool.execute(args));
  const structured = (result as any)?.structuredContent;
  const rejected = Boolean((result as any)?.isError);

  await rm(workspace, { recursive: true, force: true });
  return {
    name: "apply_edits stale plan detection (file appended after read)",
    wallMs: Math.round(ms),
    toolCalls: 1,
    bytes: bytesOf(result),
    // Correct behaviour: refuse and tell the model to re-read.
    correct: rejected && structured?.status === "conflict",
    detail: {
      hashSupported: supportsHash,
      rejected,
      status: structured?.status ?? "(no structuredContent)",
      nextAction: structured?.nextAction ?? "unknown",
      appliedOnStaleRead: !rejected,
    },
  };
}

/* ------------------------------------------------------------------ *
 * E. sequential single-tool calls vs one batch_search
 *
 * The batch tool does not make each query faster -- it removes N-1 round
 * trips. This measures the local half (wall time, bytes) so the remaining
 * win can be attributed to turns rather than to the tool itself.
 * ------------------------------------------------------------------ */

const BATCH_QUERIES = 8;

async function scenarioSearchComparison(batchSearchModule: any, workspaceToolsModule: any): Promise<Scenario[]> {
  const workspace = await makeWorkspace("bench-batch-cmp-");
  for (let index = 0; index < 60; index += 1) {
    await writeFile(path.join(workspace, `mod${index}.ts`), `export const needle${index % BATCH_QUERIES} = ${index};\nexport function helper${index}() {}\n`, "utf8");
  }
  const patterns = Array.from({ length: BATCH_QUERIES }, (_, index) => `needle${index}`);
  const batch = batchSearchModule.createBatchSearchTool(workspace);
  const query = (pattern: string) => ({ type: "text" as const, pattern, outputMode: "files_with_matches" as const });

  // Path A: the same tool, one query per call -> BATCH_QUERIES round trips.
  // Same shaping and same code path, so the only difference is call count.
  let sequentialBytes = 0;
  const { ms: sequentialMs } = await timed(async () => {
    for (const pattern of patterns) {
      const result = await batch.execute({ queries: [query(pattern)] });
      sequentialBytes += bytesOf(result);
    }
  });

  // Path B: one batch_search call (1 turn).
  const { value: batchResult, ms: batchMs } = await timed(() =>
    batch.execute({ queries: patterns.map(query) }),
  );
  const batchBytes = bytesOf(batchResult);

  // Control: the plain grep tool the model used before batch_search existed.
  const grep = workspaceToolsModule.createGrepTool(workspace);
  let grepBytes = 0;
  const { ms: grepMs } = await timed(async () => {
    for (const pattern of patterns) {
      grepBytes += bytesOf(await grep.execute({ pattern }));
    }
  });

  await rm(workspace, { recursive: true, force: true });
  return [
    {
      name: `search: ${BATCH_QUERIES} single-query calls`,
      wallMs: Math.round(sequentialMs),
      toolCalls: BATCH_QUERIES,
      bytes: sequentialBytes,
      correct: sequentialBytes > 0,
      detail: { turns: BATCH_QUERIES },
    },
    {
      name: `search: 1 batch_search call (${BATCH_QUERIES} queries)`,
      wallMs: Math.round(batchMs),
      toolCalls: 1,
      bytes: batchBytes,
      correct: !(batchResult as any)?.isError && String((batchResult as any)?.content ?? "").includes("mod0.ts"),
      detail: { turns: 1, localSpeedup: batchMs > 0 ? Number((sequentialMs / batchMs).toFixed(2)) : null },
    },
    {
      name: `search control: ${BATCH_QUERIES} grep calls (pre-batch tool)`,
      wallMs: Math.round(grepMs),
      toolCalls: BATCH_QUERIES,
      bytes: grepBytes,
      correct: grepBytes > 0,
      detail: { turns: BATCH_QUERIES, note: "grep has no outputMode; bytes are not directly comparable" },
    },
  ];
}

/* ------------------------------------------------------------------ *
 * F. apply_edits on one large file: hashing cost at scale
 * ------------------------------------------------------------------ */

async function scenarioEditLargeFile(applyEditsModule: any): Promise<Scenario> {
  const workspace = await makeWorkspace("bench-edit-large-");
  const lines = Array.from({ length: 8000 }, (_, index) => `export const row${index} = ${index};`);
  const file = "big.ts";
  await writeFile(path.join(workspace, file), `${lines.join("\n")}\n`, "utf8");
  const tool = applyEditsModule.createApplyEditsTool(workspace);

  const { value: result, ms } = await timed(() =>
    tool.execute({ edits: [{ path: file, hunks: [{ target: "export const row4000 = 4000;", replacement: "export const row4000 = -1;" }] }] }),
  );
  const text = await readFile(path.join(workspace, file), "utf8");
  const correct = text.includes("row4000 = -1;") && text.includes("row7999 = 7999;");

  await rm(workspace, { recursive: true, force: true });
  return {
    name: "apply_edits one 8000-line file (1 hunk)",
    wallMs: Math.round(ms),
    toolCalls: 1,
    bytes: bytesOf(result),
    correct,
    detail: { fileBytes: Buffer.byteLength(text, "utf8") },
  };
}

/* ------------------------------------------------------------------ *
 * E. batch_search control (identical code on both sides)
 * ------------------------------------------------------------------ */

async function scenarioBatchSearch(batchSearchModule: any): Promise<Scenario> {
  const workspace = await makeWorkspace("bench-batch-");
  for (let index = 0; index < 40; index += 1) {
    await writeFile(path.join(workspace, `mod${index}.ts`), `export const needle${index} = ${index};\nexport function helper${index}() {}\n`, "utf8");
  }
  const tool = batchSearchModule.createBatchSearchTool(workspace);
  const queries = Array.from({ length: 8 }, (_, index) => ({ type: "text" as const, pattern: `needle${index}`, outputMode: "files_with_matches" as const }));
  const { value: result, ms } = await timed(() => tool.execute({ queries }));
  const correct = !(result as any)?.isError && String((result as any)?.content ?? "").includes("mod0.ts");
  await rm(workspace, { recursive: true, force: true });
  return {
    name: "batch_search control (8 queries)",
    wallMs: Math.round(ms),
    toolCalls: 1,
    bytes: bytesOf(result),
    correct,
    detail: {},
  };
}

/* ------------------------------------------------------------------ *
 * G. Real workspace: many queries against a real tree
 *
 * The synthetic scenario above uses 60 tiny files, so traversal cost is
 * invisible. This one searches the actual repository, where re-walking the
 * tree per query used to dominate.
 * ------------------------------------------------------------------ */

const REAL_PATTERNS = ["createHash", "AbortSignal", "readFile", "resolveWorkspace", "structuredContent", "isError", "spillId", "lineNumberAt"];

async function scenarioRealWorkspace(batchSearchModule: any): Promise<Scenario[]> {
  const workspace = path.join(root, "src");
  const tool = batchSearchModule.createBatchSearchTool(workspace);
  const query = (pattern: string) => ({ type: "text" as const, pattern, outputMode: "files_with_matches" as const });

  let singleBytes = 0;
  const { ms: singleMs } = await timed(async () => {
    for (const pattern of REAL_PATTERNS) singleBytes += bytesOf(await tool.execute({ queries: [query(pattern)] }));
  });
  const { value: batchResult, ms: batchMs } = await timed(() => tool.execute({ queries: REAL_PATTERNS.map(query) }));

  return [
    {
      name: `real workspace: ${REAL_PATTERNS.length} single-query calls`,
      wallMs: Math.round(singleMs),
      toolCalls: REAL_PATTERNS.length,
      bytes: singleBytes,
      correct: singleBytes > 0,
      detail: { turns: REAL_PATTERNS.length },
    },
    {
      name: `real workspace: 1 batch_search call (${REAL_PATTERNS.length} queries)`,
      wallMs: Math.round(batchMs),
      toolCalls: 1,
      bytes: bytesOf(batchResult),
      correct: !(batchResult as any)?.isError,
      detail: { turns: 1, localSpeedup: batchMs > 0 ? Number((singleMs / batchMs).toFixed(2)) : null },
    },
  ];
}

/* ------------------------------------------------------------------ */

async function main(): Promise<void> {
  const [applyEditsModule, batchSearchModule, validateModule, workspaceToolsModule] = await Promise.all([
    load("src/tools/apply-edits.ts"),
    load("src/tools/batch-search.ts"),
    load("src/validation.ts"),
    load("src/tools/workspace-tools.ts"),
  ]);

  const scenarios: Scenario[] = [];
  const run = async (name: string, work: () => Promise<Scenario>) => {
    try {
      scenarios.push(await work());
    } catch (error) {
      scenarios.push({
        name,
        wallMs: 0,
        toolCalls: 0,
        bytes: 0,
        correct: false,
        detail: { error: error instanceof Error ? error.message : String(error) },
      });
    }
  };

  await run("validate", () => scenarioValidate(validateModule));
  await run("edit-happy", () => scenarioEditHappy(applyEditsModule));
  await run("edit-failure", () => scenarioEditFailure(applyEditsModule));
  await run("edit-large", () => scenarioEditLargeFile(applyEditsModule));
  await run("edit-stale-plan", () => scenarioEditStalePlan(applyEditsModule));
  await run("batch-search", () => scenarioBatchSearch(batchSearchModule));
  for (const scenario of await scenarioSearchComparison(batchSearchModule, workspaceToolsModule).catch((error) => [{
    name: "search comparison",
    wallMs: 0,
    toolCalls: 0,
    bytes: 0,
    correct: false,
    detail: { error: error instanceof Error ? error.message : String(error) },
  }])) {
    scenarios.push(scenario);
  }
  for (const scenario of await scenarioRealWorkspace(batchSearchModule).catch((error) => [{
    name: "real workspace",
    wallMs: 0,
    toolCalls: 0,
    bytes: 0,
    correct: false,
    detail: { error: error instanceof Error ? error.message : String(error) },
  }])) {
    scenarios.push(scenario);
  }

  if (asJson) {
    process.stdout.write(`${JSON.stringify({ root, scenarios }, null, 2)}\n`);
    return;
  }

  console.log(`root: ${root}\n`);
  for (const scenario of scenarios) {
    console.log(`${scenario.correct ? "PASS" : "FAIL"}  ${scenario.name}`);
    console.log(`      wall ${scenario.wallMs}ms | calls ${scenario.toolCalls} | bytes ${scenario.bytes}`);
    console.log(`      ${JSON.stringify(scenario.detail)}`);
  }
}

await main();
