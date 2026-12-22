# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] - 2026-12-22

### Added

- Model setup now offers an API protocol picker for every model setup flow
  (model default, Chat Completions, Responses, or Anthropic Messages), and
  relay configuration accepts `openai-responses` alongside the existing
  protocols.
- Goal completion verification: goals can record completion criteria, the new
  `verify_goal` tool records evidence for each criterion, and `update_goal`
  refuses model-initiated completion until every criterion passes.
- Add custom model wizard: a new optional **display name** step after the
  thinking level (empty keeps the provider id), persisted on the
  `CustomProviderProfile` and used for the auto-saved profile. The success
  notice now names the display name, lists the discovered models, and points
  to **/effort** / `Ctrl+R` (off + the enabled levels) for reasoning models.
  The status bar and header use the entered friendly name while the picker
  keeps the canonical `provider/model` reference for selection and lookup.
  The reasoning step explains the `no` / `yes` / `all` / custom-list choices
  (e.g. `low,high,xhigh`), so the thinking levels a user enables are the ones
  the post-save Effort picker offers.
- TUI model identity is now the qualified `provider/model` reference in the
  status bar, header, model picker current marker, and `/context` lookup
  (previously the bare model id, which never matched the picker's
  `provider/id` keys). All `MODEL_CHANGED` dispatch sites and the initial
  session state now carry the qualified reference.
- Long-session TUI responsiveness fixes:
  - Opt-in worker-thread turn isolation (`MINI_AGENT_TUI_LOOP_WORKER=1`):
    the agent loop and provider streaming run off the Ink thread, while tools
    are executed back on the main thread through the existing permission turn
    (`tool_execute` RPC). Turns needing goals, vision preprocessors,
    auto-checkpoint, dynamic API-key resolvers, or broker/audit-only features
    fall back to the in-process loop.
  - One shared wall clock (`src/tui/tui-clock.ts`) drives every animated
    surface at its own cadence. The spinner row, todo panel, and goal status
    used to own separate `setInterval` timers, so each tick could reconcile a
    different subtree and a blocked event loop made all of them fire at once.
  - Appending to the transcript now reuses the cached physical-row prefix
    instead of re-projecting every message. On a 2,000-message session this
    drops a viewport build from ~145ms to ~0.05ms, which is the difference
    between a smooth tail and a visibly stalling frame.
  - The incremental renderer honors terminal backpressure: when
    `stream.write()` returns `false`, intermediate frames are coalesced and
    only the newest frame repaints on `drain` instead of queueing without
    bound behind a slow terminal. Static transcript bursts use an ordered,
    byte-bounded queue; overflow flushes the oldest burst to the stream in
    order rather than dropping transcript content.
  - Terminal resize events are trailing-debounced (120ms), so dragging the
    window no longer re-projects the whole transcript on every intermediate
    width.
  - Each message keeps up to two physical-row variants, so switching back
    to a previous width/thinking mode (the common A→B→A resize or toggle)
    reuses the warm projection instead of reflowing the transcript again.
  - `/search` reuses the App's physical-row cache instead of building a cold
    `MessageHeightCache`, and the activity row finds running tools from the
    bounded overlay map so restored or parallel turns still name what is
    running.
  - The 1 Hz goal status text is computed inside the status bar leaf instead
    of the session hook, so a long-running goal no longer re-renders the whole
    session tree once per second.
  - Checkpoint persistence is throttled to at most one full snapshot per
    second during a turn (the turn-final save still flushes immediately), so
    a tool-heavy turn no longer writes a 4MB transcript at every step.
  - Append-only session updates now write a `session_delta` (new messages plus
    metadata) instead of repeating the full transcript. The first write,
    history rewrites, and writes after another process changes the log still
    use a self-contained snapshot; compaction folds deltas into one snapshot.
  - Event-loop lag is sampled and reported alongside render stats
    (`MINI_AGENT_EVENT_LOOP_LAG_MS`, `MINI_AGENT_RENDER_STATS=1`), so the
    stall that precedes "window not responding" is measurable. Stalls above
    the threshold are also written (rate-limited) to
    `logs/tui-event-loop.log`, which survives a force-kill.
  - Sandboxed and directly-spawned command output is capped on a UTF-8
    boundary, so a byte-limited cap can no longer split a multi-byte
    character into a replacement glyph. Stdout and stderr keep separate
    budgets, so a stdout flood cannot starve the stderr error text, and each
    stream keeps both its head and tail with an explicit omission marker.
  - The incremental renderer has an explicit `dispose()`, called before the
    terminal restore, so a late `drain` or resize can no longer repaint the
    TUI over the shell.
