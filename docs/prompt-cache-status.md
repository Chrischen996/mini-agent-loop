# Prompt Cache Status

Date checked: 2026-12-11

This note records what the current mini-agent code actually does for prompt
caching. It is a status check, not an implementation plan. The older proposal
in `docs/cache-design.md` describes possible future work and should not be read
as the current runtime behavior.

## Summary

Prompt caching is already wired through the provider adapters, but it is not
uniformly enabled for every model.

| Route | Default behavior | What is sent |
|---|---|---|
| Anthropic Messages | Short cache is on when `cacheRetention` is unset | `cache_control: { type: "ephemeral" }` |
| OpenAI Responses | A cache key is sent unless retention is `none` | `prompt_cache_key`, plus `prompt_cache_retention: "24h"` only for long retention |
| OpenAI Completions on `api.openai.com` | A cache key is sent unless retention is `none` | `prompt_cache_key` |
| OpenAI-compatible gateways such as OrcaRouter and TokenRouter | No explicit cache key by default | Nothing, unless long retention and provider compatibility flags both opt in |

The practical result is:

- Anthropic sessions can already reuse a stable prefix during continuous work.
- Official OpenAI routes can send a session cache key.
- The current OrcaRouter and TokenRouter model registrations do not opt into
  explicit prompt caching.
- A cache field in a request does not prove the upstream provider stored or
  discounted anything. The provider's usage fields are the proof.

## Configuration

`src/llm/config.ts` reads:

- `MINI_AGENT_CACHE_RETENTION=none|short|long`
- `MINI_AGENT_SESSION_ID=<session id>`

`parseCacheRetention()` returns `undefined` for any other value. The provider
adapters then resolve an unset value to `short`, except where an adapter also
checks `PI_CACHE_RETENTION=long`.

The CLI, TUI, and server pass the persistence session id into the LLM config.
That id is what OpenAI-style adapters use as `prompt_cache_key` after clamping
it to 64 characters.

## Anthropic

`src/pi-ai/api/anthropic-messages.ts` resolves unset retention to `short`.
Short retention creates an ephemeral cache control block. Long retention adds
`ttl: "1h"` only when the model compatibility flag allows it.

The cache marker is attached to:

- the system prompt block
- the last immediate tool definition
- the last eligible user content block, which may be text, an image, or a tool
  result

Deferred tools are intentionally left unmarked. This keeps the cached tool
prefix limited to the immediate tool list.

Anthropic usage is read from `cache_read_input_tokens` and
`cache_creation_input_tokens`.

## OpenAI-style APIs

`src/pi-ai/api/openai-responses.ts` sends `prompt_cache_key` whenever retention
is not `none`. It sends `prompt_cache_retention: "24h"` only for long retention
on a compatible model. `store` remains `false`.

`src/pi-ai/api/openai-completions.ts` is stricter. It sends
`prompt_cache_key` when either:

- the model base URL contains `api.openai.com` and retention is not `none`, or
- retention is `long` and `supportsLongCacheRetention` is enabled.

It can also attach Anthropic-style `cache_control`, but only when the model
compatibility object sets `cacheControlFormat: "anthropic"`.

The current OrcaRouter models in `src/orcarouter-models.ts` and the TokenRouter
model in `src/tokenrouter-models.ts` use `openai-completions` and do not set
`cacheControlFormat` or `supportsLongCacheRetention`. Their default requests
therefore do not carry an explicit prompt-cache key. Their registered
`cacheRead` and `cacheWrite` prices are also `0`, so this repository cannot
calculate a real saving for those routes.

## Usage reporting

Usage parsing in `src/llm/chat.ts` recognizes:

- `prompt_tokens_details.cached_tokens`
- `prompt_cache_hit_tokens`
- `prompt_tokens_details.cache_write_tokens`

The Ink status line in `src/tui/status-line.ts` shows a cache percentage when
both `cacheReadTokens` and `promptTokens` are present. The CLI prints
`cacheRead` on subagent completion when that field is present.

## What a real session can save

The stable prefix is approximately:

- system prompt: about 2K-4K tokens
- immediate tool schemas: commonly about 6K-10K tokens
- repository instructions and memory, when present

For a 30-turn Anthropic session with a roughly 10K-token stable prefix, about
300K prefix tokens are sent across the session. If the cache remains valid,
about 290K of those prefix tokens can be reads rather than fresh input. At a
typical Anthropic cache-read multiplier near 0.1x, that is a large reduction,
but it is a ceiling for continuous work, not a guaranteed saving.

The same arithmetic must not be copied to OrcaRouter or TokenRouter. Their
current registrations neither opt into the request fields nor define non-zero
cache prices.

## Invalidation and limits

These events reduce or remove the expected benefit:

- more than five minutes of idle time on short retention
- permission-mode or phase changes that rewrite the system prompt
- tool list changes, including MCP or skill tools appearing and disappearing
- model, provider, or thinking-mode changes
- compaction replacing older conversation messages with a summary
- a missing or unstable session id on OpenAI-style routes
- provider-side cache eviction, routing changes, or unsupported parameters

Compaction does preserve the non-summary system message, so the system portion
of the prefix is more stable than the conversation portion. It does not make
the whole request prefix immutable.

Subagents do not share the parent conversation cache. Each subagent has its own
prompt, tool list, model, and session. A subagent can still benefit from caching
inside its own multi-turn run.

There is also a protocol cap to watch: Anthropic accepts only a small number of
cache-control breakpoints. The current placement uses the system prompt, the
last tool, and the latest user block, which is intentional.

## How to verify

Use a provider that reports cache usage, preferably Anthropic or official
OpenAI, and keep the same session active.

1. Run two or more turns within five minutes without changing mode, model, or
   tools.
2. Check the TUI status line for `Cache <percent>` or the CLI subagent
   `cacheRead` field.
3. Compare `cacheReadTokens` with total prompt tokens. A useful hit is visible
   as cache reads covering most of the stable prefix, not merely a non-zero
   value.
4. Change the permission mode or tool set and confirm that the next turn writes
   cache again or reports a lower hit rate.

For OrcaRouter or TokenRouter, do not enable the local flags until the upstream
documents the exact field it honors. A locally added `prompt_cache_key` or
`cache_control` is only useful when the upstream both accepts it and reports
cache reads or cache writes in usage.

## Recommended next checks

1. Confirm the upstream cache contract for each OpenAI-compatible gateway.
2. Add provider compatibility flags only for gateways that document support.
3. Record a real session's `cacheReadTokens`, `cacheWriteTokens`, and prompt
   tokens before quoting a saving.
4. Keep `docs/cache-design.md` as a proposal; update this file when runtime
   behavior changes.
