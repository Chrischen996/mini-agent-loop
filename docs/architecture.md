# Architecture

Mini Agent is a single agent runtime with three front ends. The CLI, the
terminal TUI, and the HTTP server all drive the same loop, tool registry,
permission manager, and session store — there is no per-surface fork of the
agent logic.

```text
        CLI (src/cli.ts)      TUI (src/tui/)      HTTP (src/server.ts)
                 \                  |                   /
                  \                 |                  /
                        runAgentTurn / runAgentLoop
                              (src/loop.ts)
                                    |
   +----------------+---------------+---------------+-----------------+
   |                |               |               |                 |
 LLM layer      Tool registry   Permissions     Sessions        Extensions
 src/llm/       src/tools/      src/permissions src/session-*   skills, mcp,
 src/pi-ai/     src/runtime/    .ts             src/orchestration subagent,
                                                                codebase, sandbox
```

## The core loop

`src/loop.ts` owns the execution cycle:

```text
user prompt
  -> LLM (may return tool_calls)
  -> for each tool_call (sequential):
       validate args (src/validate.ts)
       authorize (src/permissions.ts)
       execute through ToolExecutionBroker (src/runtime/)
       append tool result message
  -> LLM again
  -> stop when the assistant returns no tool_calls
```

Around that cycle it also handles system-prompt assembly, permission-mode
changes, thinking-level policy, context compaction, skill activation, auto
validation and checkpointing, Plan-Act phases, and subagent delegation.

Loop invariants:

1. Tool arguments are validated before execution.
2. A tool failure is a *message* (`isError`), not a loop crash.
3. Every tool call receives a tool result before the next LLM call.
4. The loop stops when the assistant emits zero tool calls.
5. Runs finish when the assistant returns no tool calls, the caller cancels, or
   a policy emits a typed `RunStoppedError` carrying partial history, the stop
   reason and usage. There is no default 80-turn stop; `maxTurns` is an optional
   compatibility safety cap.

## Web policy and checkpoints

`src/server/run-policy.ts` resolves defaults, environment variables and
`AgentServerOptions.runPolicy`, and validates Continue budget requests.
`src/server/turn-runner.ts` drives policy execution and serializes checkpoints.
The core checks configured token, time, tool, write and compaction budgets plus
stalled actions. The emergency iteration cap is an optional safety fallback
configured by entrypoints that need one. Explicit `maxTurns` remains a
compatibility safety cap when no policy cap is supplied.
The Ink TUI resolves a policy by default using `MINI_AGENT_TUI_*` limits and
pauses at policy boundaries. `/continue` starts a new allocation from the saved
history without appending a synthetic user message. Setting
`MINI_AGENT_MAX_TURNS` (or passing `maxTurns`) opts callers into a compatibility
safety cap.

Policy pauses checkpoint their actual reason before emitting a single
`run_stopped` event. They bypass the error checkpoint handler, so ordinary
budget exhaustion never produces a transient `failed/model_error` state.
Successful completion is also held until persistence succeeds.

`WebRunState` persists allocation usage, cumulative session usage, selected
policy, checkpoint revision and a digest of the latest action. Continue defaults
to a new allocation; remaining mode restores the saved policy and charged usage,
excluding downtime. Frontend pause rendering uses the same formatter for live
NDJSON events and reloaded sessions. See [Web policy and API events](web-run-policy.md)
for request validation, stop reasons and counter semantics.

## Directory map

