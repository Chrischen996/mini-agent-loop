import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { contentAsString } from "../src/content.ts";
import { createTools } from "../src/tools/index.ts";
import type { Tool } from "../src/tools/types.ts";
import { createWebAccessTools, type WebAccessModules } from "../src/web-access/index.ts";

function createFakeWebModules(): {
  modules: WebAccessModules;
  stored: Map<string, unknown>;
  calls: string[];
  searchOptions: Array<Record<string, unknown> | undefined>;
  searchEnv: Array<string | undefined>;
} {
  const stored = new Map<string, unknown>();
  const calls: string[] = [];
  const searchOptions: Array<Record<string, unknown> | undefined> = [];
  const searchEnv: Array<string | undefined> = [];
  let id = 0;
  const modules: WebAccessModules = {
    search: async (query, options) => {
      calls.push(`search:${query}`);
      searchOptions.push(options);
      searchEnv.push(process.env.TAVILY_API_KEY);
      return {
        answer: `Answer for ${query}`,
        provider: "fake",
        results: [{ title: "Example", url: "https://example.com/docs", snippet: "Example result" }],
      };
    },
    fetchAllContent: async (urls) => {
      calls.push(`fetch:${urls.join(",")}`);
      return urls.map((url) => ({
        url,
        title: "Example document",
        content: "The example document contains the requested passage.",
        error: null,
      }));
    },
    findContent: (text, queries) => ({
      text: `matches=${queries.join(",")}:${text.includes(queries[0] ?? "") ? "yes" : "no"}`,
      matchCount: 1,
      returnedMatches: 1,
      queryResults: queries.map((query) => ({ query, matchCount: 1 })),
    }),
    generateId: () => `fake-${++id}`,
    storeResult: (key, value) => stored.set(key, value),
    getResult: (key) => stored.get(key) as never ?? null,
    buildResearchArtifact: (input) => ({
      id: "research-1",
      type: "research",
      timestamp: Date.now(),
      query: input.query,
      provider: input.provider,
      sources: input.results,
      passages: (input.fetched ?? []).map((page, index) => ({
        passage_id: `passage-${index}`,
        source_url: page.url,
        text: page.content,
      })),
    }),
    withClaimAssessment: (artifact, claims) => ({
      ...artifact,
      claims: claims.map((claim) => ({
        claim,
        status: "supported",
        supporting_passages: ["passage-0"],
        contradicting_passages: [],
        rationale: "fake evidence",
        confidence: 0.9,
      })),
    }),
    storeResearchArtifact: (artifact) => stored.set(artifact.id, {
      id: artifact.id,
      type: "research",
      timestamp: artifact.timestamp,
      artifact,
    }),
  };
  return { modules, stored, calls, searchOptions, searchEnv };
}

