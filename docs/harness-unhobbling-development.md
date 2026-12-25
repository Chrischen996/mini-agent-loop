# Harness Unhobbling Development Plan

Date: 2026-12-11

Goal: stop the default harness from prescribing how the model works, while keeping permission, sandbox, and path boundaries unchanged.

This plan follows the audit against Lance Martin's *Unhobbling agent harnesses*. It is a development document, not a claim that the changes are already shipped. The companion dataset is `docs/harness-unhobbling-simulated-data.md`.

## Current decision

The runtime is already capability-driven at the tool boundary. The pressure is in three default behaviors:

- `buildSystemPrompt` tells the model it is an orchestrator and must delegate non-trivial work, finish every step in one response, and maintain `TodoWrite`.
- `loadAutoSubagentOptionsFromEnv` keeps the legacy keyword preflight off unless
  `MINI_AGENT_AUTO_SUBAGENT=1` is explicitly set.
- Goal continuation injects a long completion and blocked audit on every continuation.

Security behavior stays. `plan` mode, workspace path checks, symlink protection, sandbox defaults, MCP opt-in, and the tool broker are not loosened to improve a metric.

## Invariants

- Validate tool arguments before execution. Failures stay `isError` tool results.
- Every tool call gets a result before the next model call.
- Runs have no turn-count hard stop: `maxTurns` is removed, and exits are driven
  by a final answer, no pending tool work/input, a hook stop,
  cancellation/interruption, error, or budget exhaustion.
- `plan` remains read-only. `bypass` still passes through sandbox and path checks.
- Do not add new user-facing Chinese text. Existing Chinese strings in `src/loop/prompt.ts` are removed or replaced with English when that prompt line is touched.
- Dynamic subagents use model-chosen `task_name` plus `message`, with optional
  `agent_type` as a configuration layer. Do not hard-code specialist profiles
  or make researcher, coder, and reviewer a required pipeline.

## Phase 1: Prompt de-prescription

Files:

- `src/loop/prompt.ts`
- `test/tui-system-prompt.test.ts`
- Any prompt snapshot test that asserts the current delegation paragraph.

Changes:

- Replace "You are an orchestrator. For non-trivial tasks, delegate..." with guidance that delegation is for isolated context, isolated worktrees, parallel investigation, or a different model.
- Remove "Complete ALL steps in a single response." Keep the real exceptions: `request_permission_mode` and `ask_user` end the turn because the client is waiting.
- Change `TodoWrite` from a required multi-step ritual to an optional list for work the user asked to track.
- Keep "read before answering about file contents." Replace "write the complete updated contents" with "prefer the smallest existing edit tool that can express the change."
- Remove the required Chinese plan-mode sentence. The mode suffix already says plan mode is read-only.

Acceptance:

- System prompt no longer contains "must delegate", "Complete ALL steps", or the Chinese plan-mode sentence.
- Prompt tests still prove that mode-request guidance appears only when the client advertises that tool.
- No permission or tool schema changes in this phase.

## Phase 2: Auto-delegation opt-in

Files:

- `src/subagent/auto.ts`
- `src/loop.ts` call sites that load the policy
- `test/subagent-auto.test.ts`
- `test/auto-subagent.test.ts`

Changes:

- `loadAutoSubagentOptionsFromEnv` returns `undefined` by default, keeping
  delegation model-driven. `MINI_AGENT_AUTO_SUBAGENT=1|true|yes|on` explicitly
  opts into the legacy deterministic preflight; `0|false|off` keeps it disabled.
- Keep `decideAutoSubagent` available for tests and explicit opt-in.
- When enabled, raise the practical trigger by requiring an explicit delegation signal, a complex or parallel signal, or a deep multi-file scope. Do not treat "code + change" alone as enough.
- Do not inject coordinator mode before the parent has tried a bounded direct read unless the user explicitly asked for delegation.
- When opted in, keep automatic preflight generic: use `taskName: "preflight"` and do
  not infer a specialist profile or alter tool access through profile-specific
  environment variables.

Acceptance:

- The unset default and `MINI_AGENT_AUTO_SUBAGENT=0` produce no preflight and
  no coordinator fragment; `MINI_AGENT_AUTO_SUBAGENT=1` keeps the generic
  legacy preflight behavior.
- A one-file edit prompt scores below the new enabled threshold unless it also has an explicit delegate, parallel, or deep-scope signal.
- Existing safety tests for tool allowlists and dynamic task_name/message
  spawning still pass.

## Phase 3: Shorten goal steering

Files:

- `src/goal/steering.ts`
- `src/goal/tools.ts`
- `test/goal.test.ts`

Changes:

- Keep objective, token budget, tokens used, and tokens remaining.
- Reduce the continuation body to the persistent-goal rule, evidence rule, and one line pointing at `update_goal`.
- Leave the three-turn blocked threshold and "do not pause on your own" rule inside `update_goal` enforcement. Do not repeat the full script on every continuation.
- Keep XML escaping of user objective text.

Acceptance:

- Continuation prompt remains under 1,200 characters for a 200-character objective.
- Token remaining is still visible.
- Goal tools still reject premature `blocked` and self-initiated `paused`.

## Phase 4: Show remaining resources

Files:

- `src/loop.ts`
- `src/loop/stall-policy.ts`
- `src/server/run-policy.ts`
- `test/run-policy-stall.test.ts`
- `test/web-run-policy.test.ts`

Changes:

- Before a model call, if an `AgentRunPolicy` or goal budget exists, add a short runtime context with remaining tokens, deadline, tool calls, and write calls.
- Omit fields that are unbounded. Do not invent a budget.
- The context is informational. The existing tracker still stops the loop when a budget is exhausted.
- Do not include secrets, raw environment values, or workspace file contents.

Acceptance:

- A policy with token and deadline limits produces one context message or prompt fragment with both remaining values.
- A loop without a policy adds no budget fragment.
- Budget exhaustion behavior and stop reasons stay unchanged.

## Phase 5: Measure before expanding

Do not add a model capability profile in this change. First compare the current default with Phase 1 plus Phase 2 on the same 12 tasks in the companion dataset.

Record for each task:

- success or failure against the task's expected file change or answer
- model rounds
- tool calls
- subagent launches
- estimated prompt tokens
- wall time

Success rate alone is not the decision metric. A change that preserves success and cuts subagent launches on small edits is a pass. A change that cuts cost but fails an acceptance check is not.

## Verification

Run focused tests after each phase:

```bash
npx tsx --test test/subagent-auto.test.ts test/auto-subagent.test.ts test/goal.test.ts test/tui-system-prompt.test.ts
```

Run the full gates once at the end:

```bash
npm test
npm run typecheck
npm run build
```

## Rollback

Each phase is independently revertible. If the legacy Phase 2 opt-in regresses
multi-file investigation, unset `MINI_AGENT_AUTO_SUBAGENT` (or set it to `0`)
and keep model-driven delegation without reverting Phase 1. Do not reintroduce
the mandatory delegation sentence as the rollback.
