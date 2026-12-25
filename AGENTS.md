# Agent Instructions

## Project

`mini-agent-loop` is a production-oriented TypeScript coding-agent runtime. The main flow is user prompt → LLM → validated tool calls → tool results → next LLM turn. Major areas:

- `src/loop.ts`, `src/types.ts`, `src/context.ts`: agent loop, messages, context management.
- `src/llm/`, `src/pi-ai/`: provider/model configuration and streaming adapters.
- `src/tools/`: local tools, workspace sandboxing, Git, validation, and TodoWrite.
- `src/cli.ts`, `src/server.ts`, `src/tui/`: one-shot CLI, Express/NDJSON server, and the Ink terminal client. Keep shared loop/tool/session contracts in the core; client-specific rendering/input belongs in its client layer.
- `src/plan/`, `src/plan-act/`, `src/requirement/`: saved plan workflow, execution state machine, and the pure requirement-spec helpers (acceptance-criteria parsing, coder→review round loop). The TUI wiring lives in `src/tui/requirement-commands.ts` (`/specdev [<requirement>]`; bare `/specdev` runs or resumes from saved state; `/specdev-model` configures its dedicated coder).
- `src/subagent/`, `src/orchestration/`: nested agents and background coordination.
- `src/mcp/`, `src/codebase/`, `src/web-access/`: explicitly configured external integrations.
- `test/`: Node built-in test-runner tests using scripted faux models; `dist/` is generated and ignored.

Read `README.md` before changing CLI/TUI behavior, permissions, plans, MCP, providers, or environment configuration. Read `docs/build-agent-guide.md` before changing the public agent-building/SDK patterns.

## Commands

Requirements: Node.js `>=22.19.0`. Use the repository scripts from this directory:

```bash
npm install
npm test                                      # offline full suite
npx tsx --test test/loop.test.ts              # focused test example
npm run typecheck                             # strict TypeScript check
npm run build                                 # Vite/Node22 bundle to dist/
npm run tui                                   # the sole Ink/React terminal UI
npm run dev                                   # watch Express server
```

There is no configured lint script. Tests do not require an API key; live CLI/TUI/server runs need a supported provider key in the environment or ignored `.env` file.

## Editing rules and invariants

- TypeScript is strict and uses NodeNext resolution. Preserve explicit local `.ts` import extensions and `async`/streaming behavior.
- Validate tool arguments before execution. Tool failures must become `isError` tool-result messages, not crash the loop; every tool call gets a result before the next LLM call. There is no `maxTurns` hard stop: runs finish on a final answer, no pending tool work/input, a hook stop, cancellation/interruption, error, or budget exhaustion. Subagents are spawned dynamically with model-chosen `task_name` and `message` rather than fixed specialist profiles.
- Treat workspace boundaries and symlink protection as security constraints. Do not weaken permission checks, sandboxing, MCP opt-in, or path validation to make a test pass.
- Permission modes are `plan` (default, analysis/read-only) and `bypass`; keep behavior consistent across CLI, server, and TUI.
- The sole terminal UI is the Claude Code-style Ink/React client (`npm run tui`, `src/tui/ink-main.tsx`, `dist/tui.js`). Do not reintroduce a pi-tui, raw-ANSI, or legacy TUI entrypoint. The incremental stdout adapter must not emit full-screen `ESC[2J` clears while streaming.
- Keep the Ink UI's reducer, permissions, commands, session persistence, and core agent loop in sync. Reuse `status-line.ts`, `slash-commands.ts`, `picker-window.ts`, `markdown-lines.ts`, `loading.ts`, `claude-style.ts`, and `welcome-panel.ts` for its presentation chrome.
- Empty-prompt hints resolve once in `promptPlaceholder` (input-utils.ts) and are rendered by `PromptInput.placeholder`. The prompt pointer remains bold; the live activity marker uses the running color.
- The model picker owns its query: `openModelPicker` sets the input to the bare search text so the empty prompt can show `Search models`, and Enter routes it through `modelCommandFromPickerInput` (model-command.ts) so a typed reference switches the model instead of being submitted as a prompt.
- TUI notices and status strings are English at the source. `noticeTitle`/`noticeText`/`statusLabel` only translate legacy Chinese strings recovered from persisted sessions; never add new user-facing Chinese text, and never let a translation fallback blank a message body.
- Tool calls render as compact Claude-style rows (`✓ Name(args)` plus a nested `⎿` result gutter) in the Ink client — no full-width boxes. Live work shows exactly one spinner row; fold transient tips into it rather than stacking another.
- Run focused tests for touched modules, then `npm test`, `npm run typecheck`, and `npm run build` when changes affect runtime or packaging.

## Background task strategy

When you encounter long-running commands (builds, tests, package installs, watch processes, servers), **automatically use `bg_start`** to run them in the background instead of blocking the main flow. Continue with other independent work immediately after starting the background task.

**Automatically background these categories:**
- **Builds & compilation**: `npm run build`, `tsc`, `vite build`, `webpack`, bundlers (≥15s expected)
- **Test suites**: `npm test`, `npm run test:integration`, full test runs (≥10s expected)  
- **Package operations**: `npm install`, `pnpm install`, dependency updates (≥20s expected)
- **Watch modes**: `tsc --watch`, `npm run dev`, `vite dev`, file watchers (indefinite)
- **Servers**: `npm run server`, Express/HTTP servers, dev servers (indefinite)
- **Linting full codebases**: `eslint .`, `tsc --noEmit` on large projects (≥10s expected)

**Workflow:**
1. Start the long task with `bg_start` and note its `taskId`
2. Immediately continue with other work (reading files, smaller edits, planning next steps)
3. Periodically check status with `bg_status` (don't poll continuously — check once after finishing a few other operations)
4. Use `bg_wait` only when you genuinely need the result before proceeding (e.g., must verify build succeeded before deployment)
5. Use `bg_logs` to inspect output if the task fails or when the user asks

**Don't background:**
- Quick checks: single file `tsc src/foo.ts`, focused `npx tsx test/one.test.ts` (≤5s)
- Read operations: `cat`, `grep`, `git status`, file system queries
- Small edits that need immediate verification in the same turn

**Example flow:**
```
User: "Run the full test suite and fix any TypeScript errors"

✓ bg_start("npm test") → task-abc123
✓ bash("npx tsc --noEmit --listFiles") → sees 3 errors in src/foo.ts
✓ read(src/foo.ts)
✓ edit(src/foo.ts) → fixes types
✓ bg_status(["task-abc123"]) → still running
✓ bash("npx tsc src/foo.ts") → confirms fix compiles
✓ bg_wait(["task-abc123"], timeout: 120) → test suite passed

Reply: "Fixed 3 type errors in src/foo.ts. Full test suite passed (47 tests)."
```

Never wait for background tasks to complete if you can make progress on independent work. The goal is **maximum parallelism** — let builds/tests run while you continue editing, planning, or investigating other parts of the codebase.
