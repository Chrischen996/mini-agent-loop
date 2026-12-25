# Mini Agent Loop

[![npm version](https://img.shields.io/npm/v/%40krischen99999%2Fmini-agent-loop)](https://www.npmjs.com/package/@krischen99999/mini-agent-loop)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19-43853d)](https://nodejs.org/)

[English](README.md) · [简体中文](README.zh-CN.md)

An extensible TypeScript runtime for building and running coding agents. Use
the same agent core from an interactive terminal, a one-shot CLI, or a local
HTTP server, then extend it with your own models, tools, skills, and workflows.

## Recent Updates

The latest releases focus on long-running focus, terminal polish, and per-role
model control:

- **Persistent thread goals** — one bounded goal per session that survives
  compaction and resume, with automatic continuation steering and CLI/TUI/server
  controls. Now enabled by default (`MINI_AGENT_GOALS=0` to opt out).
- **Gemini-style themes & highlighting** — a first-run theme dialog, 19 ported
  palettes, a `/theme` command, startup-dialog policy, and theme-driven syntax
  highlighting for fenced code with zero dependencies.
- **Richer terminal controls** — an Effort slider, document/inline/alternate layout modes,
  a performance monitor, resize refresh, and `Ctrl+L` clear in the Ink TUI.
- **Per-role subagent models** — pin a different model for each subagent role in
  a single conversation with `/model-role`, with full connections persisted in
  session snapshots and restored on resume.
- **Requirement spec loop** — `/specdev <requirement>` clarifies a requirement
  into saved acceptance criteria. A bare `/specdev` asks whether to use coder and
  reviewer subagents or the current session model, then asks for the coder model
  when delegation is selected. Every criterion is reviewed before the verdict is
  reported back into the session. `/specdev-model` configures a dedicated coder
  with its Base URL, API key, and thinking level.

See [Persistent thread goals](#persistent-thread-goals),
[Terminal TUI](#terminal-tui), and [Configuration](#configuration) for details.

## What You Get

| Capability | What it does |
|---|---|
| Multiple ways to run | Ink terminal UI, a resumable one-shot CLI, and a local HTTP/NDJSON server API. |
| Ready-to-select models | Browse the built-in multi-provider catalog from `/model`; configure a provider credential, then select an adapted model without defining its endpoint yourself. |
| Coding tools | Read, edit, write, search, and run commands in a workspace, with argument validation and workspace boundary checks. |
| Extensible workflows | Skills, explicitly configured MCP servers, Git operations, plans, and Plan-Act execution. |
| Long-running work | Persistent sessions, background tasks, subagents, checkpoints, and resumable runs. |
| Controlled execution | Plan mode for read-only analysis, explicit execution mode for writes, and configurable sandbox adapters. |

## Quick Start

Requires Node.js 22.19 or newer and an API key for a supported model provider.
For example, configure an OpenAI-compatible provider and install the CLI:

```bash
npm install --global @krischen99999/mini-agent-loop
export OPENAI_API_KEY=your-api-key
mini-agent-loop
```

To run one task directly instead of opening the interactive terminal:

```bash
mini-agent-loop-run "Summarize the project structure"
```

The interactive terminal starts in `plan` mode. `Shift+Tab` cycles through
`plan` → `ask` → `bypass`; press it twice to reach `bypass` when you want to
allow writes and other permitted actions. Provider credentials are still
required for live model calls.

For local development:

```bash
npm install
npm run tui
```

## How It Works

All front ends use the same agent loop, tool registry, permission manager, and
session store:

```mermaid
flowchart TB
  subgraph Entry["One runtime, three entry points"]
    direction LR
    CLI["CLI<br/>One-shot runs and session resume"]
    TUI["Terminal UI<br/>Interactive coding and task control"]
    WEB["HTTP Server<br/>REST and NDJSON API for integrations"]
  end

  CORE["Shared Agent Core<br/>Model turn | tool validation | permissions | context | events"]

  subgraph Capabilities["Runtime capabilities"]
    direction LR
    MODELS["Model providers<br/>Catalog and adapters"]
    TOOLS["Tools and sandbox<br/>Validate, execute, isolate"]
    PERMISSIONS["Permissions<br/>Plan and bypass modes"]
    SESSIONS["Sessions and runs<br/>Resume and checkpoints"]
    EXTENSIONS["Extensions<br/>Skills, MCP, subagents"]
  end

  CLI --> CORE
  TUI --> CORE
  WEB --> CORE
  CORE --> MODELS
  CORE --> TOOLS
  CORE --> PERMISSIONS
  CORE --> SESSIONS
  CORE --> EXTENSIONS

  classDef cli fill:#e4f1ee,stroke:#9fc9bf,color:#165d59
  classDef tui fill:#e9eff8,stroke:#b0c5e4,color:#315f91
  classDef web fill:#fff0df,stroke:#e7c29a,color:#a8542d
  classDef core fill:#17333b,stroke:#17333b,color:#ffffff
  classDef models fill:#ffffff,stroke:#a9c9c3,color:#165d59
  classDef tools fill:#ffffff,stroke:#b3c7e1,color:#315f91
  classDef permissions fill:#ffffff,stroke:#dfc17e,color:#8d6a14
  classDef sessions fill:#ffffff,stroke:#d9aa92,color:#a8542d
  classDef extensions fill:#ffffff,stroke:#abc18d,color:#52793d

  class CLI cli
  class TUI tui
  class WEB web
  class CORE core
  class MODELS models
  class TOOLS tools
  class PERMISSIONS permissions
  class SESSIONS sessions
  class EXTENSIONS extensions
```

Tool arguments are validated before execution. Tool failures are returned to
the model as tool results, and each call receives a result before the next
model turn.

## Choose an Interface

| Interface | Start it | Best for |
|---|---|---|
| Terminal UI | `mini-agent-loop` or `npm run tui` | Interactive coding, model selection, sessions, and task control. |
| CLI | `mini-agent-loop-run "..."` or `npm start -- "..."` | One-shot jobs, scripting, and resuming sessions. |
| HTTP server | `npm run serve` or `createAgentServer(...)` | Scripting, embedding, and external integrations over REST/NDJSON. |

The Terminal TUI is the primary interactive client. The HTTP server exposes the
same agent loop for programmatic use; see [HTTP Server](#http-server).

### File and folder references

Every interface accepts mainstream `@path` references in user-typed prompt
text, following the Claude Code `@file`/`@folder` and Gemini CLI at-mention
conventions: before the model sees the prompt, the client expands each
`@path` — file contents are inlined in a `[File: …]` block, directories
are listed as `[Directory: …]` entries. References that cannot be read or
escape the workspace stay literal in the text so the agent's `read` tool
remains the fallback. Expansion is idempotent and applies at every
user-typed boundary: the TUI prompt, mid-turn steering (`/now`,
Ctrl+Enter), `/bg <task>`, goal objectives (`/goal`, `--goal`), the
one-shot CLI prompt, and the server message API.

## Models and Extensions

The built-in catalog includes adapted models from multiple providers. In the
TUI, use `/model` to search and select one. You only need to provide that
provider's API key; private gateways can be added through the model-provider
API or
`MINI_AGENT_MODELS`. Model selection and custom gateway setup are described in
[Providers and models](#providers-and-models).

The runtime also supports Skills, explicitly configured MCP servers, local
tools, Git workflows, external repository analysis, vision preprocessing, and
document handling. See the [SDK guide](docs/build-agent-guide.md) to build a
specialized agent on top of the runtime.

Skills are discovered from `skills/`, `.grok/skills/`, and `.claude/skills/`
inside the workspace, plus `~/.grok/skills/` and `~/.claude/skills/` for the
current user. Each workspace keeps its own registry. A skill's `SKILL.md` may
use `name` and `description` frontmatter as plain, single-quoted, or
double-quoted scalar values. Activate instructions with `MINI_AGENT_SKILLS`,
`/skill`, or the session skills API; inactive skills contribute only their
short catalog description.

## Documentation

- [Architecture](docs/architecture.md) — runtime flow, module map, and HTTP routes.
- [Security model](docs/security-model.md) — permission modes, sandboxing, and network access.
- [Web run policy](docs/web-run-policy.md) — budgets, checkpoints, and continue behavior.
- [Build an agent](docs/build-agent-guide.md) — customize tools, dynamic subagents, and delegation.
- [Project analysis](docs/project-analysis.md) — codebase structure and engineering notes.

**In this README:** [Recent Updates](#recent-updates) · [Quick Start](#quick-start) ·
[Interfaces](#choose-an-interface) ·
[Models](#models-and-extensions) · [Configuration](#configuration) · [CLI](#cli) ·
[HTTP Server](#http-server) · [Integrations](#integrations) · [Terminal TUI](#terminal-tui) ·
[Development](#development)

## Configuration

The environment variable reference and provider-specific setup follow. Most
settings are optional; a live run needs a credential for the selected provider.

### Environment

| Variable | Required | Default |
|---|---|---|
| `OPENAI_API_KEY` | yes\* | — |
| `DEEPSEEK_API_KEY` | yes\* (DeepSeek alt) | — |
| `AGNES_API_KEY` | no | — |
| `GEMINI_API_KEY` | no | — |
| `DASHSCOPE_API_KEY` | no | — |
| `ZHIPU_API_KEY` | no | — |
| `MOONSHOT_API_KEY` | no | — |
| `XAI_API_KEY` | no | — |
| `MISTRAL_API_KEY` | no | — |
| `GROQ_API_KEY` | no | — |
| `OPENROUTER_API_KEY` | no | — |
| `TOKENROUTER_API_KEY` | no | — |
| `ORCAROUTER_API_KEY` | no | — |
| `SILICONFLOW_API_KEY` | no | — |
| `COHERE_API_KEY` | no | — |
| `PERPLEXITY_API_KEY` | no | — |
| `STEPFUN_API_KEY` | no | — |
| `OPENAI_BASE_URL` | no | OpenAI or DeepSeek auto |
| `OPENAI_MODEL` | no | `gpt-4o-mini` / `deepseek-chat` |
| `MINI_AGENT_REQUEST_TIMEOUT_MS` | no | `120000` (total request; `0` disables) |
| `MINI_AGENT_FIRST_RESPONSE_TIMEOUT_MS` | no | same as request timeout |
| `MINI_AGENT_STREAM_IDLE_TIMEOUT_MS` | no | `60000` after stream starts |
| `MINI_AGENT_MODELS` | no | — |

| `VISION_API_KEY` | no\* | — |
| `VISION_BASE_URL` | no\* | — |
| `VISION_MODEL` | no\* | — |
| `VISION_PROVIDER` | no | `openai-compatible` / `zhipu` |
| `ZHIPU_API_KEY` | no\* | — |
| `VISION_RETRIES` | no | `1` |
| `VISION_RETRY_DELAY_MS` | no | `1000` |
| `VISION_FALLBACK_MODEL` | no | — |
| `EXTERNAL_CODEBASE_ENABLED` | no | `1` |
| `EXTERNAL_CODEBASE_FETCH_TIMEOUT_MS` | no | `60000` |
| `EXTERNAL_CODEBASE_MAX_FILE_BYTES` | no | `262144` |
| `EXTERNAL_CODEBASE_MAX_RESULT_BYTES` | no | `102400` |
| `EXTERNAL_CODEBASE_MAX_CACHE_BYTES` | no | `1073741824` |
| `EXTERNAL_CODEBASE_CACHE_TTL_HOURS` | no | `24` |
| `DEEPWIKI_ENABLED` | no | `0` |
| `DEEPWIKI_TIMEOUT_MS` | no | `30000` |
| `DEEPWIKI_MAX_RESULT_BYTES` | no | `102400` |
| `MINI_AGENT_MCP_CONFIG` | no | — |
| `MINI_AGENT_PERMISSION_MODE` | no | `plan` (or `bypass`) |
| `MINI_AGENT_SUBAGENT` | no | `1` in CLI/server, TUI always on |
| `MINI_AGENT_SEARCH_ORCHESTRATION` | no | `0`; set `1` to expose the `search_orchestrate` tool |
| `MINI_AGENT_BG_TASKS` | no | `1`; set `0`/`false` to disable `bg_*` tools |
| `MINI_AGENT_BG_BACKEND` | no | `auto`; choose `auto`, `tmux`, or `process` |
| `MINI_AGENT_WEB_TOKEN_BUDGET` | no | unlimited per allocation |
| `MINI_AGENT_WEB_TOOL_CALL_BUDGET` | no | unlimited per allocation |
| `MINI_AGENT_WEB_WRITE_CALL_BUDGET` | no | unlimited per allocation |
| `MINI_AGENT_WEB_DEADLINE_MS` | no | unlimited execution time per allocation |
| `MINI_AGENT_WEB_MAX_COMPACTIONS` | no | `8` |
| `MINI_AGENT_WEB_SAME_ACTION_LIMIT` | no | `3` repetitions |
| `MINI_AGENT_WEB_NO_PROGRESS_LIMIT` | no | `6` turns |
| `MINI_AGENT_TUI_TOKEN_BUDGET` | no | unlimited per TUI run |
| `MINI_AGENT_TUI_TOOL_CALL_BUDGET` | no | unlimited per TUI run |
| `MINI_AGENT_TUI_WRITE_CALL_BUDGET` | no | unlimited per TUI run |
| `MINI_AGENT_TUI_DEADLINE_MS` | no | unlimited execution time per TUI run |
| `MINI_AGENT_TUI_MAX_COMPACTIONS` | no | `8` |
| `MINI_AGENT_TUI_SAME_ACTION_LIMIT` | no | `3` repetitions |
| `MINI_AGENT_TUI_NO_PROGRESS_LIMIT` | no | `6` turns |
| `MINI_AGENT_TUI_LAYOUT` | no | `document`; also `inline` or `alternate` |
| `MINI_AGENT_EXIT_CLEANUP_TIMEOUT_MS` | no | `3000`; force-exit cap for TUI teardown (`0` disables) |
| `MINI_AGENT_TUI_LOG_CAPTURE` | no | enabled; set `0` to let `console.error`/`console.warn` reach the real stderr instead of in-app notices |
| `MINI_AGENT_TUI_TRANSCRIPT_OFFLOAD` | no | `0` for `document`/`inline`; `2000` for `alternate` |
| `MINI_AGENT_SLOW_FRAME_MS` | no | `200`; a paint slower than this counts as a slow frame |
| `MINI_AGENT_EVENT_LOOP_LAG_MS` | no | `100`; a timer delay above this counts as an event-loop stall |
| `MINI_AGENT_RENDER_STATS` | no | unset; set `1` to print frame, flicker, and event-loop lag stats on exit |
| `MINI_AGENT_TUI_LOOP_WORKER` | no | unset/`0`; set `1` to run eligible TUI agent turns in a worker thread (tools still execute through the main-thread permission turn) |
| `MINI_AGENT_GLOBAL_TOKEN_BUDGET` | no | unlimited; shared by parent and nested subagents |
| `MINI_AGENT_GLOBAL_CONCURRENCY_LIMIT` | no | unlimited; applies across overlapping batches |
| `MINI_AGENT_GOAL_WORKER_LIMIT` | no | unlimited; maximum detached persistent-goal workers (`0` disables the cap) |
| `MINI_AGENT_GLOBAL_SUBAGENT_CALL_BUDGET` | no | unlimited; shared by parent and nested subagents |
| `MINI_AGENT_AUTO_SUBAGENT` | no | disabled (model-driven); set `1`/`true`/`yes`/`on` to opt into the legacy deterministic preflight |
| `MINI_AGENT_AUTO_SUBAGENT_MIN_SCORE` | no | `2` when the legacy preflight is opted in |
| `MINI_AGENT_AUTO_SUBAGENT_MODEL` | no | parent model when the legacy preflight is opted in |
| `MINI_AGENT_COORDINATOR_MODE` | no | enabled when the legacy, opted-in preflight delegates; set `0`/`false`/`off` to disable coordinator guidance |
| `MINI_AGENT_MAX_DIRECT_EXPLORATION` | no | `3` direct exploration calls when legacy coord mode is active (`0` forces delegation) |
| `MINI_AGENT_SUBAGENT_AWAIT_BUDGET_MS` | no | `600000`; foreground sub-agents continue in background after this wait budget (`0` disables auto-backgrounding) |
| `MINI_AGENT_GOALS` | no | enabled; set `0`/`false`/`no`/`off` to disable the persistent thread goal (`get_goal` / `create_goal` / `update_goal` tools) |
| `MINI_AGENT_GOAL_MAX_TOKEN_BUDGET` | no | unlimited ceiling for goal token budgets |
| `MINI_AGENT_GOAL_MAX_CONTINUATIONS` | no | `50` automatic goal continuations per user submission |
| `MINI_AGENT_GOAL_LOG` | no | `0`; set `1` to append a JSONL goal diagnostic log (steering injection, continuation decisions, budget-limit steering) |
| `MINI_AGENT_GOAL_LOG_PATH` | no | default `<data-dir>/goal-logs/<session-id>.jsonl`; overrides the goal diagnostic log file |

\* Configure a key for the provider selected for a live model call. The model
picker can show catalog entries before their provider key is set. Vision
variables are optional unless a separate vision model is being configured.

Timeouts can also be configured **per model** via the model catalog
(`MINI_AGENT_MODELS` entries or built-in catalog entries), persisted profiles,
or `switchLlmModel`. Resolution order: explicit config override → model
catalog value → env var → default. See [Per-model timeouts](#per-model-timeouts).

### Request timeout recovery

LLM requests use three deadlines. The first-response deadline covers waiting for
the provider to start responding. The stream-idle deadline resets whenever a
stream chunk arrives, including reasoning output. The total request deadline
limits the entire request regardless of stream activity.

If a request times out before producing answer text, the main agent retries it
once. A timeout after partial answer text is preserved in conversation history
and is not replayed automatically. Nested sub-agent timeouts return any
recovered partial text to the parent as an error result, allowing the parent to
choose whether to retry or simplify the task.

### Persistent thread goals

The goal feature is enabled by default across the CLI, TUI, and Web server.
Set `MINI_AGENT_GOALS=0` to disable it. Each session carries at most one goal: a concrete
objective, a status (`active`, `paused`, `blocked`, `usage_limited`,
`budget_limited`, `complete`), an optional token budget, and accumulated
token/time usage. Goals persist in the shared `AGENT_DATA_DIR` under
`goals/<session-id>.json` and are restored when the session resumes.

![Persistent thread goal lifecycle](docs/images/persistent-goals.svg)

- **Model tools**: `get_goal` reads status and remaining budget;
  `create_goal` starts a goal (failing while an unfinished goal exists) and
  accepts optional `completion_criteria`; `verify_goal` records evidence for
  every criterion; `update_goal` rejects model completion until that audit
  passes. Goals created without explicit criteria use the objective as one
  criterion. `/goal <objective> --criteria "check 1 || check 2"` sets explicit
  criteria in the TUI. CLI users can pair `--goal "<objective>"` with
  `--goal-criteria "check 1 || check 2"`.
- **Automatic continuation**: while the goal stays active and the loop would
  otherwise stop, the runtime re-enters the agent loop with a bounded number
  of goal-continuation turns. Each continuation injects a continuation
  steering message (objective, budget, completion and blocked audits) into
  the model context.
- **Token budget**: when a budgeted goal's accumulated usage reaches the
  budget it is marked `budget_limited` and a wrap-up steering message is
  injected instead of starting new substantive work.
- **Background workers**: `/goal <objective> --bg` runs the objective in a
  detached CLI process inside a clean git worktree and reports completion as a
  background sub-agent task. `MINI_AGENT_GOAL_WORKER_LIMIT` bounds detached
  goal workers across sessions; when the limit is full, new launches queue.
- **TUI**: `/goal` inspects the goal; `/goal <objective> [--token-budget N]`
  creates or edits it; `clear`, `pause`, `resume`, `complete` control its
  status. Add `--bg` to run the goal in a detached bypass-permission worker on
  an isolated git worktree; the foreground session stays free and is woken
  when the worker finishes. The worktree prevents accidental writes to the
  live checkout, but it is directory isolation, not a process sandbox; the
  worker inherits normal shell/network reach. The status bar shows a compact
  goal segment, and goal state changes stream as `goal_updated` loop events.
- **HTTP**: `GET/PUT/DELETE /api/sessions/:id/goal` mirror the TUI actions;
  `/api/config` reports `goals.enabled`.

Goal objectives are always treated as untrusted user data, never as
instructions to the model.

### Web task policy and recovery

Web tasks use `AgentRunPolicy` by default. Token and time budgets, tool and write
call budgets, context compactions, and stalled-action detection determine when
execution pauses; there is no turn-count fallback. Token, time, tool and write
budgets are unlimited until configured; compactions default to 8, repeated
actions to 3 repetitions, and turns without progress to 6.

Set `AgentServerOptions.runPolicy` or `MINI_AGENT_WEB_*` environment variables
to configure limits. Programmatic fields override environment values, which
override defaults. Values must be positive safe integers; invalid settings fail
initialization. Budgets are checked at safe turn boundaries, so an in-flight
request or tool batch can exceed a limit before pausing.

A pause from a policy limit or an `afterTurn` hook saves complete partial
history and usage, then emits one `run_stopped` event with
`budget_exhausted`, `context_exhausted`, `stalled`, or `hook_stopped`. API
clients receive the pause details and budget consumption. Refreshing or
restarting preserves `runState`, including allocation usage and cumulative
session usage.

The Continue request allocates a new default budget from the saved checkpoint.
`POST /api/sessions/:id/continue` also accepts new limits such as
`{ "tokenBudget": 50000, "deadlineMs": 300000 }`, or
`{ "budgetMode": "remaining" }` to reuse the saved allocation. Downtime is
excluded from execution time. Exhausted remaining budgets pause immediately.

The core loop runs until the assistant completes, the caller cancels, or a run
policy emits a stop event. There is no fixed turn-count stop. CLI runs detect
repeated actions and sustained no-progress from tool events; the TUI and server
also apply their configured token, tool, write, deadline, compaction, and stall
policies. Runs exit on a final answer, no pending tools/input, a stop hook,
cancellation/interruption, an error, or budget exhaustion.
See [Web policy and API events](docs/web-run-policy.md) for Web configuration,
checkpoint fields and request examples.

### Legacy automatic subagent preflight (opt-in)

Subagent delegation is model-driven by default: the parent calls `spawn_agent`
or `subagent_batch` itself with a model-chosen `task_name` and `message`. The
legacy `subagent` name remains accepted as an alias. No host-side preflight runs
when `MINI_AGENT_AUTO_SUBAGENT` is unset.

Set `MINI_AGENT_AUTO_SUBAGENT=1` (`true`, `yes`, or `on`) to opt into the legacy
deterministic code-level preflight. In that mode, the loop scores the first
user request with explainable signals (multi-step language, code/workspace
context, write/review intent, deep scope, web research, and explicit
“delegate/subagent” wording). When the score reaches
`MINI_AGENT_AUTO_SUBAGENT_MIN_SCORE` (default `2`), it runs **one** subagent
before the parent model call and injects the result into parent context. The
legacy preflight uses a generic `preflight` child identity rather than choosing
a pre-defined specialist role.

Simple single-step prompts (for example “读一下 package.json”) are intentionally
not delegated. When a request is delegated, the parent also enters **coordinator
mode**: it gets a stronger orchestrator prompt and may only make a small number
of direct exploration tool calls (`read`/`grep`/`find`/`ls`/`codebase_*`) before
further deep work must go through `spawn_agent` / `subagent_batch`. The preflight
uses a focused child task (not the raw user prompt blob) and returns recoverable
partial progress when a budget/policy stop is hit or no clean final summary is produced,
instead of hard-failing the whole delegation. The preflight option is not
propagated into nested subagents, so it does not recurse.

For explicitly complex work, `subagent_batch` accepts a `growth` request that
compiles a bounded parent-planned DAG (`1 → N → N² …`) before any child starts.
Each child receives its parent's result, waves run sequentially, and the DAG
is truncated by `maxTotalChildren`. `growthFactor` is limited to 2–10,
`maxWaves` to 1–5, and `maxTotalChildren` to 1–10; invalid requests are
rejected without launching a subagent. This is opt-in and separate from the
legacy opt-in preflight. Use token/call/concurrency budgets and
`isolation: "worktree"` for write-capable growth work.

Child agents are spawned dynamically by the parent model with `task_name` and
`message`, following Codex CLI semantics: children inherit the parent's tools
and configuration by default, with no fixed specialist profiles. Host-side
orchestrations such as search and SpecDev apply their own explicit tool and
permission boundaries when launching children.

Set `MINI_AGENT_SEARCH_ORCHESTRATION=1` to add the `search_orchestrate` tool.
It searches the web, asks a read-only child agent to split the question into
a dependency-ordered task list, runs those tasks as subagents, then synthesizes
one answer. Each task may pin its own model — any catalog id or a model from a
provider saved through the model-provider API — so different subagents can run on
different third-party gateways. The workflow routes every subagent call through
the host's own subagent tool, so permissions, token budgets, preprocessors and
`/multi-agent` role bindings apply unchanged. The
parent and nested subagents can share a total token budget through
`MINI_AGENT_GLOBAL_TOKEN_BUDGET`; `MINI_AGENT_GLOBAL_CONCURRENCY_LIMIT` bounds
overlapping `subagent_batch` work. A value of `0` for the concurrency limit
means unlimited.

Subagent budgets are two-dimensional and can be combined: besides the token
budget above, the shared budget state (`GlobalBudgetState` on
`AgentRuntimeRef`, or the `agentBudgetCalls` option of the subagent tools and
`PipelineOrchestratorOptions`) carries a **call budget** — a hard cap on total
subagent launches across all depths, batches, and worker/reviewer dispatches.
Panels are validated **before launch**: a sync batch, an async batch
submission, or a pipeline wave that needs more calls than the remaining budget
is rejected whole, so no child starts at a loss (Grok Build `agent_budget`
semantics). The `dynamic` batch allocation strategy additionally re-splits the
remaining global token budget at the start of each dependency wave, so later
waves inherit savings from earlier ones. Provider rate-limit failures (429 /
"rate limit") surface as `rate_limit` subagent errors instead of generic
`api` errors.

When the inner loop stops through a hook, cancellation, error, or run budget, the
subagent recovers its partial tool progress and returns it to the parent with a
`[Partial]` marker instead of discarding the work.

#### Per-role model bindings

![Dynamic subagents and optional model bindings](docs/images/subagent-model-isolation.svg)

A conversation can pin a different model for each optional `agent_type`
configuration layer. In the TUI, `/model-role <agent_type> <profile>` binds a
saved model profile to a layer such as `explorer` or `worker` for this session
only; `/model-role <agent_type> clear` removes the binding. `agent_type` selects
host configuration and does not define a fixed subagent role. The effective
model is resolved in this order: explicit `model` argument → conversation
`agent_type` binding → global `agent_type` config → parent model. Bindings and
full model connections are saved in session
snapshots, so they survive resume; an unavailable model falls back to the
current one with a notice instead of breaking the session.

Leave `MINI_AGENT_AUTO_SUBAGENT` unset (or set it to `0`) to keep delegation
model-driven. To opt into the legacy preflight:

```bash
export MINI_AGENT_AUTO_SUBAGENT=1
```

### Providers and models

#### OpenAI

```bash
export OPENAI_API_KEY=sk-...
# optional:
# export OPENAI_BASE_URL=https://api.openai.com/v1
# export OPENAI_MODEL=gpt-4o-mini
# export OPENAI_MODEL=openai/gpt-6.2-astra
# export OPENAI_MODEL=openai/gpt-6.2-sol
# export OPENAI_MODEL=openai/gpt-6-astra
# Codex ChatGPT backend (same model id, qualified reference required):
# export OPENAI_MODEL=openai-codex/gpt-6.2-astra
# export OPENAI_MODEL=openai-codex/gpt-6-astra
```

#### DeepSeek (recommended for local development in CN)

DeepSeek’s chat API is OpenAI-compatible and supports tool calling via `deepseek-chat`.

```bash
# simplest: only DeepSeek key (base URL + model auto-fill)
export DEEPSEEK_API_KEY=sk-...

# or explicit OpenAI-compatible vars:
export OPENAI_API_KEY=sk-...          # your DeepSeek key
export OPENAI_BASE_URL=https://api.deepseek.com/v1
export OPENAI_MODEL=deepseek-chat
```

**Recommended for agent shells:** put the key in `mini-agent/.env` (gitignored). CLI loads it automatically:

```bash
# mini-agent/.env
DEEPSEEK_API_KEY=sk-...
```

`.env` is loaded before the TUI resolves its layout, so startup settings such
as `MINI_AGENT_TUI_LAYOUT=alternate` can live there too. An exported variable
or an inline `VAR=value npm run tui` always takes precedence over the file.

Get a key at [https://platform.deepseek.com](https://platform.deepseek.com). The current default is `deepseek-v4-flash`.

#### Agnes AI

Agnes AI uses the OpenAI-compatible Chat Completions API. Its stable model is
`agnes-2.0-flash`; `agnes-2.5-flash` is a preview model and requires access on
the Agnes account.

```bash
export AGNES_API_KEY=your-agnes-api-key
export OPENAI_MODEL=agnes-ai/agnes-2.0-flash

# To use the preview model when your key has been enabled:
# export OPENAI_MODEL=agnes-ai/agnes-2.5-flash
```

Both models support streaming, tool calls, and image URLs. Their endpoint is
`https://apihub.agnes-ai.com/v1/chat/completions`; no base URL override is
needed. When `AGNES_API_KEY` is the only configured provider key, the default
selection is `agnes-2.0-flash`.

#### Moonshot AI (Kimi K3)

Kimi K3 is available through Moonshot's OpenAI-compatible regional endpoints
and uses the existing `MOONSHOT_API_KEY`:

```bash
export MOONSHOT_API_KEY=sk-...
export OPENAI_MODEL=moonshotai/kimi-k3       # international endpoint
# or: export OPENAI_MODEL=moonshotai-cn/kimi-k3  # China endpoint
```

In the TUI, use `/model moonshotai/kimi-k3` or
`/model moonshotai-cn/kimi-k3`. The qualified reference is required because
both regions expose the same `kimi-k3` model id.

#### TokenRouter (Kimi K3 Free)

TokenRouter exposes a fixed free Kimi K3 route through its OpenAI-compatible
Chat Completions endpoint:

```bash
export TOKENROUTER_API_KEY=tr_...
export OPENAI_MODEL=tokenrouter/kimi-k3-free
```

In the TUI, select it with `/model tokenrouter/kimi-k3-free`. The project sends
the fixed model id `kimi-k3-free` to
`https://api.tokenrouter.io/v1/chat/completions`.

#### OrcaRouter (Free Models)

OrcaRouter is an OpenAI-compatible AI gateway; the catalog registers its free
routes (see <https://www.orcarouter.ai/models?price=free>):

```bash
export ORCAROUTER_API_KEY=sk-orca-...
export OPENAI_MODEL=orcarouter/deepseek/deepseek-v4.1-flash-1214-free
```

In the TUI, select one of the registered free routes:

```bash
/model orcarouter/deepseek/deepseek-v4.1-flash-1214-free   # DeepSeek V4.1 Flash 1214 free (1M context, text + image, reasoning)
/model orcarouter/z-ai/glm-5.3-flash-free                 # GLM 5.3 Flash free (1M context, text + image, reasoning)
/model orcarouter/orcarouter/free                         # OrcaRouter's free adaptive router (subject to free-tier allowance)
```

Requests go to `https://api.orcarouter.ai/v1/chat/completions`.

#### Built-in catalog and custom providers

The built-in catalog contains the generated multi-provider model definitions.
Run the TUI, then use `/model` to search all adapted models:

```bash
npm run tui

# examples inside the TUI
/model
/model deepseek/deepseek-v4.1-flash
/model openai/gpt-6.2-astra
/model openai/gpt-6.2-sol
/model anthropic/claude-mythos-52
/model google/gemini-4-neon
/model minimax/MiniMax-M4
/model qwen/qwen4-max
/model qwen/qwen4-35b-a3b
/model zai/glm-5.4
/model xai/grok-4.7-build-fast
/model amazon-bedrock/amazon.ergo-1-0
/model openrouter/meta/muse-ember-1.1
/model openai/gpt-6.1-terra
/model openai/gpt-6-astra
/model openai-codex/gpt-6-astra
/model google/gemini-4-argon
/model anthropic/claude-sonnet-5.5
/model google/gemini-2.5-pro
/model openrouter/anthropic/claude-sonnet-4
# positional custom gateway: model, base URL, api key
/model xai/grok-3 https://api.sparkcode.top/v1 sk-...
# flag form still works for a custom OpenAI-compatible gateway
/model openai/gpt-4.1 --base-url https://llm.example/v1 --api-key-env COMPANY_LLM_KEY
# Claude 中转站: most gateways speak Chat Completions, so a custom URL
# drops native Anthropic Messages. Force Messages only when the gateway
# actually implements /v1/messages.
/model anthropic/claude-sonnet-4-6 https://api.sparkcode.top/v1 sk-...
/model anthropic/claude-sonnet-4-6 https://gw.example/anthropic/v1 sk-... --protocol anthropic
```

`Claude Mythos 5.2` is restricted to approved cybersecurity and life-science
organizations; the catalog entry is present, but unapproved keys are rejected
by Anthropic.

Models are shown even when their provider credential is not configured. Selecting
one does not persist the key; the provider validates credentials when the next
request is sent. `--api-key VALUE` is also supported for a temporary in-memory
override, but `--api-key-env ENV_NAME` is preferred.

The picker opens on **Configured models** when saved profiles exist. Choosing a
saved profile activates its stored base URL and API key immediately, so no
setup form appears. Choose **All models** with the right arrow to select a
catalog model, or pass `/model <provider>/<id> --base-url URL --api-key KEY`
to configure a gateway explicitly. The setup overlay shows the effective base
URL and whether the API key is already available. After the API key, it offers
an API picker for the model default, Chat Completions, Responses, or Messages;
the next step is the thinking-level slider.

For a new model or private OpenAI-compatible gateway, add it without changing
source code:

```bash
CUSTOM_LLM_KEY=sk-...
MINI_AGENT_MODELS='[{"provider":"company","id":"company-model-v1","baseUrl":"https://llm.example/v1","apiKeyEnv":"CUSTOM_LLM_KEY","input":["text"],"tools":true,"contextWindow":128000}]'
```

`MINI_AGENT_MODELS` is a JSON array. Each entry requires `provider`, `id`,
`baseUrl`, and `apiKeyEnv`; optional fields are `input`, `tools`,
`contextWindow`, and `api` (`"anthropic-messages"` keeps Claude on native
Messages even when `baseUrl` is a private gateway).

The HTTP server can persist the same setup without editing environment
variables: `POST/PUT /api/model-providers` stores the provider ID, base URL,
API key, protocol, and model list under the data directory, and
`POST /api/model-providers/discover` reads the provider's `/models`
endpoint. Supported protocols are OpenAI Chat
Completions, OpenAI Responses, and Anthropic Messages. The configuration is
stored in `MINI_AGENT_MODEL_CONFIG` (or `~/.mini-agent/models.json`) with
owner-only permissions; API keys are never returned by the Web API.
Use the service's API base URL, without `/chat/completions`, `/responses`, or
`/messages`. OpenAI protocols preserve the configured prefix (include `/v1`
when the service requires it). Anthropic accepts a base with or without a
trailing `/v1`. For a local gateway that needs no API key (such as Ollama or
LM Studio), send `keyless: true` on the Web API or type `none` at the TUI
API-key step: model discovery and chat requests then omit `Authorization`
and `x-api-key` headers entirely. Provider updates sync linked profiles in a
single atomic write, and `DELETE /api/model-providers/:provider` removes both
the provider and its linked profiles.

In the Ink TUI, choose **Add custom model** at the top of the **All models**
section of `/model` (or press `Ctrl+A` there) and enter the provider id
(lowercase letters, numbers, and `-`), base URL, API key (or `none` for a
keyless local gateway), protocol (`Enter` for OpenAI Chat Completions, or type
`responses` / `anthropic`),
an optional model id (`Enter` discovers models from `/models`),
the reasoning levels (a `yes`/`all` default or a custom list such as
`low,high,xhigh`), its default thinking level, and an optional **display name**
(`Enter` keeps the provider id). Before display name, a **Capabilities** step
can set context window, max output tokens, and image input (`Enter` keeps
defaults; examples: `262144,32768` or `262144,32768,image`). When OpenAI Chat
Completions reasoning is enabled, the wizard also asks for **Thinking format**
(default or one of the supported formats below) and **Reasoning effort
support** (`auto`, `yes` to send `reasoning_effort`, or `no` for thinking
on/off only). The TUI calls `/models` automatically when no model id is entered.
A manually entered id is also checked against `/models`: the wizard accepts an
exact match, corrects a unique namespace prefix (for example, bare
`deepseek-v4.1-flash-1214-free` becomes
`deepseek/deepseek-v4.1-flash-1214-free`), and fills gateway-provided context
window, output limit, image-input, and reasoning metadata. An unlisted id stays
on the model-id step with close candidates; prefix it with `!` to save it
verbatim. If a gateway has no usable `/models` endpoint, the wizard falls back
to saving the manually entered id without verification. When discovery finds
multiple models, a target-model step lets you pick which model to activate (by
number, id, or picker; `all` selects every discovered model); profiles are
saved for the chosen model(s) with a `providerName` link back to the provider,
and the picker reopens on **Configured models**.
Invalid provider ids and base URLs are rejected in their own steps, `Esc`
cancels an in-flight discovery and returns to the picker, and repeating a
provider id merges models only when its base URL, protocol, and API key match.
In **Configured models**, pressing `Ctrl+D` on an ordinary profile deletes just
that profile; pressing `Ctrl+D` on a profile linked to a custom provider asks
for confirmation and a second `Ctrl+D` within 5 seconds deletes the whole
custom provider together with all of its linked profiles and its saved key.
The configured model then shows in the model picker as the qualified
`provider/model` reference; when a display name was entered, the status bar and
header use that friendly name. After a reasoning model is saved,
the success notice points to **/effort** or `Ctrl+R` to switch the active
thinking level (off plus the enabled levels).

For a custom reasoning model, answer **Yes** to the wizard's reasoning prompt
and choose its **Default thinking level**. Common settings are filled in
automatically; use the **Thinking format** step for gateways that expect
DeepSeek, OpenRouter, Qwen, or Z.AI style thinking parameters. Change the
current level in the conversation's **Effort** menu.

Profiles linked to a custom provider (`"providerName": "<provider>"` in
`profiles.<name>`) read their `baseUrl`, `protocol`, `apiKey`, and `keyless`
from `customProviders` dynamically, so editing a provider from the Web API
updates all linked profiles on their next activation. Fine-grained model
compatibility fields remain editable in `models.json` and can preserve custom
mappings, restrict accepted levels, or rename an API value (for example,
`max` → `ultra`).

The corresponding fields inside a `customProviders` entry are:

```json
{
  "compat": { "thinkingFormat": "deepseek", "supportsReasoningEffort": true },
  "models": [{
    "id": "my-reasoner",
    "reasoningEfforts": { "off": null, "high": "high", "max": "ultra" },
    "defaultThinkingLevel": "high"
  }]
}
```

This example assumes the gateway accepts DeepSeek-style thinking parameters
and `high`/`ultra` efforts. An explicit efforts object exposes only its declared
levels; omitted levels are unavailable. `off: null` uses the selected protocol's
Off behavior (for DeepSeek, `thinking: {type: "disabled"}`); a string provides
an explicit Off value for formats such as OpenAI or OpenRouter. Declare Off
only when the endpoint supports it. `reasoningEfforts: false` disables the
capability. Existing `reasoning: true/false` configurations remain supported.
`compat` fields shown here apply to Chat Completions; Responses and Anthropic
use their protocol adapters. Select **Effort** in the conversation's model menu
to change the current session. Choices persist across restarts. Updated custom
provider settings apply at the next operation, preserving a supported session
level and falling back to the model default when the old level was removed.

A persistent 中转站 for every Claude request can also be set with
`MINI_AGENT_RELAY`. Omit `protocol` (or set `"openai-compatible"`) for the
usual Chat Completions gateways; set `"openai-responses"` for Responses or
`"anthropic-messages"` for Anthropic `/v1/messages`:

```bash
MINI_AGENT_RELAY='{"providers":["anthropic"],"baseUrl":"https://api.sparkcode.top/v1","apiKey":"sk-..."}'
```

#### Per-model timeouts

Slow deep-thinking models often need longer deadlines than fast chat models.
Instead of raising the global timeout for everyone, a model entry can carry its
own layered timeouts:

```bash
CUSTOM_LLM_KEY=sk-...
MINI_AGENT_MODELS='[{"provider":"company","id":"deep-thinker-v1","baseUrl":"https://llm.example/v1","apiKeyEnv":"CUSTOM_LLM_KEY","contextWindow":128000,"timeoutMs":600000,"firstResponseTimeoutMs":300000,"streamIdleTimeoutMs":180000}]'
```

- `timeoutMs` — total request deadline (default 120s; `0` disables)
- `firstResponseTimeoutMs` — time-to-first-chunk deadline (defaults to `timeoutMs`; `0` disables)
- `streamIdleTimeoutMs` — max gap between stream chunks (default 60s; `0` disables)

Resolution order: explicit config override → model catalog value →
`MINI_AGENT_*_TIMEOUT_MS` env var → default. Switching models with `/model`
automatically adopts the target model's catalog timeouts and drops stale ones.
The same fields may be persisted on a profile in `~/.mini-agent/models.json`
(see below).

#### Vision preprocessing for DeepSeek

DeepSeek remains the text reasoning model. A separate OpenAI-compatible vision
model converts images into structured observations before DeepSeek is called.
The adapter is provider-neutral. The vision variables are optional; for the
generic provider, set
`VISION_API_KEY`, `VISION_BASE_URL`, and `VISION_MODEL` together. When
configured, images sent to a text-only main model are analyzed before the main
model call. Without them, the existing `IMAGE_POLICY` degradation applies.
For example, a DashScope-compatible Qwen VL configuration can be placed in
`.env`:

```bash
DEEPSEEK_API_KEY=sk-...
OPENAI_MODEL=deepseek-chat

VISION_API_KEY=sk-...
VISION_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
VISION_MODEL=qwen-vl-plus
```

For Zhipu's OpenAI-compatible vision endpoint, the preset can be used with
only the provider key; override `VISION_MODEL` when your account exposes a
different current GLM vision model:

```bash
DEEPSEEK_API_KEY=sk-...
OPENAI_MODEL=deepseek-chat
VISION_PROVIDER=zhipu
ZHIPU_API_KEY=...
# optional:
# VISION_MODEL=glm-4v-plus
```

```text
user/tool images
  -> VisionPreprocessor (all new images in one batch)
  -> structured vision analysis
  -> DeepSeek (text only)
```

If the vision request fails, times out after 60 seconds, or returns empty
content, the turn fails before DeepSeek is called. Temporary 429/5xx/network
errors are retried once by default. Set `VISION_FALLBACK_MODEL` to try another
vision model after those retries; fallback is opt-in to avoid unexpected API
usage.

## CLI

Run these commands from the repository root, where `package.json` is located.

```bash
# offline unit tests (no key)
npm test
npm run typecheck

# live agent (needs API key in .env or export)
npm start -- "Summarize the project structure"
npm start -- "Describe this image" --image ./shot.png

# resume the most recent session in the current workspace
npm start -- --continue "Continue the previous task"

# resume a specific session, or list sessions when no id is supplied
npm start -- --resume <session-id> "Continue this session"
npm start -- --resume

# resume into a new fork without changing the source session
npm start -- --resume <session-id> --fork-session "Start a new branch here"

# persistent thread goal (enabled by default; MINI_AGENT_GOALS=0 disables)
npm start -- --goal "finish the migration" "then run the tests"
npm start -- --goal "finish the migration" --goal-token-budget 50000 "then run the tests"
npm start -- --goal clear "inspect current state"
npm start -- --goal-status "Show the current goal"

# equivalent without npm script:
npx tsx src/cli.ts "读取 package.json 并总结项目名"
```

Do **not** write `npm start ` with a trailing space in the script name, and keep the `--` before the prompt so npm forwards args to the CLI.

Events (`assistant` / `tool_start` / `tool_end` / `done`) log to stderr; final assistant text prints to stdout.

## HTTP Server

> The browser front-end (`apps/web`) was removed on 2026-12-04: the Terminal TUI
> is the primary interactive client. `createAgentServer` and its REST/NDJSON API
> remain fully supported for scripting, embedding, and external integrations.

The server keeps model credentials and file tools in a local Node process. API
clients receive sanitized text/tool events and never see API keys or image
base64 from the agent history.

```bash
# development: API on 127.0.0.1:3001 with watch mode
npm run dev

# run the built server
npm run build
npm run serve
```

Start it programmatically with `createAgentServer({ llm, workspace, ... })` and
mount the returned Express app wherever you need it. Sessions are persisted
under `AGENT_DATA_DIR` (workspace-scoped, 30-day default TTL) and restored when
the server restarts.

Optional server environment:

```bash
PORT=3001
AGENT_WORKSPACE=/absolute/path/to/workspace
```

The API supports multi-turn sessions, workspace file-tree path references, up
to five images per message, streamed tool activity events, and new-session
reset. Referencing a file adds a path only; the agent still uses the `read`
tool to load contents. See [docs/architecture.md](docs/architecture.md) for the
route modules and [docs/web-run-policy.md](docs/web-run-policy.md) for run
budgets, checkpoints, and the Continue protocol.

The CLI, TUI, and Web server expose `bg_start`, `bg_status`, `bg_logs`,
`bg_send`, `bg_wait`, `bg_kill`, `bg_snapshot`, `bg_replay`,
`bg_search_logs`, `bg_kill_by_tag`, and `bg_status_by_tag` for
persistent background tasks. The default `auto` backend uses tmux when
installed and otherwise runs a detached Node process. Process-backed
tasks support logs, status, waiting, timeouts, and cancellation;
interactive `bg_send` requires tmux. The Web server also provides
workspace-scoped `/api/background-tasks` control routes and initializes
the suite on the first background-task request. Set
`MINI_AGENT_BG_TASKS=0` to disable it.

When background tasks are enabled and Bash is not using an isolated sandbox,
the `bash` tool also accepts `is_background: true` to start a command and
immediately return its task ID.
The resulting task is managed by the same `bg_status`, `bg_logs`, `bg_wait`,
and `bg_kill` tools. Omitting the flag starts the command in the foreground.
Foreground Bash commands that exceed the default 15-second wait budget are
automatically returned as background tasks. In the TUI, `Ctrl+G` promotes the
currently waiting command while leaving the current turn running; submitting a
message with Enter during that wait promotes the command and sends the message
immediately. Enter also sends immediately while waiting on `bg_wait` or a
subagent when no earlier message is queued. During other busy phases, Enter
queues a message; pressing Enter again with an empty input sends the next queued
message, and `Ctrl+Enter` steers the running turn: the draft is injected into
the current turn at its next checkpoint without cancelling any in-flight tool
call. `/now <message>` does the same on terminals that cannot report
`Ctrl+Enter` separately from `Enter` (macOS Terminal.app, plain `ssh`), and also
works while idle, where it simply submits the message. `ESC` still cancels the
current turn. Set
`MINI_AGENT_BG_FOREGROUND_MS` to change the wait budget (`0` waits until the
Bash `timeout` value). Background completion displays the final 4 kB of
output in the TUI and sends an unconsumed completion result to the agent; a
task already being awaited by a tool does not trigger a duplicate agent turn.

HTTP orchestration jobs use a separate `/api/sessions/:id/jobs` and `/api/jobs`
API. The server keeps up to 500 completed, failed, or cancelled job records for
30 days by default and removes expired or excess terminal records from memory
and disk; queued and active jobs are preserved. Configure these limits with
`createAgentServer({ jobRetention: { maxTerminalJobs, maxTerminalAgeMs } })`.
This policy is independent of `.subagent-tasks/` archival and background-task
logs.

Sub-agent calls in TUI, the CLI, and persistent server sessions start in the background
by default and return a `sub_...` task ID. CLI tasks run in detached worker
processes, so they continue after the one-shot parent command exits. Use
`subagent_tasks` to list tasks, `subagent_output` to read status and output,
`subagent_wait` to wait for one or more tasks, `subagent_send` to queue an
additional instruction for the next model turn, and `subagent_kill` to cancel
running work. In the CLI, `subagent_batch` also runs in a detached worker by
default and returns a `jobId`; use its `status`, `result`, and `wait` actions to
manage the persisted DAG. Specify `mode: "sync"` when the caller needs batch
results in the same tool call. Set
`runInBackground: false` when a caller needs the result in the same tool call.
A foreground call that exceeds `MINI_AGENT_SUBAGENT_AWAIT_BUDGET_MS` continues
in the background instead of blocking its parent indefinitely. Completed
transcripts are saved under `.subagent-tasks/` and can be continued with
`resumeFrom` plus a new task prompt. If a worker exits unexpectedly, its task
is recorded as interrupted and restarted from its saved checkpoint on the next
CLI invocation for that session. Detached batch jobs are also resumed when
their owning session is opened again.
Running `mini-agent-loop-run --continue` or `--resume <session-id>` delivers an
unconsumed completion as an untrusted system reminder in the next turn.

### Archiving finished task records

`.subagent-tasks/` keeps one JSON file per task and never removes any, so the
directory grows with use. Archive finished records out of the live set with:

```bash
npm run archive-tasks                          # dry run (default), 30-day threshold
npm run archive-tasks -- --apply               # move the planned records
npm run archive-tasks -- --days=14 --apply     # custom threshold
npm run archive-tasks -- --list                # list archived records
npm run archive-tasks -- --restore=sub_...     # move one record back
npm run archive-tasks -- --workspace=/path     # target another workspace
```

Records move to `.subagent-tasks/archive/<YYYY-MM>/` with an atomic `rename`,
so history is preserved and the live scan directory stays small. Only
`completed`, `failed`, and `cancelled` records are eligible; `interrupted` is
excluded because it is still restartable, and records with an undelivered
background wake or a live writer lock are skipped. Archived records are
invisible to the running registry, which only reads `sub_<id>.json` directly in
the storage root.

Close the TUI before running `--apply`: a running registry still tracks its
in-memory records and can write one back into the storage root. Set
`MINI_AGENT_ARCHIVE_DAYS` to change the default threshold.

An unconsumed background sub-agent completion wakes its owning TUI or HTTP
session once. The server queues a new session job after the current session
operation releases its execution lease. The wake is suppressed when the result
was read or waited for, the task was killed, `MINI_AGENT_AUTO_WAKE` is disabled,
or a Plan-Act execution is active. Set `MINI_AGENT_AUTO_WAKE=0` to disable
completion wakeups.

The HTTP API accepts `workspaceId` or `sessionId` to select a workspace. Its
routes are `GET/POST /api/background-tasks`,
`GET /api/background-tasks/:taskId`,
`GET /api/background-tasks/:taskId/logs?offset=0&limitBytes=16384`,
`POST /api/background-tasks/wait` with `{ "taskIds": ["bg_..."] }`,
`POST /api/background-tasks/:taskId/input` with `{ "text": "...", "enter": true }`,
and `POST /api/background-tasks/:taskId/kill` with `{ "force": true }`.
Start a task with `{ "sessionId": "<session-id>", "command": "npm test", "name": "tests", "cwd": "." }`;
the response is `202` with the new task summary. Mutating routes require a
session so the server can apply that session's permission mode. A task working
directory is checked against its selected workspace before it is accepted.

The core tool registry follows Pi Agent's seven-tool vocabulary:

- `read`: read text files and supported images.
- `bash`: execute commands in the workspace with timeout and cancellation.
- `edit`: apply exact unique replacements using `path` and `edits[]`.
- `write`: create or overwrite UTF-8 text files.
- `grep`: regex/literal content search with glob, case, and context options.
- `find`: find files by glob pattern.
- `ls`: list directory contents, including dotfiles.

The default active set is Pi's `read`, `bash`, `edit`, and `write`. CLI users
can opt into the read-only tools with `--tools grep,find,ls`, or remove tools
with `--exclude-tools bash`. SDK/server callers can pass the equivalent
selection to `createDefaultTools`.

External public GitHub analysis adds four tools by default:

- `codebase_open`: create a read-only handle for `owner/repo` or a GitHub URL.
- `codebase_search`: search the pinned Git revision with file and line evidence.
- `codebase_read`: read bounded source ranges from the pinned revision.
- `codebase_explain`: optional DeepWiki semantic structure, contents, and question operations.

External repositories are shallow bare clones under `~/.mini-agent/codebases`.
The agent never checks them out or executes their code. Git authentication,
global Git configuration, hooks, submodules, and LFS smudge are disabled for
this path. Set `EXTERNAL_CODEBASE_ENABLED=0` to remove these tools.
DeepWiki is disabled by default. Set `DEEPWIKI_ENABLED=1` to enable the fixed
official endpoint `https://mcp.deepwiki.com/mcp`; only the public repository
name and requested question are sent to it.

All tools still use relative paths and reject paths that escape the configured
workspace or resolve through an outside symlink. `.git` and `node_modules`
remain protected by the workspace sandbox.

## Integrations

### Shell execution on Windows

The tool keeps the name `bash`, but local Windows execution discovers PowerShell
7 (`pwsh.exe`) first, then Windows PowerShell (`powershell.exe`), then falls back
to `ComSpec` / `cmd.exe`. Discovery checks absolute PATH entries and standard
installation directories. PowerShell runs without profiles and non-interactively.
The tool description advertises the selected shell syntax; commands are not
translated between bash, PowerShell, and cmd. Unix execution remains `bash -lc`.

With sandbox type `auto`, Windows uses the Node process runner rather than
implicitly selecting Docker. `MINI_AGENT_SANDBOX_TYPE=docker` explicitly selects
the container runner, which still executes Linux bash and requires a working
Docker runtime and sandbox image. Other platforms retain their existing auto
selection order. A `required` sandbox configuration never falls back to Node:
Windows auto mode fails with guidance to explicitly configure Docker.

**The Node runner is not an OS security sandbox.** It does not enforce arbitrary
shell filesystem confinement or reliable network isolation. Permission checks
remain in effect; use local execution only for trusted commands. Native Windows
ACL sandboxing and interactive PTY sessions are not implemented by this change.

### Web search

The default tool set includes `web_search`, `fetch_content`,
`get_search_content`, and `source_check` (disable with `webAccess: false`).
`web_search` and `source_check` share one provider router:

- `auto` (default) tries connected MCP search tools through the normal MCP
  authorization gate, then delegates to `pi-web-access` auto routing.
- A concrete built-in provider (`openai`, `brave`, `tavily`, `exa`, `gemini`,
  `searxng`, and others), an array of built-in provider names, or `all` is
  forwarded unchanged to `pi-web-access`.
- `mcp` explicitly uses the connected MCP search tool and is denied in `plan`
  mode.
- `duckduckgo` explicitly probes public SearXNG instances. Public SearXNG is
  never probed for automatic searches, so it does not add startup latency to
  the default path.

Persisted search settings live in `~/.mini-agent/search.json` (override with
`MINI_AGENT_SEARCH_CONFIG`):

```json
{
  "version": 1,
  "provider": "tavily",
  "apiKey": "..."
}
```

Use `"provider": "searxng"` with `"baseUrl": "https://search.example.com"` for
a self-hosted SearXNG. A single `apiKey` applies to the configured keyed
provider; provider arrays and `auto` should use environment variables or
`pi-web-access`'s `~/.pi/web-search.json` for multi-provider credentials. The
underlying `pi-web-access` environment variables (`OPENAI_API_KEY`,
`BRAVE_API_KEY`, `TAVILY_API_KEY`, `EXA_API_KEY`, `GEMINI_API_KEY`,
`SEARXNG_BASE_URL`, etc.) are also honored.

`fetch_content` extracts readable or raw pages, GitHub repositories, PDFs,
images, YouTube and local videos; remote fetches use `pi-web-access`'s SSRF
protection. Local paths remain confined to the workspace.
`get_search_content` reads the in-memory result cache by `responseId` and
supports `offset`/`limit` or `findText`. Web tools are allowed in both `plan`
and `bypass`; `domainFilter` is per-call and advisory, and deployments handling
untrusted prompts should enforce egress at the network layer.

### MCP tools

The agent can load tools from explicitly configured MCP servers over `stdio`
or Streamable HTTP (`"transport": "http"`, with `url` and optional `headers`).
It does not auto-discover project configuration because an MCP stdio entry can
execute a local command. Set `MINI_AGENT_MCP_CONFIG` to a file you trust:

```json
{
  "mcpServers": {
    "local-search": {
      "transport": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/server.mjs"],
      "env": {
        "TOKEN": "${MCP_SEARCH_TOKEN}"
      },
      "required": false,
      "includeTools": ["search"],
      "timeoutMs": 30000,
      "reconnect": true,
      "reconnectDelayMs": 1000,
      "maxReconnectDelayMs": 30000,
      "maxTools": 16,
      "maxSchemaBytes": 262144,
      "maxResultBytes": 1048576
    }
  }
}
```

Relative `cwd` values are resolved from the config file directory. `${NAME}`
environment references must exist when the agent starts. Optional servers enter
a reconnecting or error state when unavailable; a failed server with
`required: true` still prevents initial startup. `excludeTools`, `enabled`, and
per-server limits are also supported.
Connected servers that exit are removed from the active tool registry and
reconnected with bounded exponential backoff by default. Set `reconnect` to
`false` to disable this, or tune `reconnectDelayMs` and
`maxReconnectDelayMs`.

```bash
export MINI_AGENT_MCP_CONFIG=/absolute/path/to/mcp.json

# The one-shot CLI registers configured MCP tools on every invocation.
# Calls stay denied until this process opts in, either for every server or
# for one server / one tool. MINI_AGENT_MCP_ALLOW accepts the same entries.
npm start -- --allow-mcp-tools "使用已配置的远端工具查询数据"
npm start -- --allow-mcp search --allow-mcp docs/read "只允许这些远端调用"
```

All clients use the same `PermissionManager` policy. In `bypass`, configured
MCP tools run without an approval prompt. In `plan`, writes, dangerous shell,
and MCP calls are hard-denied because plan mode is analysis-only (remote tool
metadata cannot establish local read-only behavior). `/api/config` returns
only sanitized server status metadata, never commands, arguments, or
environment values.
The `mcp` web search provider reuses the entry point's connected MCP runtime
and passes each remote call through its MCP authorization gate, so it follows
the same explicit allowlist or auto-approve setting as direct MCP tools.
When a server advertises and sends `tools/list_changed`, the agent refreshes
the complete paginated catalog. The next inner model turn receives the updated
tool set without restarting the process. Changes to the MCP JSON configuration
itself still require a restart.

User-configured servers use stdio or Streamable HTTP. DeepWiki internally uses
the fixed official Streamable HTTP endpoint. Connected servers also expose
`mcp_prompts` and `mcp_resource`, which list and read remote prompts and
resources as untrusted data. OAuth, sampling, elicitation, and task-required
tools remain out of scope. The TUI status row shows a compact connection
summary such as `MCP 2 ready` when servers are configured.

### HTTP API

The local server exposes these session and workflow routes:

```text
GET    /api/health
GET    /api/config
GET    /api/workspace/list?path=   lazy directory listing (workspace sandbox)
POST   /api/sessions
GET    /api/sessions/:id
GET    /api/sessions/:id/permission-mode
PUT    /api/sessions/:id/permission-mode  { mode: plan|bypass }
POST   /api/sessions/:id/permissions/:requestId  { decision: allow|deny }
DELETE /api/sessions/:id
POST   /api/sessions/:id/messages  multipart(prompt, referencedPaths, images) -> NDJSON stream
POST   /api/sessions/:id/fork     { messageId? | messageIndex? } -> new session
POST   /api/sessions/:id/rewind   { messageId? | messageIndex } -> truncated session
GET    /api/sessions/tree         session fork tree
GET    /api/sessions/:id/goal     { goal } (403 when goals are disabled)
PUT    /api/sessions/:id/goal     { objective?, status?, tokenBudget?, clear? }
DELETE /api/sessions/:id/goal     { ok: true }
```

Session detail messages include stable `id` values. `messageId` retains the
selected message and everything before it; `messageIndex` remains supported
for clients using the original count-based API. Truncation never leaves a
partial assistant tool-call block.

#### Session plan workflow

Plans are stored under `dataDir/session-plans/:id`.

```text
GET    /api/sessions/:id/plan
POST   /api/sessions/:id/plan                 { prompt, plan, autoApprove? }
POST   /api/sessions/:id/plan/approve         { by? }
POST   /api/sessions/:id/plan/reject
POST   /api/sessions/:id/plan/edit            { plan }
POST   /api/sessions/:id/plan/archive
GET    /api/sessions/:id/plan/history
POST   /api/sessions/:id/plan/generate        { prompt } -> { plan, answer }
POST   /api/sessions/:id/plan/execute         { yes?, force? } -> NDJSON stream
POST   /api/sessions/:id/plan/retry           { yes?, force? } -> NDJSON stream
```

Plan execute/retry streams the usual agent NDJSON events plus:
`plan_execution_started`, `plan_updated`, and `plan_execution_finished`.
Session detail (`GET /api/sessions/:id`) includes `planStatus` when a plan exists.

## Terminal TUI

The Ink terminal client uses the same Agent Core and tool registry as the CLI
and HTTP server. It supports streaming output, tool activity, file completion, and
the local `/model` selector. Permission modes are cycled with `Shift+Tab`:

| Mode | Executes tools? | Asks user? | Typical use |
| --- | --- | --- | --- |
| `plan` (default) | Local read-only only; writes/dangerous shell/MCP hard-denied | No approval path | Risk analysis / planning |
| `ask` (TUI only) | Safe-risk calls auto-allow; medium/high-risk calls execute after approval | Only medium/high-risk calls, once each | Interactive execution with risk-based review |
| `bypass` | Yes, including MCP | Never | Trusted local runs / CI |

The former `approval` permission mode was removed. It must not be silently
mapped to `bypass`; use `plan` for safe analysis or the plan workflow for
reviewing a complete plan before execution. In TUI-only `ask` mode, safe-risk
calls (such as read-only tools) run without a prompt; medium/high-risk calls
require a fresh approval bound to that exact call. Approvals are discarded when
the call is allowed, denied, cancelled, or invalidated. CLI and HTTP reject
`ask` rather than waiting for an unavailable UI.

In plan mode the agent can call `request_permission_mode` instead of only asking
in prose. That opens a `⇄ Mode switch requested` card: `A` switches the session
(and resumes the task), `D`/Enter/Esc keeps the current mode. The model never
switches the mode itself — see [security model](docs/security-model.md#11-model-initiated-mode-requests).

The tool exists only where a confirmation card can be rendered: the Ink TUI and
the headless `tui-core` runtime (`TurnRunner.resolveModeRequest`). The CLI and
HTTP clients have neither, so they do not advertise the tool and their system
prompt does not mention it; their models ask for a mode switch in prose instead.

```bash
npm run tui
```

`npm run tui` and the installed `mini-agent-loop` / `mini-agent-loop-tui`
commands run the same **React + Ink** terminal UI (`src/tui/ink-main.tsx`,
packaged as `dist/tui.js`). It uses a Claude Code-inspired layout but is this
project's own client, not Anthropic's `claude` CLI. There is no pi-tui, legacy,
or standalone ANSI terminal entrypoint and no `--renderer` switch. The Ink
client uses the shared Agent Core, reducer, tool registry, permissions, and
session persistence.

![Terminal UI themes and task controls](docs/images/tui-theme-and-controls.svg)

Recent terminal additions include a first-run `/theme` dialog with 19 ported
palettes and live highlight preview, theme-driven syntax highlighting for
fenced code (zero dependencies), an Effort slider (`/effort`), document/inline/
alternate layouts, a performance monitor, resize refresh, and `Ctrl+L` clear.
The layout is selected once at startup with `MINI_AGENT_TUI_LAYOUT`:

- `document` streams finished rows into the terminal's native
  scrollback and keeps the whole conversation scrollable after exit.
- `inline` does the same at message granularity, with the live tail in a
  bottom-anchored frame.
- `alternate` (default) runs the whole UI in the alternate screen buffer. It keeps the
  shell's scrollback clean, but **nothing from the session survives exit** —
  the terminal cannot scroll, search, or copy it afterwards. Scrolling is
  in-app (mouse wheel / `PgUp`/`PgDn`), and `/search <text>` finds text in the
  in-memory transcript (older turns moved out of the window are not searchable).
  Because it cannot lean on the terminal's scrollback, the in-memory
  transcript keeps a window of about 2000 messages by default (plus the
  session's first prompt)
  (`MINI_AGENT_TUI_TRANSCRIPT_OFFLOAD` overrides this; `0` disables the cap).
  It provides in-app scrolling even when the terminal has no usable scrollback
  (`TERM` values such as `dumb` or `linux`).

The startup dialog policy is controlled by `MINI_AGENT_THEME_PROMPT`
(`always` / `first-run` / `never`); the selected palette and effort level persist
across restarts. On a first run, the theme picker owns keyboard input until you
commit with `Enter` or dismiss it with `Esc`: ordinary typing is intentionally
disabled while it is open, even though the prompt row remains visible. Set
`MINI_AGENT_THEME_PROMPT=never` to skip the startup picker.

Use `/model`, `/profiles`, `/sessions`, `/resume [id]` (or `resume [id]`), `/clear`, `/quit`, or `Ctrl+C`
inside the TUI. Typing `/sessions` or `/resume` opens the saved-session
picker with IDs, message counts, and prompt previews. Enter on `/resume` restores
the selected session; `/resume <id-prefix>` selects a specific one directly.
Use `/mcp` to inspect configured MCP server states and `/mcp <server>` to list
that server's available tools.
Startup flags mirror the CLI: `npm run tui -- --continue`,
`npm run tui -- --resume <id>`, and `npm run tui -- --resume <id> --fork-session`.
`/model` also accepts `--base-url`, `--api-key-env`, and temporary `--api-key`
overrides. Sessions are persisted under the shared `AGENT_DATA_DIR` root and
restore history, tool results, Todo/Plan state, permission mode, and model
settings on the next start. The Ink interface follows the Claude Code-style
conversation layout.
In the `alternate` layout the in-app transcript keeps the conversation within
the in-memory cap (about 2000 messages plus the session origin by default) and scrolls it without re-rendering
dropped rows, but that history lives only in the alternate screen buffer and
disappears on exit. `↑/↓` scroll by a few rows, `PgUp`/`PgDn` scroll by a page,
`Ctrl+↑/↓` scroll by one row, the mouse wheel scrolls, and `Ctrl+G` returns to
the latest message. In a multiline draft, `↑/↓` first move the text cursor and
scroll the transcript only after reaching the first or last line.
TUI runs use `AgentRunPolicy` by default. Token, time, tool and write budgets,
context compaction, repeated-action detection, and no-progress detection can
pause a run while preserving its partial history. The task summary reports the
pause reason and usage; `/continue` resumes the saved task with a fresh policy
allocation without adding a synthetic user message. Set the `MINI_AGENT_TUI_*`
variables to configure the defaults.
TUI supports plan workflow slash commands: `/plan`, `/plan-show`, `/plan-approve`,
`/plan-reject`, `/plan-run`, `/plan-retry`, `/plan-history`, `/plan-archive`.
`/specdev [<requirement>]` extends the same saved-plan store with a requirement
confirmation and criterion-checked execution loop; `/specdev-model` configures
its dedicated coder model — see
[Requirement spec loop](#requirement-spec-loop).
Terminal input follows the Claude Code-style priority order: `Tab`/`↑↓` first
operate the active command, argument, file, model, or profile picker; when no
picker is open, `Ctrl+P`/`Ctrl+N` (or `Cmd+P`/`Cmd+N`) recall older and newer
submitted prompts while preserving the current draft. `↑`/`↓` are reserved for
transcript scrolling, except that multiline drafts move the text cursor first.
`Alt+↑`/`Alt+↓` moves focus between reasoning messages, and `Alt+T` expands or
collapses the focused reasoning block.
`/tasks`, `/copy`, `/skills`, and `/resume` provide argument completion;
`/resume` loads session IDs from the shared session store.

`skills/adapt-foreign-session` continues a local Claude Code or Codex CLI chat
as a short handoff. Activate it with `/skill adapt-foreign-session` or
`MINI_AGENT_SKILLS=adapt-foreign-session`, then ask to continue that session.
The same reader is available without the skill:

```bash
npm start -- --resume-claude
npm start -- --resume-claude <session-id-or-title> "continue the imported work"
npm start -- --resume-codex latest
```

In the TUI, `/resume-claude [ref]` and `/resume-codex [ref]` import the
transcript into a new local session; the server exposes the same import through
`POST /api/sessions/import`.
`/resume` still opens only this project's saved sessions. A repeated import of
the same source session reopens the existing local session. The reader checks
`~/.claude` or `~/.codex` on the host; a Docker sandbox that cannot see that
home directory has no transcripts to import.
CLI one-shot runs accept `--mode plan|bypass` (default `plan`). The former
`approval` permission mode is no longer supported; migrate read-only runs to
`plan`, trusted unattended execution to `bypass`, or use the plan workflow
below for human review before writes. `--plan` forces plan mode;
`--plan-execute` loads a saved plan and runs it in `bypass`. Use
`--mode=bypass` for unattended execution that may write files.

### Plan workflow

Plans are stored under `.mini-agent/plan/` (current + history archive).

| Flag | Action |
|------|--------|
| `--plan` | Generate a plan only (no writes) |
| `--plan --yes` | Generate and auto-approve |
| `--plan-show` | Show current plan (metadata + preview) |
| `--plan-approve` / `--plan-reject` | Approve or reject current plan |
| `--plan-execute` / `--plan-retry` | Execute / retry a saved plan |
| `--plan-force` | Force execution even if rejected/pending |
| `--plan-edit` | Open `$EDITOR` / `$VISUAL` / `vi` on current plan markdown |
| `--plan-set-file <path>` | Replace current plan markdown from a file |
| `--plan-history` | List archived plans |
| `--plan-archive` | Snapshot current plan into history |

After execution, the workflow runs a **file audit** (git status/diff when available):
planned vs changed files, unplanned edits, and inferred per-step status
(`todo` / `doing` / `done` / `failed`). The audit is stored on the plan document
and printed by CLI / TUI / server events.

Successful `--plan-execute` runs auto-archive a completed copy to
`.mini-agent/plan/history/<id>.json` (current plan is left in place).

### Requirement spec loop

`/specdev [<requirement>]` adds a criterion-checked execution loop on top of the
saved-plan store. The pure decision helpers live in `src/requirement/`
(prompt building, acceptance-criteria parsing, the coder→review round loop);
the TUI wiring lives in `src/tui/requirement-commands.ts`. The exact single-token
`/specdev run` and `/specdev continue` forms remain execute aliases; any other
text after `/specdev` is treated as the requirement. The old `/spec`,
`/spec-run`, and `/spec-continue` commands are no longer recognized.

1. **`/specdev <requirement>`** runs a plan-mode turn whose prompt asks the
   planning model to clarify through the `ask_user` card before emitting a spec
   with a `## 需求` and a `## 验收标准` section (one checkable criterion per
   line). Each clarification card asks one question, offers 2-5 choices with
   the model's suggestions marked `★ Recommended` and pre-focused, and always
   keeps the `Other (type your own answer)` row for a custom answer. The
   capture is tagged `kind: "spec"` and survives question turns, so answering
   a card continues the same clarification instead of requiring the requirement
   to be retyped. If the model answers in prose with no acceptance criteria,
   nothing is saved and the notice explains what a spec still needs. On a
   clarification card with choices, press `M` to configure the dedicated coder
   model. For free-form clarifications, type `/specdev-model <provider/model>`
   in the prompt. The card stays pending, and answering it continues with the
   planning model.
2. **Bare `/specdev`** first asks whether to run directly with the current session
   model or to use coder and reviewer subagents; cancelling or dismissing the card
   starts nothing. When subagents are selected, a second card asks for a saved
   coder model, the already bound coder, or a new dedicated model. Choosing a new
   model opens `/specdev-model <provider/model> [base-url] [api-key]`: the TUI asks
   for the Base URL, API key and thinking level, binds the result to the `coder`
   role without switching the planning model, and resumes the same run. Direct
   mode uses the current session model for the coder phase and a read-only direct
   reviewer phase without calling `spawn_agent`. Subagent mode refuses to
   execute without a coder model and never falls back to the planning model. The
   previous permission mode is restored in a `finally`, on success, failure and
   cancellation alike. With default `maxRounds = 2`, a failing round retries with
   only the unmet criteria before reporting the remaining gap. A gap continuation
   uses the same execution choice and model confirmation flow.
3. **Verdict write-back**: the per-criterion PASS/FAIL list (with the
   reviewer's evidence) is appended to the main session history as a
   model-visible event, so the planning model sees what was verified. Gap
   reports list only the failing criteria; unparseable or incomplete verdicts
   count as failing, and a cancelled run keeps no stale verdict.
4. **Progress persistence**: each run records its state on the plan document
   (`requirement.phase`, round budget, criteria and judgements) — `running`
   while executing, then `done`, `gap-report`, `cancelled`, or
   `needs-coder-model`. `/plan-show` displays the block. A missing coder model
   records `needs-coder-model` without destroying an existing `gap-report`
   continuation; a bare `/specdev` resumes from that gap report once a coder
   model is bound again.

Thinking strength is configured independently from model selection. In either
TUI, press `Ctrl+R` to cycle through all levels supported by the active model;
the status bar shows the new level immediately. Use `Shift+Up` / `Shift+Down`
(or `Alt+.` / `Alt+,`) when you want one-step precision. `/model` remains
responsible for changing the model, while these shortcuts only change the
current session configuration and never rewrite the user prompt. The setting
is provider-neutral: it does not automatically switch providers or models.
The cycle only includes mapped provider levels, so `xhigh` appears for models that declare it (for example GPT-5.2+ and Claude Opus 4.7+) and is omitted otherwise. The default is `medium` for reasoning-capable models and `off` otherwise;
`DEFAULT_THINKING_INTENSITY=low|med|high|xhigh|ultra` overrides the startup default.
Profiles may persist an optional `thinkingLevel` plus optional per-model
timeout overrides (`timeoutMs`, `firstResponseTimeoutMs`,
`streamIdleTimeoutMs`) applied when that profile is active.

## Development

### Tests

Uses Node’s built-in test runner + a scripted faux model (no API key):

```bash
npm test
```

Coverage includes:

- Happy path: user → assistant(toolCalls) → tool → assistant(text)
- Tool call id ↔ tool result pairing
- Unknown tool → `isError` tool message (no crash)
- Validation failure → `isError` tool message (no crash)
- Event-driven loop completion, policy stops, budget persistence and Continue allocation
- `read` sandbox / missing file behavior
- symlink escape rejection
- vision/non-vision message preparation
- provider-specific API key selection
- pluggable message preprocessing
- batched vision analysis before text-only model calls
- vision failure prevents an unsupported model from guessing
- permission modes (`plan` / `bypass`)

### Project layout

See [`docs/architecture.md`](docs/architecture.md) for the full directory map,
the front-end/runtime boundary, and the HTTP route-module breakdown.

```text
mini-agent-loop/
  scripts/generate-models.ts   # generates the provider model catalogs
  src/
    loop.ts                    # core agent turn/loop
    cli.ts  server.ts          # CLI and HTTP entry points
    server/routes/             # HTTP routes split by domain
    tui/                       # single Ink/React terminal client
    llm/  pi-ai/               # model calls and the vendored provider layer
    tools/  runtime/           # built-in tools and the execution broker
    permissions.ts             # permission modes and approval requests
    skills/  mcp/  subagent/   # extension surfaces
    plan/                      # plan kernel: document workflow and phase state machine
    orchestration/  sandbox/   # background jobs and shell isolation
  test/                        # ~100 node:test suites
  docs/                        # architecture, security model, design notes
```

### Runtime invariants

1. Validate tool args before execute
2. Tool failure is a **message** (`isError`), not a loop crash
3. Every tool call gets a tool result before the next LLM call
4. A turn ends on a final assistant answer, no pending tools/input, or a lifecycle hook stop
5. Runs finish on a terminal response, cancellation/interruption, hook stop, error, or a policy/budget stop

Policy stops emit `run_stopped` with the stop reason and preserve partial
history; normal completion is emitted only after `afterTurn` hooks finish
without stopping and pending input is absent.

### Deployment notes

Before deploying, configure a provider, persistence, observability, and security
for the target environment. Validate sandbox availability, network policy, live
provider behavior, and long-running job recovery; offline tests do not cover
those deployment-specific conditions.
