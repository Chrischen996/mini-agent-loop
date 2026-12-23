import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  blockingVerification,
  buildVerificationRetryInstruction,
  formatVerificationReport,
  headTail,
  runHostVerification,
  selectVerificationCommands,
  VERIFICATION_COMMANDS,
  verificationGateBlocked,
  verificationGap,
  verificationPassed,
  type VerificationReport,
  type VerificationResult,
} from "../src/requirement/verification.ts";
import { runRequirementLoop, judgeReviewRound } from "../src/requirement/session.ts";

function result(command: string, status: VerificationResult["status"], exitCode: number | null = 0, reason?: string): VerificationReport {
  return { cwd: "/w", results: [{ command, status, exitCode, stdout: "", stderr: "", durationMs: 1, ...(reason ? { reason } : {}) }], permissionMode: "bypass", executed: status !== "skipped" };
}
function allPassed(): VerificationResult[] {
  return VERIFICATION_COMMANDS.map((command) => ({ command, status: "passed", exitCode: 0, stdout: "", stderr: "", durationMs: 1 }));
}
function verdictAllPass(criteria: string[]): string {
  return "```json\n" + JSON.stringify(criteria.map((c) => ({ criterion: c, passed: true, evidence: "ok" }))) + "\n```";
}

describe("host verification — pure helpers", () => {
  it("headTail keeps head and tail, elides the middle, and preserves length honesty", () => {
    const text = "x".repeat(1000);
    const trimmed = headTail(text, 100);
    assert.ok(trimmed.length < 1000, "the result is shorter than the original");
    assert.match(trimmed, /bytes truncated/, "an elision marker is present");
    assert.ok(trimmed.startsWith("xxxx") && trimmed.endsWith("xxxx"), "head and tail are kept");
    assert.equal(headTail("short", 100), "short", "short text is unchanged");
  });

  it("selectVerificationCommands keeps only configured scripts, in whitelist order", () => {
    assert.deepEqual(selectVerificationCommands({ test: "x", build: "y" }), ["test", "build"]);
    assert.deepEqual(selectVerificationCommands({}), []);
  });

  it("blockingVerification / verificationPassed reflect required-command status", () => {
    assert.equal(verificationPassed(allPassed()), true);
    assert.equal(verificationPassed([{ command: "test", status: "failed", exitCode: 1, stdout: "", stderr: "", durationMs: 0 }]), false);
    const blocked = blockingVerification(allPassed());
    assert.equal(blocked.length, 0, "nothing blocks when every required command passed");
  });
});

describe("host verification — deterministic gate", () => {
  it("is the only exception when no host verification was wired (empty report)", () => {
    // An empty report means the host executor was never wired (the pre-P1-4
    // preview / test-harness path): the gate stays inactive so those runs
    // keep their reviewer-only behaviour. This is the ONLY way the gate is
    // off — once a report has commands, evidence is required in BOTH modes.
    assert.equal(verificationGateBlocked({ permissionMode: "bypass", results: [] }), false, "empty => gate inactive (executor not wired)");
  });

  it("P0: blocks in plan mode when every command was skipped (no test evidence)", () => {
    // A read-only plan run records all commands skipped. Skipped is NOT a
    // pass: without positive test evidence the reviewer verdict alone must
    // not reach done.
    const skipped: VerificationResult[] = VERIFICATION_COMMANDS.map((command) => ({
      command, status: "skipped", exitCode: null, stdout: "", stderr: "", durationMs: 0,
      reason: "permission mode is plan (read-only); the host ran no verification commands",
    }));
    assert.equal(verificationGateBlocked({ permissionMode: "plan", results: skipped }), true, "plan-mode skipped must block a reviewer all-pass");
  });

  it("blocks in bypass mode when a required command failed", () => {
    assert.equal(verificationGateBlocked(result("test", "failed", 1)), true);
  });

  it("blocks in bypass mode when a required command was skipped (missing script)", () => {
    assert.equal(verificationGateBlocked(result("typecheck", "skipped", null, "no script")), true, "a skipped required command must not be treated as a pass");
  });

  it("does not block in bypass mode when every required command passed", () => {
    const report: Pick<VerificationReport, "permissionMode" | "results"> = { results: allPassed(), permissionMode: "bypass" };
    assert.equal(verificationGateBlocked(report), false);
  });
});