| Path | Responsibility |
|---|---|
| `src/loop.ts` | Core agent turn/loop, system prompt, phase and thinking policy |
| `src/cli.ts` | One-shot and resumable CLI entry point |
| `src/server.ts` | `createAgentServer` factory: session state, streaming turn endpoint, wiring |
| `src/server/routes/` | HTTP route modules by domain (see below) |
| `src/tui/` | Sole Ink/React terminal client: UI components, input, autocomplete, overlays |
| `src/llm/` | Chat/stream calls, retries, recovery, timeouts, vision |
| `src/pi-ai/` | Vendored provider layer — see `src/pi-ai/README.md` |
| `src/tools/` | Built-in tools: bash, read/write/edit, grep/find/ls, git, todo, validation |
| `src/runtime/` | Tool execution broker, limits, policy types, id generation |
| `src/permissions.ts` | Permission modes, risk classification, approval requests |
| `src/skills/` | Skill discovery, progressive loading, activation |
| `src/mcp/` | MCP client, config, tool adapter, approval gate |
| `src/subagent/` | Subagent tool, profiles, auto-delegation, cost accounting |
| `src/triggers/` | Trigger subsystem: cron/interval/file-watch/webhook definitions, `TriggerManager`, model-facing `trigger_*` tools (opt-in via `MINI_AGENT_TRIGGERS=1`) |
| `src/communication/` | `ask_user` tool and question channel: result validation, answer prompt, key mapping |
| `src/plan/` | Plan kernel: in-memory plan lifecycle, phase state machine, LLM plan parser, and on-disk document workflow (create/approve/archive/history) |
| `src/requirement/` | Requirement-spec helpers: acceptance-criteria parsing, coder→review round loop, verdict decisions (pure logic; TUI wiring in `src/tui/requirement-commands.ts`) |
| `src/goal/` | Persistent thread goal: state store, manager, model tools, steering, runtime controller |
| `src/orchestration/` | Background jobs, pause gate, session gate, memory store |
| `src/session-*.ts` | Session persistence, history sanitization, workspace scoping |
| `src/sandbox/` | Docker/Podman/Node sandbox runners and detection |
| `src/codebase/` | External repository fetching and DeepWiki semantic search |
| `src/git/` | Checkpoint, undo, diff, isolated-branch workflows |
| `scripts/` | Build-time generators (`generate-models.ts`) |

## HTTP route modules

`createAgentServer` keeps session state and the streaming turn endpoint, and
delegates cohesive route domains to `src/server/routes/*`. Each module takes a
narrow context object rather than closing over the whole factory, so a domain
can be read and changed in isolation.

| Module | Endpoints |
|---|---|
| `workspace.ts` | `/api/health`, `/api/workspace/list` |
| `memory.ts` | `/api/memory` |
| `jobs.ts` | `/api/jobs/*`, `/api/sessions/:id/jobs` |
| `git.ts` | `/api/git/*`, `/api/validation` |
| `models.ts` | `/api/models` |
| `subagent-profiles.ts` | `/api/subagent/profiles` |
| `permissions.ts` | `/api/sessions/:id/permission-mode`, `/permissions/:requestId` |
| `plan-act.ts` | `/api/sessions/:id/phase`, `/api/sessions/:id/plans` |
| `plan-document.ts` | `/api/sessions/:id/plan*` |
| `skills.ts` | `/api/sessions/:id/skills` |
| `files.ts` | `/api/sessions/:id/files/:fileId` |
| `background-tasks.ts` | `/api/background-tasks*` (list, get, create, logs, input, kill, wait) |
| `model-providers.ts` | `/api/model-providers*` (CRUD, discover) |
| `sessions.ts` | `/api/sessions*` (list, create, get, delete, fork, rewind, tree, import), `/api/foreign-sessions`, `/api/sessions/:id/goal` |
| `triggers.ts` | `/api/triggers*` (list, create, pause, delete, fire) |

Still owned by `src/server.ts`: `/api/config`, the plan run endpoints
(`POST /api/sessions/:id/plan/{generate,execute,retry}`), and the streaming
`POST /api/sessions/:id/messages` and `/api/sessions/:id/continue` endpoints,
which are tightly coupled to session mutation and abort handling.

## Generated artifacts

`src/pi-ai/providers/*.models.ts` and `src/pi-ai/models.generated.ts` are
generated from `src/pi-ai/providers/data/*.models.json` by
`scripts/generate-models.ts`. Edit the JSON, then run:

```bash
npm run generate-models
```

CI runs `npm run generate-models:check` and fails on drift.

## Related documents

- [`docs/security-model.md`](./security-model.md) — permission matrix, sandbox
  defaults, network egress.
- [`src/pi-ai/README.md`](../src/pi-ai/README.md) — vendored provider layer and
  its dependency boundary.
- [`docs/project-analysis.md`](./project-analysis.md) — codebase review and
  outstanding technical debt.
