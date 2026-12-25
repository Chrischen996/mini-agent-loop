# Build an Agent with mini-agent-loop

The package exposes a supported SDK entry point for embedding the agent loop,
selecting built-in tools, configuring a model, adding subagents, or mounting the
HTTP server. Import from the package root instead of depending on internal
`src/` paths.

## Run a coding agent

Install the package and set the selected provider's API key in the environment.
This example uses the package's model configuration loader and built-in coding
tools:

```typescript
import {
  createDefaultTools,
  loadLlmConfigFromEnv,
  runAgentLoop,
} from "@krischen99999/mini-agent-loop";

const llm = loadLlmConfigFromEnv();
const tools = createDefaultTools(process.cwd(), {
  tools: ["read", "bash", "edit", "write"],
});

const messages = await runAgentLoop("Add rate limiting to the API", {
  llm,
  tools,
  autoValidate: true,
  // Write access is an explicit choice for an embedded coding agent.
  permissionMode: "bypass",
});

const answer = [...messages].reverse().find((message) => message.role === "assistant");
console.log(answer?.content ?? "");
```

`runAgentLoop` returns the complete agent history. The SDK enforces `plan` mode
by default, so tools that write, run processes, or otherwise exceed the
read-only policy return an error result without executing. Set
`permissionMode: "bypass"` only when the embedding application intends to allow
the supplied tools to execute. This policy also covers automatic validation
and checkpoint tools created by the loop.

Hosts that already own tool authorization can pass `authorizeTool` or a
`permissionTurn`; the loop preserves that permission boundary. `ask` mode
requires one of those host-provided contexts, since a headless SDK call cannot
display an interactive approval request. There is no `maxTurns` hard stop:
runs finish when the model returns a final answer, no pending tool work or
input remains, a hook stops the run, the caller cancels/interrupts, an error
occurs, or a configured budget is exhausted. `autoValidate` runs the configured
validation after successful write-like tool calls.

## Configure a model directly

Use `makeLlmConfig` when the host application owns provider configuration:

```typescript
import { makeLlmConfig } from "@krischen99999/mini-agent-loop";

const llm = makeLlmConfig({
  apiKey: process.env.OPENAI_API_KEY ?? "",
  baseUrl: process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
  model: process.env.OPENAI_MODEL ?? "gpt-4o-mini",
});
```

For a custom request implementation, provide `chat` in the loop options. Its
type is exported as `ChatFn` and receives the LLM configuration, message
history, and active tools.

## Add subagent delegation

The parent model dynamically spawns subagents with a chosen `task_name` and
`message`. There are no fixed specialist profiles or preset profile enums; the
child inherits the parent's model and tool set by default and has no turn-count
cap:

```typescript
import {
  createSubagentTool,
  createDefaultTools,
  loadLlmConfigFromEnv,
  runAgentLoop,
} from "@krischen99999/mini-agent-loop";

const llm = loadLlmConfigFromEnv();
const tools = createDefaultTools(process.cwd(), {
  tools: ["read", "bash", "edit", "write"],
});
const delegate = createSubagentTool({
  parentLlm: llm,
  parentTools: tools,
  maxDepth: 2,
});

const messages = await runAgentLoop("Refactor the authentication module", {
  llm,
  tools: [...tools, delegate],
  permissionMode: "bypass",
});
```

A model-facing spawn call looks like:

```json
{
  "task_name": "trace_auth",
  "message": "Trace the authentication flow and report its entry points."
}
```

`createSubagentTool` registers the canonical `spawn_agent` tool name. The
legacy `subagent` name is accepted as a dispatch alias, so existing persisted
transcripts and host integrations keep working without exposing two tools to
the model.

`task_name` is required and must match `^[a-z0-9_]+$`; `root`, `.`, and `..`
are reserved. The canonical `agentPath` is derived from the parent path, for
example `/root/trace_auth`. `message` is required for model calls (`task`
remains accepted as a host-side compatibility alias). `agent_type` is optional
and only selects a host/role configuration layer rather than a fixed
specialist. `fork_turns` defaults to `all` (inherit available parent history)
and also accepts `none`. Hosts can override tools or model per call, and child
runs end by the same final-answer, input/hook stop, cancellation, error, or
budget rules as the parent.

## Embed the HTTP server

`createAgentServer` returns an Express app that can be mounted in an existing
Node service:

```typescript
import { createAgentServer, loadLlmConfigFromEnv } from "@krischen99999/mini-agent-loop";

const app = createAgentServer({
  llm: loadLlmConfigFromEnv(),
  workspace: process.cwd(),
  dataDir: ".mini-agent-data",
});

app.listen(3001);
```

`AgentServerOptions` and the persisted `Session` type are available from the
same package entry. See [HTTP Server](../README.md#http-server) and
[`docs/web-run-policy.md`](web-run-policy.md) for the route and execution-policy
details.

## Public API

The package root exports the loop functions and their option/history types,
permission manager and permission contracts, tool factories and types, LLM
configuration helpers, dynamic subagent factories and task types, background
subagent task registry/lifecycle APIs, and the HTTP server factory. Package
consumers can rely on these exports without importing implementation files
under `src/`.