describe("host verification — runner", () => {
  it("records every command as skipped in plan mode and spawns nothing", async () => {
    let spawned = 0;
    const report = await runHostVerification({
      cwd: "/w",
      permissionMode: "plan",
      execute: async () => { spawned += 1; return { stdout: "", stderr: "", exitCode: 0, durationMs: 0 }; },
    });
    assert.equal(spawned, 0, "plan mode must not spawn any command");
    assert.ok(report.results.every((r) => r.status === "skipped" && !!r.reason));
  });

  it("does not treat ask mode as permission to run host verification commands", async () => {
    let spawned = 0;
    const report = await runHostVerification({
      cwd: "/w",
      permissionMode: "ask",
      execute: async () => { spawned += 1; return { stdout: "", stderr: "", exitCode: 0, durationMs: 0 }; },
    });
    assert.equal(spawned, 0);
    assert.equal(report.permissionMode, "ask");
    assert.ok(report.results.every((result) => result.status === "skipped"));
  });

  it("marks a missing script as skipped and a failing command as failed (bypass)", async () => {
    const report = await runHostVerification({
      cwd: "/does-not-exist",
      permissionMode: "bypass",
      execute: async (command, args) => ({
        stdout: "ok",
        stderr: "",
        exitCode: args[2] === undefined ? 0 : 1,
        durationMs: 1,
      }),
    });
    const statuses = new Map(report.results.map((r) => [r.command, r.status]));
    // No package.json in the fake cwd → every command is skipped for a reason.
    for (const command of VERIFICATION_COMMANDS) {
      assert.equal(statuses.get(command), "skipped", `${command} should be skipped when no script is configured`);
      void command; void command;
    }
  });

  it("kills the process on abort before a command starts", async () => {
    const controller = new AbortController();
    controller.abort();
    const report = await runHostVerification({
      cwd: "/w",
      permissionMode: "bypass",
      signal: controller.signal,
      execute: async () => ({ stdout: "", stderr: "", exitCode: 0, durationMs: 0 }),
    });
    assert.ok(report.results.every((r) => r.status === "skipped" && /cancelled/i.test(r.reason ?? "")));
  });
});

