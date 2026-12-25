import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clearSearchProviderCache,
  createMcpSearchProvider,
  searchWithFallback,
  setBuiltinSearchProvider,
} from "../src/web-access/search-providers.ts";
import type { Tool } from "../src/tools/types.ts";
import { createRecordingFetch, jsonResponse, withMockFetch } from "./helpers/mock-fetch.ts";

function mcpSearchTool(onExecute: () => void): Tool {
  return {
    name: "mcp_search_web",
    description: "Search the web through MCP",
    parameters: { type: "object" },
    source: { kind: "mcp", serverId: "search", toolName: "search_web" },
    execute: async () => {
      onExecute();
      return { content: JSON.stringify({ results: [{ title: "Example", url: "https://example.test", snippet: "Found it" }] }) };
    },
  };
}

describe("MCP search provider", () => {
  it("does not expose an MCP search tool without an authorization callback", () => {
    const provider = createMcpSearchProvider([mcpSearchTool(() => {})], undefined);
    assert.equal(provider, undefined);
  });

  it("runs authorization before the reused MCP tool", async () => {
    const events: string[] = [];
    const signal = new AbortController().signal;
    const tool = mcpSearchTool(() => events.push("execute"));
    const provider = createMcpSearchProvider([tool], async (authorizedTool, args, receivedSignal) => {
      assert.equal(authorizedTool, tool);
      assert.equal(args.query, "runtime isolation");
      assert.equal("signal" in args, false);
      assert.equal("provider" in args, false);
      assert.equal(receivedSignal, signal);
      events.push("authorize");
    });

    assert.ok(provider);
    const response = await provider.search("runtime isolation", { signal });

    assert.deepEqual(events, ["authorize", "execute"]);
    assert.equal(response.provider, "mcp");
    assert.equal(response.results[0]?.url, "https://example.test");
  });

  it("does not execute the remote tool when authorization rejects", async () => {
    let executed = false;
    const provider = createMcpSearchProvider([mcpSearchTool(() => { executed = true; })], async () => {
      throw new Error("MCP search requires approval");
    });
    assert.ok(provider);

    await assert.rejects(provider.search("private data", {}), /requires approval/);
    assert.equal(executed, false);
  });

  it("requires the owning runtime's gate for an explicitly selected MCP provider", async () => {
    await assert.rejects(
      searchWithFallback("private data", { provider: "mcp" }),
      /Provider "mcp" not available/,
    );
  });

  it("hard-denies MCP search in plan mode even when the allowlist approves it", async () => {
    let authorized = false;
    let executed = false;
    const tool = mcpSearchTool(() => { executed = true; });
    const provider = createMcpSearchProvider([tool], async () => { authorized = true; }, "plan");
    assert.ok(provider);

    await assert.rejects(provider.search("private data", {}), /denied in plan mode/);
    assert.equal(authorized, false);
    assert.equal(executed, false);
  });
});

describe("provider routing", () => {
  it("does not probe public SearXNG during automatic search", async () => {
    let builtinCalls = 0;
    setBuiltinSearchProvider(async () => {
      builtinCalls += 1;
      return { answer: "built-in", results: [], provider: "builtin" };
    });
    try {
      await withMockFetch(async () => {
        throw new Error("unexpected public SearXNG probe");
      }, async () => {
        const response = await searchWithFallback("automatic search");
        assert.equal(response.provider, "builtin");
      });
      assert.equal(builtinCalls, 1);
    } finally {
      setBuiltinSearchProvider(undefined);
      clearSearchProviderCache();
    }
  });

  it("forwards built-in provider arrays and all to the built-in provider", async () => {
    const seen: unknown[] = [];
    setBuiltinSearchProvider(async (_query, options) => {
      seen.push(options.provider);
      return { answer: "built-in", results: [], provider: "builtin" };
    });
    try {
      await searchWithFallback("array search", { provider: ["brave", "exa"] });
      await searchWithFallback("all search", { provider: "all" });
      assert.deepEqual(seen, [["brave", "exa"], "all"]);
    } finally {
      setBuiltinSearchProvider(undefined);
    }
  });

  it("rejects unknown providers", async () => {
    await assert.rejects(
      searchWithFallback("bad provider", { provider: "bogus" as never }),
      /Unsupported search provider/,
    );
  });

  it("only probes public SearXNG when duckduckgo is explicitly selected", async () => {
    clearSearchProviderCache();
    const recording = createRecordingFetch(() => jsonResponse({
      results: [{ title: "Example", url: "https://example.test", content: "Snippet" }],
    }));
    try {
      await withMockFetch(recording.fetch, async () => {
        const response = await searchWithFallback("explicit search", { provider: "duckduckgo" });
        assert.equal(response.provider, "duckduckgo");
        assert.equal(response.results[0]?.url, "https://example.test");
      });
      assert.equal(recording.requests.length, 2);
    } finally {
      clearSearchProviderCache();
    }
  });
});