- `/specdev` clarification now uses interactive answer cards: the planning
  model asks one `ask_user` question at a time with 2-5 choices, marks its
  suggestions as `★ Recommended` (pre-focused, Enter accepts), and keeps the
  `Other (type your own answer)` row for custom input. The spec capture stays
  alive across question turns, so the answer continues the same clarification
  and the eventual spec is saved without retyping the requirement.
- Uniform `@path` reference expansion at every user-typed prompt boundary
  (Claude Code `@file`/`@folder` / Gemini CLI at-mention convention). New
  `src/at-refs.ts` shared expander: files are inlined as `[File: …]` blocks,
  directories are listed as `[Directory: …]` entries, unreadable or
  workspace-escaping references stay literal so the `read` tool remains the
  fallback, and expansion is idempotent. Wired into the one-shot CLI prompt
  (including detached goal/subagent workers), TUI mid-turn steering
  (`/now`, Ctrl+Enter), the `/bg` task text, goal objectives (`/goal`,
  `--goal`), and the server message API; the TUI composer tokenizer was
  unified onto the same parser.
- Persistent thread goals (Codex-style), opt-in via `MINI_AGENT_GOALS=1`
  across CLI, TUI, and Web server:
  - One goal per session: objective, status (`active`, `paused`, `blocked`,
    `usage_limited`, `budget_limited`, `complete`), optional token budget,
    and accumulated token/time usage, persisted under
    `AGENT_DATA_DIR/goals/<session-id>.json`.
  - Model tools `get_goal`, `create_goal`, `update_goal`; the model may only
    move a goal to `complete`, `blocked`, or (at the user's explicit
    request) `paused`.
  - Automatic goal continuations: while the goal stays active the loop
    re-enters with bounded continuation turns and injects continuation
    steering (objective, budgets, completion and blocked audits). Objectives
    are always treated as untrusted user data.
  - Budget accounting: token usage is charged per assistant response; a
    budgeted goal flips to `budget_limited` at the budget and receives a
    wrap-up steering message instead of new substantive work.
  - TUI: `/goal` inspect/create/edit and `clear` / `pause` / `resume` /
    `complete` actions, a compact goal segment on the status bar, and
    `goal_updated` loop events streamed to the UI.
  - HTTP: `GET/PUT/DELETE /api/sessions/:id/goal` and a `goals` capability
    flag on `/api/config`; `goal_updated` events stream in NDJSON.
  - CLI: `--goal <objective> [--goal-token-budget N]`, `--goal clear`,
    `--goal pause|resume|complete`, and `--goal-status`.
- Requirement spec loop (`/specdev [<requirement>]`) across the TUI, built on
  the saved-plan store and `src/requirement/` pure helpers:
  - `/specdev <requirement>` runs a plan-mode clarification turn whose capture
    is tagged `kind: "spec"`; a turn that only asks clarifying questions (no
    `## 验收标准` section) saves nothing and says what a spec still needs.
  - Bare `/specdev` always asks which coder subagent model to use before any
    spec or approval check, with options
    for saved profiles, a newly configured model, the already bound coder, or
    cancellation. It executes only after approval and refuses to run without a
    coder model — the executor never falls back to the planning model.
    `/specdev-model <provider/model> [base-url] [api-key]` collects the Base
    URL, API key and thinking level in the TUI, binds the result to the `coder`
    role without switching the planning model, and resumes the confirmed run.
    Coder rounds run under
    `bypass`, read-only reviewer rounds under `plan`, and the previous
    permission mode is restored in a `finally` on every exit path.
  - Default `maxRounds = 2`; a failing round retries with only the unmet
    criteria and a gap continuation never starts a round beyond that budget.
    The per-criterion PASS/FAIL verdict (with reviewer evidence) is appended to
    the main session history as a model-visible event; gap reports list only
    failing criteria, unparseable or incomplete verdicts count as failing, and
    cancelled runs retain no stale verdict.
  - Progress is persisted on the plan document (`requirement.phase`: running,
    done, gap-report, cancelled, needs-coder-model) and shown by `/plan-show`;
    bare `/specdev` resumes from a gap report with one coder round against only
    the unmet criteria plus one read-only review. A missing coder model records
    `needs-coder-model` without destroying the gap-report continuation.

### Fixed

