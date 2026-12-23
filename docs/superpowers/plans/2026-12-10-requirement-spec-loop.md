# Requirement Spec Loop Implementation Plan

> **Current command note:** this historical plan used `/spec`, `/spec-run`, and
> `/spec-continue`. The implemented TUI command is now the unified
> `/specdev [<requirement>]`: with a requirement it clarifies and saves a spec;
> bare `/specdev` chooses a fresh run or a gap continuation from saved state.
> The exact `/specdev run` and `/specdev continue` forms are compatibility
> aliases. The old dash commands are no longer recognized.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `/spec`, `/spec-run`, and `/spec-continue` so the current model confirms a requirement, a `coder` subagent implements it, and the current model reviews acceptance criteria for at most two rounds.

**Architecture:** Keep the already-written pure helpers in `src/requirement/loop.ts` and `src/requirement/spec.ts`. Add a TUI-free controller that receives injected `runCoder` and `runReview` functions, persist its progress on the existing plan document, and wire slash commands through the command cascade. Do not edit `src/tui/AgentSessionApp.tsx`.

**Tech Stack:** TypeScript, Node.js `node:test`, existing plan document store, existing `subagent` tool, Ink TUI command cascade.

**Spec:** This plan is the updated source of truth for the requirement-loop feature. `src/requirement/loop.ts` and `src/requirement/spec.ts` are already implemented and tested.

## Global Constraints

- Node.js `>=22.19.0`; TypeScript strict mode; local imports keep explicit `.ts` extensions.
- New TUI notices are English. The `/spec` prompt may keep its existing Chinese requirement headings because `parseAcceptanceCriteria` matches `## 验收标准`.
- Do not edit, stash, or revert `src/tui/AgentSessionApp.tsx`. Its uncommitted split stays untouched.
- Do not fix the six pre-existing `npm run typecheck` errors. Record them before editing and require zero new diagnostics at the end.
- The controller performs no TUI, filesystem, model, or tool I/O. Persistence and tool calls stay in the command layer.
- A coder model must already be set with `/model-role coder <profile>` in `localRoleLlmConfigsRef`. `/spec-run` never falls back to the current model.
- Review is read-only. Missing criteria and unparseable verdicts are failures, never success.
- Default maximum is 2 rounds. Round 2 receives only unmet criteria. Multiple coder subtasks still count as one round.
- Register slash commands only after their handlers exist.

---

### Task 1: Record the typecheck baseline

**Files:**
- Create: `docs/superpowers/plans/2026-12-10-requirement-spec-loop-typecheck-baseline.txt`
- Test: none; this records the existing compiler state.

**Interfaces:**
- Consumes: the current working tree.
- Produces: a text baseline used by Task 6.

- [ ] **Step 1: Run the existing typecheck**

Run: `npm run typecheck > docs/superpowers/plans/2026-12-10-requirement-spec-loop-typecheck-baseline.txt 2>&1 || true`

Expected: the command exits non-zero, and the saved file contains the current six diagnostics. Do not edit source to remove them.

- [ ] **Step 2: Confirm the protected file was not changed**

Run: `git diff --name-only -- src/tui/AgentSessionApp.tsx`

Expected: no new output caused by this task. Existing uncommitted changes may already be present; do not stage or revert them.

### Task 2: Add the requirement-session controller

**Files:**
- Create: `src/requirement/session.ts`
- Test: `test/requirement-session.test.ts`

**Interfaces:**
- Consumes: `decideNextRound`, `buildGapRetryPrompt`, `parseAcceptanceCriteria`, `buildSpecVerifyPrompt`, and `parseJudgements`.
- Produces:

```ts
export type RequirementPhase =
  | "needs-approval"
  | "needs-coder-model"
  | "running"
  | "done"
  | "gap-report"
  | "cancelled";

export type RequirementSession = {
  task: string;
  criteria: string[];
  round: number;
  maxRounds: number;
  phase: RequirementPhase;
  judgements?: CriterionJudgement[];
};

export type RequirementRunner = {
  runCoder(prompt: string, signal?: AbortSignal): Promise<string>;
  runReview(prompt: string, signal?: AbortSignal): Promise<string>;
};

export function createRequirementSession(
  task: string,
  criteria: string[],
  maxRounds?: number,
): RequirementSession;

export async function runRequirementRound(
  session: RequirementSession,
  runner: RequirementRunner,
  signal?: AbortSignal,
): Promise<RequirementSession>;
```

- [ ] **Step 1: Write the failing controller tests**

