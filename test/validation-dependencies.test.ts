import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runValidation, validationCommand } from "../src/validation.ts";
import { createValidationTool } from "../src/tools/validation.ts";

async function fixture(scripts: Record<string, string>, run: (root: string) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "validation-dag-"));
  try {
    await writeFile(path.join(root, "package.json"), JSON.stringify({ scripts }));
    await run(root);
  } finally { await rm(root, { recursive: true, force: true }); }
}
const log = (text: string) => `node -e "require('fs').appendFileSync('events', '${text}\\n')"`;

test("the validation binary carries the .cmd shim on Windows", () => {
  // `spawn` without a shell cannot resolve a .cmd shim, so a bare "npm" fails
  // with ENOENT there. This mirrors the npx handling in the pipeline orchestrator.
  const expected = process.platform === "win32" ? "npm.cmd" : "npm";
  assert.equal(validationCommand(), expected);
});

test("dependency validation runs predecessors before dependents", async () => {
  await fixture({ test: log("test"), build: log("build") }, async (root) => {
    const report = await runValidation({ workspace: root, concurrency: 2, tasks: [
      { id: "build", step: "build", dependsOn: ["tests"] }, { id: "tests", step: "test" },
    ] });
    assert.equal(report.ok, true);
    assert.equal(await readFile(path.join(root, "events"), "utf8"), "test\nbuild\n");
    assert.deepEqual(report.steps.map(s => [s.id, s.status]), [["build", "passed"], ["tests", "passed"]]);
  });
});
test("failed and missing predecessors skip dependents while unrelated checks continue", async () => {
  await fixture({ test: 'node -e "process.exit(2)"', build: log("build") }, async (root) => {
    const report = await runValidation({ workspace: root, tasks: [
      { id: "bad", step: "test" }, { id: "blocked", step: "build", dependsOn: ["bad"] },
      { id: "missing", step: "typecheck" }, { id: "blocked2", step: "build", dependsOn: ["missing"] },
      { id: "independent", step: "build" },
    ], concurrency: 2 });
    // `bad` fails, so the run fails regardless of the skip reasons.
    assert.equal(report.ok, false);
    assert.deepEqual(report.steps.map(s => s.status), ["failed", "skipped", "skipped", "skipped", "passed"]);
    assert.equal(await readFile(path.join(root, "events"), "utf8"), "build\n");
  });
});

test("a missing script alone does not fail the run", async () => {
  // The legacy `steps` path omits unconfigured steps and stays ok. A project with
  // only `test` must not look broken because `build` was requested alongside it.
  await fixture({ test: 'node -e "process.exit(0)"' }, async (root) => {
    const report = await runValidation({ workspace: root, concurrency: 3, tasks: [
      { id: "t", step: "test" }, { id: "tc", step: "typecheck" }, { id: "b", step: "build" },
    ] });
    assert.equal(report.ok, true);
    assert.deepEqual(report.steps.map(s => [s.id, s.status, s.notConfigured === true]), [
      ["t", "passed", false],
      ["tc", "skipped", true],
      ["b", "skipped", true],
    ]);
  });
});

test("a dependency-driven skip still fails the run", async () => {
  // Same `skipped` status as the missing-script case, told apart by
  // notConfigured so a real upstream failure cannot be mistaken for absence.
  await fixture({ test: 'node -e "process.exit(1)"', build: log("build") }, async (root) => {
    const report = await runValidation({ workspace: root, concurrency: 2, tasks: [
      { id: "t", step: "test" }, { id: "b", step: "build", dependsOn: ["t"] },
    ] });
    assert.equal(report.ok, false);
    const blocked = report.steps.find(s => s.id === "b")!;
    assert.equal(blocked.status, "skipped");
    assert.notEqual(blocked.notConfigured, true);
  });
});