- Plan-mode shell policy now rejects write and execute options on safe-listed
  utilities and Git commands (`sort`, `uniq`, `file`, `diff`, `rg`, `git
  branch`, `git tag`, and `git diff`), including clustered short options,
  abbreviated long options, and operands after `--`.
- Background goal workers re-arm steering when they resume without rewriting
  the persisted completion criteria, verification report, usage, or task
  links.
- MCP-backed web search reuses the entry point's connected MCP runtime and
  authorization gate instead of creating a separate connection, and skill
  entry and permission-boundary checks were hardened.
- TUI activity row: `validate_workspace` now completes like every other tool.
  Its dedicated status wording previously returned before updating the tool
  record, so the card stayed `running`, `activeToolId` was never cleared, and
  the row kept showing `Running validate_workspace…` with an ever-growing
  elapsed time (for example `102m 55s`) after validation had finished.
- `/specdev` clarification now guarantees the card contract even when the
  planning model ignores the prompt: the card heading and recommended option
  are normalized for spec questions, and one prose clarification response is
  re-prompted once to emit the same question through `ask_user` instead of
  falling back to a plain numbered list.
- TUI supervisor: the packaged bin (`dist/tui-supervisor.js`) resolved its
  child entry with `dir.includes("/dist/")`, which never matches a directory
  that *is* `.../dist`. Every `mini-agent-loop` launch therefore spawned the
  non-existent `dist/ink-main.tsx` (MODULE_NOT_FOUND) and, when it did start,
  forced the tsx loader onto an already-bundled entry. Entry resolution is now
  extension-based (`needsTsxLoader`), so the bundle starts directly.

### Performance

- TUI long sessions: checkpoints no longer re-read and `JSON.parse` the whole
  append-only `events.jsonl` (which holds up to 20 full transcript snapshots)
  just to learn the session's `createdAt`/workspace. A size+mtime fingerprint
  cache answers the write path instead, so checkpoint cost no longer grows
  quadratically with conversation length. Snapshot byte-trimming also reuses
  cached per-message sizes instead of re-stringifying the full history on
  every pass.
- Sandboxed commands (`bash` under the node/docker runner) cap captured
  stdout/stderr at 100 KiB and report truncation, so a long build that streams
  logs cannot grow the TUI heap until the terminal front end stops responding.
- TUI long sessions: the 240 ms activity-row refresh no longer falls back to
  scanning the entire transcript when the indexed `toolById` map is present,
  and state pruning uses an O(1) fast path instead of rebuilding every
  tool/subagent index on each message event. The goal status ticker now
  updates only when its rendered elapsed text changes, so a goal running for
  minutes no longer re-renders the session every second.
- TUI startup: the cursor probe (DSR `CSI 6 n`) is now issued from
  `early-cursor-probe.ts`, evaluated before the rest of the UI module graph, so
  its wait overlaps module loading, MCP handshake and the other startup tasks
  instead of adding to the first-frame path. On terminals that never answer
  DSR, `npm run tui` reaches its first frame in ~1.22 s instead of ~1.46 s.
  The wait is tunable with `MINI_AGENT_CURSOR_PROBE_MS` (`0` disables it).
- TUI (document layout, the default): streaming assistant projection is now
  incremental. Each 80 ms delta flush projects only the newly settled lines
  plus the growing tail; the settled prefix is cached per width/thinking mode
  via `MessageHeightCache.getStreamingAssistantRows`. A 15.7k-char
  code-heavy response drops from ~1.06 ms to ~0.05 ms of projection work
  per flush (~20x) — see `scripts/bench-streaming-projection.ts`.
- `highlightCodeLine` is a linear single-pass scan (the previous version
  took `line.slice(i)` per character and ran token regexes against that
  suffix — O(line²)). Token boundaries are unchanged.
- `parseMarkdownLines` no longer treats the trailing split artifact of a
  source ending in `"\n"` as a line (a spurious empty `▌` code row
  appeared at the end of streaming messages while a fence was open).
- Terminal width caches evict their oldest half on overflow instead of
  clearing wholesale, removing periodic re-measure hitches in long sessions.
- TUI startup: MCP runtime, sandbox spawn, bg-task suite and
  system-prompt load now run in parallel instead of serializing on the
  first-frame path.

## [0.2.3] - 2026-09-28

### Changed

- Restored the Claude Code-style Ink/React TUI as the single terminal entrypoint.
  `npm run tui` and both packaged TUI bin commands now run the same Ink app;
  removed the pi-tui/ANSI router, extra terminal executable, and direct
  `pi-tui` dependency. The web-access integration may still install pi-tui
  transitively, but the TUI does not load it.