```ts
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createRequirementSession,
  runRequirementRound,
} from "../src/requirement/session.ts";

const criteria = ["writes src/a.ts", "adds a test"];
const pass = (text: string) => JSON.stringify([
  { criterion: "writes src/a.ts", passed: true, evidence: text },
  { criterion: "adds a test", passed: true, evidence: text },
]);

describe("runRequirementRound", () => {
  it("finishes when the first review passes every criterion", async () => {
    const calls: string[] = [];
    const next = await runRequirementRound(createRequirementSession("ship it", criteria), {
      runCoder: async (prompt) => { calls.push(prompt); return "changed src/a.ts"; },
      runReview: async () => pass("verified"),
    });
    assert.equal(next.phase, "done");
    assert.equal(calls.length, 1);
  });

  it("retries only unmet criteria and then reports the remaining gap", async () => {
    const coderPrompts: string[] = [];
    let review = 0;
    const next = await runRequirementRound(createRequirementSession("ship it", criteria, 2), {
      runCoder: async (prompt) => { coderPrompts.push(prompt); return "partial"; },
      runReview: async () => {
        review += 1;
        return JSON.stringify([
          { criterion: "writes src/a.ts", passed: true, evidence: "seen" },
          { criterion: "adds a test", passed: false, evidence: "missing" },
        ]);
      },
    });
    assert.equal(next.phase, "gap-report");
    assert.equal(next.round, 2);
    assert.equal(coderPrompts.length, 2);
    assert.match(coderPrompts[1]!, /adds a test/);
    assert.doesNotMatch(coderPrompts[1]!, /writes src\/a\.ts/);
    assert.equal(review, 2);
  });

  it("treats an unparseable review as failure", async () => {
    const next = await runRequirementRound(createRequirementSession("ship it", criteria, 1), {
      runCoder: async () => "done",
      runReview: async () => "not json",
    });
    assert.equal(next.phase, "gap-report");
    assert.equal(next.judgements?.[0]?.passed, false);
  });

  it("stops when the abort signal is already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const next = await runRequirementRound(
      createRequirementSession("ship it", criteria),
      { runCoder: async () => "unused", runReview: async () => pass("unused") },
      controller.signal,
    );
    assert.equal(next.phase, "cancelled");
  });
});
```

- [ ] **Step 2: Run the test and verify the missing module fails**

Run: `npx tsx --test test/requirement-session.test.ts`

Expected: FAIL because `src/requirement/session.ts` does not exist.

- [ ] **Step 3: Implement the controller**

```ts
import { buildGapRetryPrompt, decideNextRound, parseJudgements, type CriterionJudgement } from "./loop.ts";

export type RequirementPhase =
  | "needs-approval" | "needs-coder-model" | "running" | "done" | "gap-report" | "cancelled";

export type RequirementSession = {
  task: string;
  criteria: string[];
  round: number;
  maxRounds: number;
  phase: RequirementPhase;
  judgements?: CriterionJudgement[];
};

export type RequirementRunner = {
  runCoder(prompt: string, signal?: AbortSignal): Promise<string>;
  runReview(prompt: string, signal?: AbortSignal): Promise<string>;
};

export function createRequirementSession(task: string, criteria: string[], maxRounds = 2): RequirementSession {
  return { task, criteria, round: 0, maxRounds, phase: "needs-approval" };
}

function cancelled(): RequirementSession {
  return { task: "", criteria: [], round: 0, maxRounds: 0, phase: "cancelled" };
}

export async function runRequirementRound(
  session: RequirementSession,
  runner: RequirementRunner,
  signal?: AbortSignal,
): Promise<RequirementSession> {
  let current = { ...session, phase: "running" as const };
  while (current.phase === "running") {
    if (signal?.aborted) return { ...current, phase: "cancelled" };
    const round = current.round + 1;
    const coderPrompt = round === 1
      ? current.task
      : buildGapRetryPrompt(current.task, current.judgements?.filter((item) => !item.passed) ?? []);
    const report = await runner.runCoder(coderPrompt, signal);
    if (signal?.aborted) return { ...current, round, phase: "cancelled" };
    const verdict = parseJudgements(await runner.runReview(
      `Task: ${current.task}\n\nCoder report:\n${report}`,
      signal,
    ));
    const decision = decideNextRound(verdict, round, current.maxRounds, current.criteria);
    if (decision.kind === "done") return { ...current, round, phase: "done", judgements: verdict };
    current = { ...current, round, judgements: decision.gaps };
    if (decision.kind === "gap-report") return { ...current, phase: "gap-report" };
  }
  return cancelled();
}
```