test("task and steps paths agree on a partially configured workspace", async () => {
  await fixture({ test: 'node -e "process.exit(0)"' }, async (root) => {
    const viaTasks = await runValidation({ workspace: root, tasks: [{ id: "t", step: "test" }, { id: "b", step: "build" }] });
    const viaSteps = await runValidation({ workspace: root, steps: ["test", "build"] });
    assert.equal(viaTasks.ok, viaSteps.ok);
  });
});
test("invalid graphs reject before subprocesses and tool converts errors", async () => {
  await fixture({ test: log("ran") }, async (root) => {
    for (const tasks of [
      [{ id: "a", step: "test" as const, dependsOn: ["b"] }, { id: "b", step: "test" as const, dependsOn: ["a"] }],
      [{ id: "a", step: "test" as const, dependsOn: ["missing"] }],
      [{ id: "a", step: "test" as const }, { id: "a", step: "test" as const }],
    ]) await assert.rejects(runValidation({ workspace: root, tasks }));
    const result = await createValidationTool(root).execute({ steps: ["test"], tasks: [{ id: "a", step: "test" }] });
    assert.equal(result.isError, true);
    await assert.rejects(readFile(path.join(root, "events")));
  });
});
test("same resource group is serialized even at concurrency two", async () => {
  const script = `node -e "const fs=require('fs');const f=fs.openSync('lock','wx');setTimeout(()=>{fs.closeSync(f);fs.unlinkSync('lock')},60)"`;
  await fixture({ test: script, build: script }, async (root) => {
    const report = await runValidation({ workspace: root, concurrency: 2, tasks: [
      { id: "a", step: "test", resourceGroup: "dist" }, { id: "b", step: "build", resourceGroup: "dist" },
    ] });
    assert.equal(report.ok, true);
    assert.ok(report.steps[1]!.startedAt >= report.steps[0]!.finishedAt);
  });
});
test("cancelled tasks settle without executing and timeout has a distinct status", async () => {
  await fixture({ test: 'node -e "setTimeout(()=>{},10000)"' }, async (root) => {
    const controller = new AbortController(); controller.abort();
    const report = await runValidation({ workspace: root, signal: controller.signal, tasks: [{ id: "a", step: "test" }] });
    assert.equal(report.steps[0]?.status, "cancelled");
    const timed = await runValidation({ workspace: root, timeoutMs: 50, tasks: [{ id: "a", step: "test" }] });
    assert.equal(timed.steps[0]?.status, "timed_out");
    assert.equal(timed.ok, false);
  });
});

test("independent task intervals overlap only when concurrency permits", async () => {
  await fixture({ test: 'node -e "setTimeout(()=>{},80)"', build: 'node -e "setTimeout(()=>{},80)"' }, async root => {
    const report = await runValidation({ workspace: root, concurrency: 2, tasks: [{ id: "a", step: "test" }, { id: "b", step: "build" }] });
    assert.equal(report.ok, true);
    const [a, b] = report.steps;
    assert.ok(a!.startedAt < b!.finishedAt && b!.startedAt < a!.finishedAt);
  });
});
test("timeout kills descendants without leaving delayed writes", { skip: process.platform === "win32" }, async () => {
  await fixture({ test: 'node -e "setTimeout(()=>require(\'fs\').writeFileSync(\'leaked\',\'bad\'),1500)"' }, async root => {
    const promise = runValidation({ workspace: root, timeoutMs: 500, tasks: [{ id: "a", step: "test" }] });
    const report = await promise;
    assert.equal(report.steps[0]?.status, "timed_out");
    await new Promise(resolve => setTimeout(resolve, 1200));
    await assert.rejects(readFile(path.join(root, "leaked")));
  });
});
test("in-flight cancellation settles both running and queued tasks", async () => {
  await fixture({ test: 'node -e "setTimeout(()=>{},10000)"', build: 'node -e "setTimeout(()=>{},10000)"' }, async root => {
    const controller = new AbortController();
    const pending = runValidation({ workspace: root, concurrency: 2, signal: controller.signal, tasks: [
      { id: "a", step: "test" }, { id: "b", step: "build" }, { id: "c", step: "test", dependsOn: ["a"] },
    ] });
    const timer = setTimeout(() => controller.abort(), 200);
    try {
      const report = await pending;
      assert.equal(report.ok, false);
      assert.deepEqual(report.steps.map(s => s.status), ["cancelled", "cancelled", "cancelled"]);
    } finally { clearTimeout(timer); }
  });
});
test("in-flight abort settles running and pending tasks", async () => {
  await fixture({ test: 'node -e "setTimeout(()=>{},10000)"', build: log("should-not-run") }, async root => {
    const controller = new AbortController();
    const running = runValidation({ workspace: root, signal: controller.signal, tasks: [
      { id: "running", step: "test" }, { id: "pending", step: "build", dependsOn: ["running"] },
    ] });
    const timer = setTimeout(() => controller.abort(), 100);
    try {
      const report = await running;
      assert.deepEqual(report.steps.map(step => step.status), ["cancelled", "cancelled"]);
      assert.equal(report.ok, false);
      await assert.rejects(readFile(path.join(root, "events")));
    } finally { clearTimeout(timer); }
  });
});