- Provider model catalogs (`src/pi-ai/providers/*.models.ts`,
  `src/pi-ai/models.generated.ts`) are now generated by
  `scripts/generate-models.ts` from JSON data assets in
  `src/pi-ai/providers/data/`; edit the JSON and run `npm run generate-models`.
- `createAgentServer` route domains extracted into `src/server/routes/*`,
  reducing `src/server.ts` from 2862 to ~2091 lines with no behavior change.
- Removed unused direct `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`,
  `@earendil-works/pi-coding-agent`, and `@earendil-works/pi-tui` dependencies;
  the vendored provider layer and the Ink TUI remain.
- Reframed the public project and package metadata as an extensible AI agent
  runtime instead of an educational loop; retained the old phase report as
  historical context.
- Unified CLI, server, and terminal session persistence behind the same
  workspace-scoped session manager and atomic upsert path.
- The Ink terminal renders the status row, `/help`, command palette, model
  picker, markdown, spinner, and permission card from reusable presentation
  modules (`status-line.ts`, `slash-commands.ts`, `markdown-lines.ts`,
  `loading.ts`, `welcome-panel.ts`).
- TUI notices, status strings, and model-facing prompts are English at the
  source; `noticeTitle` / `noticeText` / `statusLabel` remain only as a
  compatibility layer for sessions persisted with Chinese text.
- The Ink client draws tool calls as compact Claude-style rows
  (`✓ Name(args)` plus a nested `⎿` result gutter).