The review prompt in the final implementation must call the existing `buildSpecVerifyPrompt(current.criteria, report)` instead of the inline template above. Keep the rest of the control flow.

- [ ] **Step 4: Run the controller test**

Run: `npx tsx --test test/requirement-session.test.ts`

Expected: PASS, including pass, retry, unparseable verdict, and cancellation.

### Task 3: Persist spec progress on the plan document

**Files:**
- Modify: `src/plan/document.ts`
- Modify: `src/plan/format.ts`
- Test: `test/requirement-plan-document.test.ts`

**Interfaces:**
- Consumes: `RequirementSession` fields `task`, `criteria`, `round`, `maxRounds`, `phase`, and `judgements`.
- Produces: optional `PlanDocument.requirement` and preview text containing `requirement:` and the current phase.

- [ ] **Step 1: Write the failing document test**

```ts
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createPlanDocument } from "../src/plan/document.ts";
import { formatPlanDocumentPreview } from "../src/plan/format.ts";

describe("plan requirement metadata", () => {
  it("stores and previews spec progress", () => {
    const doc = createPlanDocument({
      prompt: "ship it",
      rawMarkdown: "## 验收标准\n- [ ] writes src/a.ts",
      cwd: "/tmp/ws",
      requirement: {
        task: "ship it",
        criteria: ["writes src/a.ts"],
        round: 1,
        maxRounds: 2,
        phase: "running",
      },
    });
    assert.equal(doc.requirement?.phase, "running");
    assert.match(formatPlanDocumentPreview(doc), /requirement:[\s\S]*phase:\s+running/);
  });
});
```

- [ ] **Step 2: Run the test and verify the new field fails**

Run: `npx tsx --test test/requirement-plan-document.test.ts`

Expected: FAIL because `createPlanDocument` does not accept `requirement`.

- [ ] **Step 3: Add the optional document field and preview lines**

Add this type to `src/plan/document.ts` and add optional `requirement?: PlanRequirementState` to `PlanDocument` and `createPlanDocument`'s input. Copy it onto the returned document when present.

```ts
export type PlanRequirementState = {
  task: string;
  criteria: string[];
  round: number;
  maxRounds: number;
  phase: "needs-approval" | "needs-coder-model" | "running" | "done" | "gap-report" | "cancelled";
  judgements?: Array<{ criterion: string; passed: boolean; evidence: string }>;
};
```

In `formatPlanDocumentPreview`, after the execution block, print:

```ts
if (doc.requirement) {
  lines.push("  requirement:");
  lines.push(`    phase:    ${doc.requirement.phase}`);
  lines.push(`    round:    ${doc.requirement.round}/${doc.requirement.maxRounds}`);
  lines.push(`    criteria: ${doc.requirement.criteria.length}`);
}
```

- [ ] **Step 4: Run the document test**

Run: `npx tsx --test test/requirement-plan-document.test.ts`

Expected: PASS.

### Task 4: Parse spec commands without registering them

**Files:**
- Create: `src/tui/requirement-commands.ts`
- Modify: `src/tui/plan-commands.ts` (capture type only)
- Modify: `src/tui/session/command-cascade.ts` (capture type only)
- Modify: `src/tui/session/turn-execution.ts` (capture type only)
- Modify: `src/tui/hooks/useSessionRuntimeRefs.ts` (capture type only)
- Modify: `src/tui/hooks/useCommandCascadeContext.ts` (capture type only)
- Test: `test/requirement-commands.test.ts`

**Interfaces:**
- Consumes: `SPEC_CLARIFY_SUFFIX`, `parseAcceptanceCriteria`, and `PlanDocument`.
- Produces:

```ts
export type PlanCapture = { prompt: string; kind?: "plan" | "spec" };

export type RequirementCommand =
  | { kind: "spec"; task: string; prompt: string }
  | { kind: "run" }
  | { kind: "continue" }
  | { kind: "invalid"; text: string };

export function parseRequirementCommand(input: string): RequirementCommand | undefined;
export function specSavedNotice(): string;
export function missingCoderModelNotice(profileNames: readonly string[]): string;
```

- [ ] **Step 1: Write failing parser tests**