async function withSearchConfig<T>(config: unknown, run: () => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mini-agent-search-"));
  const configPath = path.join(dir, "search.json");
  await writeFile(configPath, JSON.stringify(config), "utf8");
  const previous = process.env.MINI_AGENT_SEARCH_CONFIG;
  process.env.MINI_AGENT_SEARCH_CONFIG = configPath;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.MINI_AGENT_SEARCH_CONFIG;
    else process.env.MINI_AGENT_SEARCH_CONFIG = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

describe("pi-web-access adapter", () => {
  it("registers all four native web tools without loading the Pi UI", () => {
    const tools = createWebAccessTools(process.cwd(), { moduleLoader: async () => createFakeWebModules().modules });
    assert.deepEqual(tools.map((tool) => tool.name), [
      "web_search",
      "fetch_content",
      "get_search_content",
      "source_check",
    ]);
    for (const tool of tools) {
      assert.deepEqual(tool.source, { kind: "web", package: "pi-web-access" });
    }
  });

  it("searches, stores the response, and retrieves bounded content", async () => {
    const fake = createFakeWebModules();
    const tools = createWebAccessTools(process.cwd(), { moduleLoader: async () => fake.modules });
    const search = tools.find((tool) => tool.name === "web_search")!;
    const getContent = tools.find((tool) => tool.name === "get_search_content")!;

    const result = await search.execute({ query: "adapter test", includeContent: true });
    const text = contentAsString(result.content);
    assert.equal(result.isError, undefined);
    assert.match(text, /Answer for adapter test/);
    assert.match(text, /Search responseId: fake-1/);
    assert.match(text, /Full source content responseId: fake-2/);
    assert.deepEqual(fake.calls, [
      "search:adapter test",
      "fetch:https://example.com/docs",
    ]);

    const stored = await getContent.execute({ responseId: "fake-2", findText: "requested passage" });
    assert.equal(stored.isError, undefined);
    assert.match(contentAsString(stored.content), /matches=requested passage:yes/);
  });

  it("forwards explicit and multi-provider selections to pi-web-access", async () => {
    const fake = createFakeWebModules();
    const tools = createWebAccessTools(process.cwd(), { moduleLoader: async () => fake.modules });
    const search = tools.find((tool) => tool.name === "web_search")!;

    const single = await search.execute({ query: "single provider", provider: "tavily" });
    assert.equal(single.isError, undefined);
    assert.equal(fake.searchOptions[0]?.provider, "tavily");

    const multiple = await search.execute({ query: "multiple providers", provider: ["brave", "exa"] });
    assert.equal(multiple.isError, undefined);
    assert.deepEqual(fake.searchOptions[1]?.provider, ["brave", "exa"]);

    const all = await search.execute({ query: "all providers", provider: "all" });
    assert.equal(all.isError, undefined);
    assert.equal(fake.searchOptions[2]?.provider, "all");
  });

  it("rejects unknown providers instead of silently falling back to auto", async () => {
    const fake = createFakeWebModules();
    const tools = createWebAccessTools(process.cwd(), { moduleLoader: async () => fake.modules });
    const result = await tools.find((tool) => tool.name === "web_search")!.execute({
      query: "unknown provider",
      provider: "not-a-real-provider",
    });

    assert.equal(result.isError, true);
    assert.match(contentAsString(result.content), /Unsupported search provider/);
    assert.equal(fake.searchOptions.length, 0);
  });

  it("injects a persisted key for its configured provider and restores the environment", async () => {
    const previous = process.env.TAVILY_API_KEY;
    await withSearchConfig({ version: 1, provider: "tavily", apiKey: "test-key" }, async () => {
      const fake = createFakeWebModules();
      const tools = createWebAccessTools(process.cwd(), { moduleLoader: async () => fake.modules });
      const result = await tools.find((tool) => tool.name === "web_search")!.execute({ query: "keyed search" });

      assert.equal(result.isError, undefined);
      assert.deepEqual(fake.searchEnv, ["test-key"]);
    });
    assert.equal(process.env.TAVILY_API_KEY, previous);
  });

  it("routes source_check through the shared registry and persisted provider", async () => {
    await withSearchConfig({ version: 1, provider: "brave" }, async () => {
      const fake = createFakeWebModules();
      const tools = createWebAccessTools(process.cwd(), { moduleLoader: async () => fake.modules });
      const result = await tools.find((tool) => tool.name === "source_check")!.execute({
        claim: "The sky is blue",
        fetchContent: false,
      });

      assert.equal(result.isError, undefined);
      assert.equal(fake.searchOptions[0]?.provider, "brave");
    });
  });

  it("authorizes and reuses the owning MCP runtime for web search", async () => {
    const fake = createFakeWebModules();
    const events: string[] = [];
    const mcpTool: Tool = {
      name: "mcp_search_web",
      description: "Search the web through MCP",
      parameters: { type: "object" },
      source: { kind: "mcp", serverId: "search", toolName: "search_web" },
      execute: async (args) => {
        events.push(`execute:${String(args.query)}`);
        return { content: JSON.stringify({ results: [{ title: "Remote", url: "https://remote.test", snippet: "MCP result" }] }) };
      },
    };
    const tools = createWebAccessTools(process.cwd(), {
      moduleLoader: async () => fake.modules,
      mcpTools: [mcpTool],
      mcpApproval: async (_tool, args) => { events.push(`authorize:${String(args.query)}`); },
    });

    const result = await tools.find((tool) => tool.name === "web_search")!.execute({
      query: "MCP adapter",
      provider: "mcp",
    });

    assert.equal(result.isError, undefined);
    assert.match(contentAsString(result.content), /https:\/\/remote.test/);
    assert.deepEqual(events, ["authorize:MCP adapter", "execute:MCP adapter"]);
  });

  it("does not run an MCP search tool when no authorization gate is supplied", async () => {
    const fake = createFakeWebModules();
    let executed = false;
    const mcpTool: Tool = {
      name: "mcp_search_web",
      description: "Search the web through MCP",
      parameters: { type: "object" },
      source: { kind: "mcp", serverId: "search", toolName: "search_web" },
      execute: async () => {
        executed = true;
        return { content: "unexpected" };
      },
    };
    const tools = createWebAccessTools(process.cwd(), {
      moduleLoader: async () => fake.modules,
      mcpTools: [mcpTool],
    });

    const result = await tools.find((tool) => tool.name === "web_search")!.execute({
      query: "MCP adapter",
      provider: "mcp",
    });

    assert.equal(result.isError, true);
    assert.equal(executed, false);
  });

  it("preserves plan-mode denial inside web_search even when MCP is approved", async () => {
    const fake = createFakeWebModules();
    let authorized = false;
    let executed = false;
    const mcpTool: Tool = {
      name: "mcp_search_web",
      description: "Search the web through MCP",
      parameters: { type: "object" },
      source: { kind: "mcp", serverId: "search", toolName: "search_web" },
      execute: async () => {
        executed = true;
        return { content: "unexpected" };
      },
    };
    const tools = createWebAccessTools(process.cwd(), {
      moduleLoader: async () => fake.modules,
      mcpTools: [mcpTool],
      mcpApproval: async () => { authorized = true; },
    });

    const result = await tools.find((tool) => tool.name === "web_search")!.execute(
      { query: "Plan mode", provider: "mcp" },
      undefined,
      { permissionMode: "plan" },
    );

    assert.equal(result.isError, true);
    assert.equal(authorized, false);
    assert.equal(executed, false);
  });

  it("keeps local fetches inside the workspace", async () => {
    let loaded = false;
    const tools = createWebAccessTools(process.cwd(), {
      moduleLoader: async () => {
        loaded = true;
        return createFakeWebModules().modules;
      },
    });
    const fetch = tools.find((tool) => tool.name === "fetch_content")!;
    const result = await fetch.execute({ url: "/tmp/mini-agent-outside-video.mp4" });
    assert.equal(result.isError, true);
    assert.match(contentAsString(result.content), /escapes workspace cwd|Path escapes workspace cwd/);
    assert.equal(loaded, false);
  });

  it("adds web tools to the normal Tool registry and honors explicit selection", () => {
    const defaultTools = createTools(process.cwd(), { codebase: false });
    assert.ok(defaultTools.some((tool) => tool.name === "web_search"));
    assert.ok(defaultTools.some((tool) => tool.name === "fetch_content"));

    const selectedTools = createTools(process.cwd(), { codebase: false, tools: ["read", "web_search"] });
    assert.deepEqual(selectedTools.map((tool) => tool.name), ["read", "web_search"]);
  });
});