- Fenced code renders behind a `▌` gutter instead of literal ``` markers, and
  Markdown tables are column-aligned with the delimiter row drawn as a rule.
- `/help` adapts to the terminal width and lists each command once: aliases
  (`/todo`, `/skill`, `/exit`) stay valid but are no longer advertised twice.
- `AGENTS.md` documents the Ink client as the default TUI, matching
  `package.json` and `README.md`.
- Picker overlays (command, file, model, session, history, profile) share one
  windowing policy in `picker-window.ts`: the same page sizes, the same
  tail-anchored scroll, and the same heading, `Showing 1-6 / 20` footer, and
  hint text in the Ink client.

### Added

- Model catalog entry for `xai/grok-4.7`, using the same xAI endpoint and metadata shape as `grok-4.6`.
- `.github/workflows/ci.yml`: typecheck, tests, model-catalog drift check, and
  build on every pull request.
- `npm run generate-models` and `npm run generate-models:check`.
- `docs/architecture.md`, `docs/security-model.md` (permission matrix, sandbox
  defaults, egress), `docs/project-analysis.md`, and `src/pi-ai/README.md`
  documenting the vendored provider boundary.
- `src/tui/inspect.ts` with `parseInspectArgs` / `openInspectorFromArgs`,
  including `--inspect-brk` break-on-start support.
- Per-model LLM timeout overrides: model catalog entries (`MINI_AGENT_MODELS`
  or built-in), persisted profiles, and `switchLlmModel` can carry
  `timeoutMs` / `firstResponseTimeoutMs` / `streamIdleTimeoutMs`; resolution is
  explicit config → model catalog → env var → default, and `/model` switching
  adopts the target model's catalog timeouts
- `src/tui/status-line.ts`: status-row segments, decimal context
  formatting, and idle-status dedupe used by the Ink client.
- `src/tui/slash-commands.ts`: the single slash-command catalog, the `/help`
  body, and unknown-command detection.
- `src/tui/picker-window.ts`: shared picker page sizes, scroll windowing,
  clipped-range text, headings, hints, and the model/profile/session row text.
- `test/tui-ink-app.test.ts`: Ink UI integration tests for the welcome frame,
  command routing, model picker, and `/init --print`.

### Fixed

- OpenAI-compatible catalog streams that close without `finish_reason` now complete when text/tool JSON is intact, and retry as `StreamTruncatedError` when the payload is empty or tool-call arguments are truncated — so gateways that omit the field no longer surface `✗ Stream ended without finish_reason`.
- Claude/Anthropic thinking blocks, signatures, and reasoning-token usage now
  round-trip through the LLM wire format, session snapshots, and context-budget
  estimates so multi-turn continuity survives compaction and resume.
- Unknown Anthropic stop reasons no longer kill the stream; they map to a
  non-fatal stop with a diagnostic message.
- Custom `MINI_AGENT_MODELS` entries can declare `anthropic-messages` plus
  `thinkingLevelMap` / `compat` instead of being forced onto OpenAI Completions.
- Built-in Claude on a custom 中转站 / `MINI_AGENT_RELAY` now uses OpenAI
  Chat Completions by default. Official `api.anthropic.com` and URLs that look
  like Anthropic Messages stay on `/v1/messages`; `--protocol anthropic`
  forces Messages on a generic gateway.
- Bash and sandbox runners now honor abort signals, kill descendant process
  groups on timeout/cancel, and report timeouts independently of exit code.
- Concurrent permission/subagent operations compose abort signals with
  `AbortSignal.any()` so a shared parent signal does not accumulate listeners.
- Model setup no longer pre-fills Base URL / API key into the prompt; catalog
  and existing values stay as fallbacks so a pasted replacement is not appended.
- `tsc --noEmit` passes: the Bedrock custom-header middleware is typed against
  the client's own service types.
- Restored bare-word file completion in `extractFileAcTrigger`.
- `test/tui-inspect.test.ts` no longer imports a missing module.
- Notice bodies are never blanked: untranslated legacy lines pass through
  instead of being dropped by the translation fallback.
- The status row no longer repeats the permission mode or a stale
  "Thinking…" after `Shift+Tab` / `Ctrl+R`, and it fits narrow terminals
  instead of wrapping the prompt off-screen.
- Context windows use decimal units (`128000` → `128k`, previously `125K`).
- An unknown `/command` reports `Unknown command` instead of spending a model
  turn on a typo; prompts that start with an absolute path still submit.
- One spinner row per turn: the duplicate loading row is gone, the Todo tip
  folds into it, and it stays hidden while the Todo panel names the same step.
- The permission card matches the Ink six-row layout and no longer names
  another product; subagent rows dropped the doubled `└─ ⎿` marker;
  collapsed-row hints pluralize; welcome-panel cells keep their border
  padding; `truncateTerminalPath` truncates on segment boundaries.
- `TUI_BRAND_VERSION` tracks `package.json` (0.1.1) and a test fails when the
  two drift apart.
- Clearing a permission request reports `Running <tool>…` instead of
  repeating "Waiting for permission".
- `/todo` advertised itself with the `/tasks` usage string, so the palette
  showed the same row twice.
- `Ctrl+R` on a model without reasoning levels reported `Thinking level: off`,
  which read as a change; it now says the model has no levels to cycle, and the
  idle status row no longer suppresses that message as activity.
- The Ink history picker is bounded so it cannot push the prompt beyond the
  last terminal row.
- The model picker owns its query: the prompt shows `Search models`, the
  heading reads `Models <query>`, and Enter on a typed reference switches the
  model instead of submitting it as an Agent prompt.
- Empty-prompt hints are resolved by `promptPlaceholder` and displayed by
  Ink's `PromptInput` without adding prompt rows.

## [0.1.0] - 2026-08-15

### Added

- Workspace skill discovery (`skills/`, `.grok/skills/`, `.claude/skills/`, plus user-level skill dirs) and `MINI_AGENT_SKILLS` activation for CLI, TUI, and Web
- Progressive official-skill loading: catalog metadata first, full `SKILL.md` plus scripts/references only after activation
- TUI `/skill` command and session skill APIs
- Model catalog entries for `xai/grok-4.6`, `google/gemini-3.6-flash`, and `google/gemini-3.7-flash` (plus matching `google-vertex` Flash ids)
- Core agent loop implementation with OpenAI-compatible API support
- Tool system with argument validation and error handling
- Multi-provider model support (OpenAI, DeepSeek, Gemini, Anthropic, etc.)
- Claude-style Hermes response format parsing
- Streaming support with delta-based output
- Context compaction for long conversations
- Image and vision analysis support
- Document attachment handling (PDF, DOCX)
- MCP (Model Context Protocol) tool integration
- Permission mode system (plan/auto/manual/bypass)
- Subagent tool with nested execution support
- Web access tools (search, fetch, source check)
- Git workflow tools (status, diff, branch isolation)
- TUI with Ink.js for terminal interface
- HTTP server with NDJSON streaming
- DeepWiki integration for semantic documentation
- Model selection with fuzzy search
- Relay support for key rotation and load balancing
- Retry strategy with exponential backoff

### Changed

- Migrated from legacy Pi tools to custom implementations
- Unified response contract with typed errors
- Improved error messages and debugging output

### Fixed

- Context overflow handling with automatic compaction
- Tool argument parsing edge cases
- Stream timeout detection