```ts
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  missingCoderModelNotice,
  parseRequirementCommand,
  specSavedNotice,
} from "../src/tui/requirement-commands.ts";

describe("parseRequirementCommand", () => {
  it("builds a spec prompt and leaves other commands untouched", () => {
    const parsed = parseRequirementCommand("/spec ship it");
    assert.equal(parsed?.kind, "spec");
    if (parsed?.kind === "spec") assert.match(parsed.prompt, /SPEC MODE/);
    assert.equal(parseRequirementCommand("/plan ship it"), undefined);
  });

  it("rejects a bare spec command and accepts run and continue", () => {
    assert.deepEqual(parseRequirementCommand("/spec"), { kind: "invalid", text: "Usage: /spec <requirement>" });
    assert.deepEqual(parseRequirementCommand("/spec-run"), { kind: "run" });
    assert.deepEqual(parseRequirementCommand("/spec-continue"), { kind: "continue" });
  });

  it("names the required next commands and coder profile choices", () => {
    assert.match(specSavedNotice(), /\/plan-approve[\s\S]*\/spec-run/);
    assert.match(missingCoderModelNotice(["alpha", "beta"]), /\/model-role coder[\s\S]*alpha[\s\S]*beta/);
  });
});
```

- [ ] **Step 2: Run the parser test**

Run: `npx tsx --test test/requirement-commands.test.ts`

Expected: FAIL because the module does not exist.

- [ ] **Step 3: Add the parser and widen the capture type**

```ts
import { SPEC_CLARIFY_SUFFIX } from "../requirement/spec.ts";

export type PlanCapture = { prompt: string; kind?: "plan" | "spec" };
export type RequirementCommand =
  | { kind: "spec"; task: string; prompt: string }
  | { kind: "run" } | { kind: "continue" }
  | { kind: "invalid"; text: string };

export function parseRequirementCommand(input: string): RequirementCommand | undefined {
  const trimmed = input.trim();
  const spec = trimmed.match(/^\/spec(?:\s+([\s\S]+))?$/i);
  if (spec && !trimmed.startsWith("/spec-")) {
    const task = spec[1]?.trim() ?? "";
    return task ? { kind: "spec", task, prompt: `${task}${SPEC_CLARIFY_SUFFIX}` } : { kind: "invalid", text: "Usage: /spec <requirement>" };
  }
  if (trimmed === "/spec-run") return { kind: "run" };
  if (trimmed === "/spec-continue") return { kind: "continue" };
  return undefined;
}

export function specSavedNotice(): string {
  return "Spec saved and waiting for approval.\nNext: /plan-approve, then /spec-run.";
}

export function missingCoderModelNotice(profileNames: readonly string[]): string {
  const choices = profileNames.length > 0 ? profileNames.join("\n") : "(no saved profiles)";
  return `No coder model is set for this conversation.\nSet one with /model-role coder <profile>\n\nSaved profiles:\n${choices}`;
}
```

Replace every `{ prompt: string } | null` plan-capture annotation with `PlanCapture | null`, importing `PlanCapture` from `src/tui/requirement-commands.ts`. Keep the runtime value `{ prompt: task }` unchanged in this task. Do not add command names to `SLASH_COMMANDS` yet.

- [ ] **Step 4: Run parser and plan command tests**

Run: `npx tsx --test test/requirement-commands.test.ts test/plan-tui-commands.test.ts`

Expected: PASS. Existing plan commands still save ordinary plans.

### Task 5: Wire spec commands through the cascade

**Files:**
- Modify: `src/tui/session/command-domains.ts`
- Modify: `src/tui/plan-commands.ts` (`finalizePlanCapture` spec branch)
- Modify: `src/tui/slash-commands.ts` (registration only after handlers pass)
- Test: `test/tui-command-cascade.test.ts`

**Interfaces:**
- Consumes: `parseRequirementCommand`, `runRequirementRound`, `localRoleLlmConfigsRef.current.coder`, `runDirectToolRef("subagent", ...)`, and `PlanDocument.requirement`.
- Produces: `/spec` starts a plan-mode capture with `kind: "spec"`; `/spec-run` and `/spec-continue` execute the controller and emit English notices.

- [ ] **Step 1: Add a failing cascade test**

Add this case beside the existing `/mcp` test:

```ts
it("routes /spec into a spec capture without executing code", async () => {
  const h = await makeHarness();
  try {
    const result = await runCommandCascade(h.ctx, "/spec ship it");
    assert.equal(result.handled, false);
    assert.equal(h.ctx.planCaptureRef.current?.kind, "spec");
    assert.match(String(result.planTurnOverride?.prompt), /SPEC MODE/);
  } finally {
    await h.cleanup();
  }
});
```