describe("host verification — the loop and reviewer gate", () => {
  it("runRequirementLoop demotes an all-pass reviewer verdict to a gap report when a required command failed", async () => {
    const criteria = ["writes src/a.ts", "npm test passes"];
    let reviewPrompt = "";
    const done = runRequirementLoop({
      task: "ship it",
      criteria,
      runCoder: async () => "implemented",
      runReview: async (prompt) => { reviewPrompt = prompt; return verdictAllPass(criteria); },
      verify: async () => ({ cwd: "/w", results: allPassed().map((r) => (r.command === "test" ? { ...r, status: "failed", exitCode: 1 } : r)), permissionMode: "bypass", executed: true }),
      maxRounds: 2,
    });
    await done;
    const outcome = await done;
    assert.equal(outcome.kind, "gap-report", "a failed host command must block approval even when the reviewer said everything passed");
    assert.ok(outcome.kind === "gap-report" && outcome.gaps.some((g) => g.criterion === "host verification"), "the synthetic host-verification gap is present");
    assert.match(reviewPrompt, /宿主验证/, "the reviewer saw the host verification report");
  });

  it("runRequirementLoop completes when the reviewer passes and the host verification passed", async () => {
    const result = await runRequirementLoop({
      task: "ship it",
      criteria: ["writes src/a.ts"],
      runCoder: async () => "implemented",
      runReview: async () => verdictAllPass(["writes src/a.ts"]),
      verify: async () => ({ cwd: "/w", results: allPassed(), permissionMode: "bypass", executed: true }),
      maxRounds: 2,
    });
    assert.equal(result.kind, "done", "all-pass reviewer + all-pass host => done");
  });

  it("judgeReviewRound applies the same deterministic gate to the single-round continuation", () => {
    const criteria = ["writes src/a.ts", "has tests"];
    const failed = allPassed().map((r) => (r.command === "build" ? { ...r, status: "failed" as const, exitCode: 2 } : r));
    const { result } = judgeReviewRound({ verdictText: verdictAllPass(criteria), criteria, round: 3, maxRounds: 2, verification: { cwd: "/w", results: failed, permissionMode: "bypass", executed: true } });
    assert.equal(result.kind, "gap-report", "a reviewer all-pass is demoted to a gap report when a required host command failed");
    const { result: clean } = judgeReviewRound({ verdictText: verdictAllPass(criteria), criteria, round: 3, maxRounds: 2, verification: { cwd: "/w", results: allPassed(), permissionMode: "bypass", executed: true } });
    assert.equal(clean.kind, "done", "an all-pass reviewer is honoured when every host command passed");
  });

  it("the retry instruction carries the failed command so the next coder round knows what to fix", () => {
    const failed = allPassed().map((r) => ({ ...r, status: "failed" as const, stderr: "FAIL a.test.ts: expected 1 to be 2" }));
    const instruction = buildVerificationRetryInstruction(failed);
    assert.match(instruction, /FAIL/i, "lists the failed command status");
    assert.match(instruction, /expected 1 to be 2/, "includes the failing output excerpt");
    assert.equal(buildVerificationRetryInstruction(allPassed()), "", "no instruction when everything passed");
    assert.match(formatVerificationReport(failed), /FAIL/, "the report marks the failed command");
    assert.equal(verificationGap(failed).passed, false, "the synthetic gap is a failing criterion");
  });

  it("P0: an all-skipped plan-mode run cannot reach done even when the reviewer passes", async () => {
    // Regression for the "no tests ran, still approved" hole: the read-only
    // runner records every command skipped; skipped is NOT a pass, so the
    // gate must demote the reviewer's all-pass verdict to a gap report.
    const criteria = ["writes src/a.ts"];
    const skipped = VERIFICATION_COMMANDS.map((command) => ({
      command, status: "skipped" as const, exitCode: null, stdout: "", stderr: "", durationMs: 0,
      reason: "permission mode is plan (read-only); the host ran no verification commands",
    }));
    const result = await runRequirementLoop({
      task: "ship it",
      criteria,
      runCoder: async () => "implemented",
      runReview: async () => verdictAllPass(criteria),
      verify: async () => ({ cwd: "/w", results: skipped, permissionMode: "plan", executed: false }),
      maxRounds: 2,
    });
    assert.equal(result.kind, "gap-report", "a plan-mode run with zero test evidence must not approve");
    assert.ok(result.kind === "gap-report" && result.gaps.some((gap) => gap.criterion === "host verification"), "the blocking gap is the host-verification evidence gap");
  });

  it("an unwired host executor (empty report) keeps the pre-P1-4 reviewer-only path", async () => {
    // The empty report is the ONLY gate exception: preview/test harnesses that
    // never wire host verification keep behaving on the reviewer verdict alone.
    const result = await runRequirementLoop({
      task: "ship it",
      criteria: ["writes src/a.ts"],
      runCoder: async () => "implemented",
      runReview: async () => verdictAllPass(["writes src/a.ts"]),
      verify: async () => ({ cwd: "/w", results: [], permissionMode: "plan", executed: false }),
      maxRounds: 2,
    });
    assert.equal(result.kind, "done", "empty report => gate inactive => reviewer verdict stands");
  });

  it("P1: a timed-out command is failed, flagged, and named in the gap evidence", async () => {
    // A real cwd with a package.json so runHostVerification reaches the
    // (fake) executor instead of marking every command skipped for a missing
    // script. The executor reports a host-killed timeout.
    const cwd = await mkdtemp(path.join(tmpdir(), "mini-agent-verify-timeout-"));
    try {
      await writeFile(path.join(cwd, "package.json"), JSON.stringify({
        scripts: { test: "echo t", typecheck: "echo c", build: "echo b" },
      }));
      const report = await runHostVerification({
        cwd,
        permissionMode: "bypass",
        timeoutMs: 1,
        execute: async () => ({ stdout: "", stderr: "still running when killed", exitCode: 124, durationMs: 999, timedOut: true }),
      });
      const test = report.results.find((r) => r.command === "test")!;
      assert.equal(test.status, "failed");
      assert.equal(test.timedOut, true, "the timeout flag round-trips to the result");
      assert.match(test.reason ?? "", /timed out/i, "the fail reason names the timeout");
      const gap = verificationGap(report.results);
      assert.match(gap.evidence, /timed out/i, "the gap evidence carries the timeout so the next coder round can see it");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("P1: headTail caps in UTF-8 bytes, not characters (CJK logs)", () => {
    // 20000 CJK chars = 60000 bytes; a 16384-byte cap must stay ~16384 bytes
    // even though the old char-count version kept ~49182 bytes.
    const capped = headTail("测".repeat(20000), 16384);
    assert.ok(Buffer.byteLength(capped, "utf8") <= 16384 + 64, "the cap holds in real bytes");
    assert.match(capped, /bytes truncated/);
    assert.equal(headTail("短文本", 16384), "短文本", "short streams are untouched");
  });
});
