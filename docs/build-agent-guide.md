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
  maxTurns: 20,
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
display an interactive approval request. `maxTurns` provides a hard stop, while
`autoValidate` runs the configured validation after successful write-like tool
calls.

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

Subagents reuse the parent's model and tool set. Profiles limit which tools a
child may use and how many turns it can run:

```typescript
import {
  coderProfile,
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
  profiles: [coderProfile],
  maxDepth: 2,
});

const messages = await runAgentLoop("Refactor the authentication module", {
  llm,
  tools: [...tools, delegate],
  maxTurns: 20,
  permissionMode: "bypass",
});
```

The package also exports `researcherProfile`, `webResearcherProfile`, and
`reviewerProfile`. Create a custom `SubagentProfile` to define a specialized
role, prompt, allowed tools, and turn limit.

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
configuration helpers, subagent factories and profiles, background subagent
task registry/lifecycle APIs, and the HTTP server factory. Package consumers
can rely on these exports without importing implementation files under `src/`.