Extend the harness type so `planCaptureRef.current` accepts `{ prompt: string; kind?: "plan" | "spec" }`.

- [ ] **Step 2: Run the cascade test**

Run: `npx tsx --test test/tui-command-cascade.test.ts`

Expected: FAIL because `/spec` is not routed.

- [ ] **Step 3: Route commands in the plan family**

In `handlePlanAndModelCommands`, before `parsePlanTurnOverride`:

```ts
const requirementCommand = parseRequirementCommand(trimmed);
if (requirementCommand?.kind === "invalid") {
  dispatch({ type: "ADD_NOTICE", title: "Spec", text: requirementCommand.text });
  setInput("");
  return { handled: { handled: true }, planTurnOverride: null };
}
if (requirementCommand?.kind === "spec") {
  planCaptureRef.current = { prompt: requirementCommand.task, kind: "spec" };
  execCaptureRef.current = null;
  setInput("");
  return {
    handled: undefined,
    planTurnOverride: {
      displayText: trimmed,
      prompt: requirementCommand.prompt,
      forceMode: "plan",
    },
  };
}
```

For `/spec-run` and `/spec-continue`, stop with `missingCoderModelNotice` when `localRoleLlmConfigsRef.current.coder` is absent. Otherwise load the current plan, require `status === "approved"` for run and `requirement.phase === "gap-report"` for continue, parse criteria from `rawMarkdown`, call `runRequirementRound`, update `doc.requirement` through `updatePlanDocument`, and dispatch one notice: `Spec complete`, `Spec gaps`, or `Spec cancelled`.

The coder closure calls:

```ts
await ctx.runDirectToolRef("subagent", {
  profile: "coder",
  task: prompt,
  background: false,
});
```

The review closure calls the existing session turn runner only in `plan` mode and returns its assistant text. A tool error or abort returns `phase: "cancelled"` and must not mark the spec done.

In `finalizePlanCapture`, when `capture.kind === "spec"`, save the plan normally, then replace the generic saved text with `specSavedNotice()`.

- [ ] **Step 4: Register the commands last**

Add these entries to `SLASH_COMMANDS` immediately after the plan entries:

```ts
{ name: "spec", usage: "/spec <requirement>", description: "Clarify a requirement and save acceptance criteria" },
{ name: "spec-run", usage: "/spec-run", description: "Run the approved spec with the coder model" },
{ name: "spec-continue", usage: "/spec-continue", description: "Continue one more round after a spec gap report" },
```

- [ ] **Step 5: Run the command tests**

Run: `npx tsx --test test/tui-command-cascade.test.ts test/requirement-commands.test.ts test/requirement-session.test.ts`

Expected: PASS. `/spec` is handled by the cascade, and the command list contains all three commands.

### Task 6: Verify no new type errors

**Files:**
- Modify: none expected.
- Test: `docs/superpowers/plans/2026-12-10-requirement-spec-loop-typecheck-baseline.txt`

**Interfaces:**
- Consumes: all previous tasks.
- Produces: a passing focused suite and a current typecheck diff with no new diagnostics.

- [ ] **Step 1: Run the requirement and cascade tests**

Run: `npx tsx --test test/requirement-loop.test.ts test/requirement-spec.test.ts test/requirement-session.test.ts test/requirement-plan-document.test.ts test/requirement-commands.test.ts test/tui-command-cascade.test.ts`

Expected: PASS.

- [ ] **Step 2: Compare typecheck output with the baseline**

Run: `npm run typecheck > /tmp/requirement-spec-loop-typecheck.txt 2>&1 || true && diff -u docs/superpowers/plans/2026-12-10-requirement-spec-loop-typecheck-baseline.txt /tmp/requirement-spec-loop-typecheck.txt`

Expected: no new diagnostic lines. Do not repair the six pre-existing errors.

- [ ] **Step 3: Confirm the protected component stayed untouched by this work**

Run: `git diff -- src/tui/AgentSessionApp.tsx`

Expected: only the user's pre-existing uncommitted split. This plan must not add requirement-loop edits to that file.

---

## Self-review

- Spec coverage: command flow is Task 5; controller decisions are Task 2; coder-model guard is Task 5; read-only review and failure handling are Tasks 2 and 5; persistence and `/plan-show` progress are Task 3.
- Placeholder scan: every task has exact files, commands, and code or a direct editing point.
- Type consistency: `RequirementSession`, `PlanCapture`, and `PlanRequirementState` use the same phase names in Tasks 2 through 5.
