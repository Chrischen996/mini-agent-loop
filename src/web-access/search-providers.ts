/**
 * Search provider routing.
 *
 * Built-in providers are delegated to pi-web-access. The MCP layer reuses the
 * owning runtime's tools and authorization gate. The public SearXNG layer is
 * explicit-only: it is never probed during an automatic search.
 *
 * The `provider` field in `web_search` / `source_check` accepts a single
 * provider name, an array of built-in provider names, "auto", or "all".
 */

import type { Tool } from "../tools/types.ts";

// ─── Types ──────────────────────────────────────────────────────────────────

export type SearchResult = {
  title: string;
  url: string;
  snippet: string;
  rank?: number;
};

export type ExtractedContent = {
  url: string;
  title?: string;
  content?: string;
  status?: number;
  error?: string;
};

export type SearchResponse = {
  answer?: string;
  results: SearchResult[];
  provider?: string;
  inlineContent?: ExtractedContent[];
};

// ─── Types ──────────────────────────────────────────────────────────────────

export const BUILTIN_SEARCH_PROVIDERS = [
  "searxng",
  "exa",
  "brave",
  "tavily",
  "serpdive",
  "kagi",
  "ollama",
  "perplexity",
  "gemini",
  "openai",
  "parallel",
  "tinyfish",
  "search1api",
  "searchinfinity",
  "querit",
  "brightdata",
  "serpbase",
  "anysearch",
  "xai",
] as const;

export type BuiltinSearchProvider = typeof BUILTIN_SEARCH_PROVIDERS[number];

export const SEARCH_PROVIDER_NAMES = [
  "duckduckgo",
  "mcp",
  "auto",
  "all",
  ...BUILTIN_SEARCH_PROVIDERS,
] as const;

export type SearchProviderName = typeof SEARCH_PROVIDER_NAMES[number];
export type SearchProviderSelection = SearchProviderName | BuiltinSearchProvider[];

const SEARCH_PROVIDER_SET = new Set<string>(SEARCH_PROVIDER_NAMES);
const BUILTIN_SEARCH_PROVIDER_SET = new Set<string>(BUILTIN_SEARCH_PROVIDERS);

export function normalizeSearchProviderSelection(value: unknown): SearchProviderSelection | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (!normalized) throw new Error("provider must not be empty");
    if (!SEARCH_PROVIDER_SET.has(normalized)) {
      throw new Error(`Unsupported search provider "${value}"`);
    }
    return normalized as SearchProviderName;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) throw new Error("provider array must not be empty");
    if (value.length > 20) throw new Error("provider supports at most 20 entries");
    const providers: BuiltinSearchProvider[] = [];
    for (const entry of value) {
      if (typeof entry !== "string" || !entry.trim()) {
        throw new Error("provider must contain only non-empty strings");
      }
      const normalized = entry.trim().toLowerCase();
      if (!BUILTIN_SEARCH_PROVIDER_SET.has(normalized)) {
        throw new Error(`provider arrays only support built-in search providers; "${entry}" is not supported`);
      }
      providers.push(normalized as BuiltinSearchProvider);
    }
    return [...new Set(providers)];
  }
  throw new Error("provider must be a provider name or a non-empty provider array");
}

export type SearchProviderConfig = {
  /** Layer priority (lower = tried first). */
  priority: number;
  /** Whether this provider is available without extra config. */
  available: boolean;
  /** Search function. */
  search: (query: string, options: SearchOptions) => Promise<SearchResponse>;
  /** Optional fetch function for full content. */
  fetch?: (urls: string[], signal?: AbortSignal) => Promise<ExtractedContent[]>;
};

export type SearchOptions = {
  numResults?: number;
  recencyFilter?: "day" | "week" | "month" | "year";
  domainFilter?: string[];
  signal?: AbortSignal;
  provider?: SearchProviderSelection;
};

// ─── DuckDuckGo via SearXNG ─────────────────────────────────────────────────

/**
 * Public SearXNG instances that can serve as DuckDuckGo proxies.
 * These are community-run; availability may vary.
 */
const PUBLIC_SEARXNG_INSTANCES = [
  "https://searx.be",
  "https://search.bus-hit.me",
  "https://searx.tiekoetter.com",
  "https://searx.thegpm.org",
  "https://search.projectsegfau.lt",
] as const;

let searxngInstance: string | undefined;

/**
 * Probe public SearXNG instances and return the first working one.
 * Caches the result for the process lifetime.
 */
async function getWorkingSearxngInstance(): Promise<string | undefined> {
  if (searxngInstance) return searxngInstance;

  for (const instance of PUBLIC_SEARXNG_INSTANCES) {
    try {
      const response = await fetch(`${instance}/search?q=test&format=json`, {
        signal: AbortSignal.timeout(5000),
        headers: { "User-Agent": "mini-agent/1.0" },
      });
      if (response.ok) {
        searxngInstance = instance;
        return instance;
      }
    } catch {
      // Try next instance
    }
  }
  return undefined;
}

/**
 * Search via a SearXNG instance (DuckDuckGo backend).
 */
async function searchViaSearxng(
  instance: string,
  query: string,
  options: SearchOptions,
): Promise<SearchResponse> {
  const params = new URLSearchParams({
    q: query,
    format: "json",
    ...(options.numResults ? { count: String(options.numResults) } : {}),
    ...(options.recencyFilter ? { time_range: options.recencyFilter } : {}),
    ...(options.domainFilter?.length ? { site: options.domainFilter.join(",") } : {}),
  });

  const timeout = AbortSignal.timeout(20_000);
  const response = await fetch(`${instance}/search?${params}`, {
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    headers: { "User-Agent": "mini-agent/1.0" },
  });

  if (!response.ok) {
    throw new Error(`SearXNG ${instance} returned ${response.status}`);
  }

  const data = (await response.json()) as { results?: Array<Record<string, unknown>> };
  const results: SearchResult[] = (data.results ?? []).map((r: Record<string, unknown>, index: number) => ({
    title: String(r.title ?? ""),
    url: String(r.url ?? ""),
    snippet: String(r.content ?? r.snippet ?? ""),
    rank: index + 1,
  }));

  return {
    answer: results.slice(0, 3).map((r) => r.snippet).join("\n"),
    results,
    provider: "duckduckgo",
  };
}

export async function createDuckDuckGoProvider(): Promise<SearchProviderConfig | undefined> {
  const instance = await getWorkingSearxngInstance();
  if (!instance) return undefined;

  return {
    priority: 10,
    available: true,
    search: (query, options) => searchViaSearxng(instance, query, options),
  };
}

// ─── MCP Search Provider ────────────────────────────────────────────────────

function findMcpSearchTools(tools: Tool[]): Tool[] {
  return tools.filter((tool) => {
    const name = tool.name.toLowerCase();
    return (
      tool.source?.kind === "mcp" && (
        name.includes("search") ||
        name.includes("web") ||
        name.includes("google") ||
        name.includes("brave") ||
        name.includes("duckduckgo")
      )
    );
  });
}

export type McpSearchAuthorization = (
  tool: Tool,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<void>;

export function createMcpSearchProvider(
  tools: Tool[],
  authorize: McpSearchAuthorization | undefined,
  permissionMode?: "plan" | "ask" | "bypass",
): SearchProviderConfig | undefined {
  // MCP search is only available when the owning runtime supplies its normal
  // authorization gate. This keeps a web tool from becoming a side door to a
  // remote MCP tool.
  if (!authorize) return undefined;
  const searchTools = findMcpSearchTools(tools);
  if (searchTools.length === 0) return undefined;

  return {
    priority: 20,
    available: true,
    search: async (query, options) => {
      if (permissionMode === "plan") {
        throw new Error("MCP search is denied in plan mode");
      }
      // Use the first available MCP search tool
      const tool = searchTools[0];
      const args = {
        query,
        ...(options.numResults !== undefined ? { numResults: options.numResults } : {}),
        ...(options.recencyFilter ? { recencyFilter: options.recencyFilter } : {}),
        ...(options.domainFilter ? { domainFilter: options.domainFilter } : {}),
      };
      await authorize(tool, args, options.signal);
      const result = await tool.execute(args, options.signal);
      const text = typeof result.content === "string" ? result.content : JSON.stringify(result.content);

      // Try to parse structured results
      let results: SearchResult[] = [];
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) {
          results = parsed.map((r: any, i: number) => ({
            title: r.title ?? r.url ?? `Result ${i + 1}`,
            url: r.url ?? "",
            snippet: r.snippet ?? r.content ?? r.description ?? "",
            rank: i + 1,
          }));
        } else if (parsed.results) {
          results = parsed.results.map((r: any, i: number) => ({
            title: r.title ?? r.url ?? `Result ${i + 1}`,
            url: r.url ?? "",
            snippet: r.snippet ?? r.content ?? r.description ?? "",
            rank: i + 1,
          }));
        }
      } catch {
        // Fallback: treat as single result
        results = [{ title: "MCP Search Result", url: "", snippet: text, rank: 1 }];
      }

      return {
        answer: results.slice(0, 3).map((r) => r.snippet).join("\n"),
        results,
        provider: "mcp",
      };
    },
  };
}

// ─── Built-in Provider (pi-web-access) ──────────────────────────────────────

let builtinSearchFn: ((query: string, options: SearchOptions) => Promise<SearchResponse>) | undefined;

export function setBuiltinSearchProvider(
  fn: ((query: string, options: SearchOptions) => Promise<SearchResponse>) | undefined,
): void {
  builtinSearchFn = fn;
}

export function createBuiltinProvider(): SearchProviderConfig | undefined {
  if (!builtinSearchFn) return undefined;
  return {
    priority: 100,
    available: true,
    search: builtinSearchFn,
  };
}

// ─── Registry ────────────────────────────────────────────────────────────────

export async function getSearchProviders(mcp?: {
  tools: Tool[];
  authorize?: McpSearchAuthorization;
  permissionMode?: "plan" | "ask" | "bypass";
}): Promise<SearchProviderConfig[]> {
  const providers: SearchProviderConfig[] = [];
  const builtin = createBuiltinProvider();
  if (builtin) providers.push(builtin);
  if (mcp) {
    const mcpProvider = createMcpSearchProvider(mcp.tools, mcp.authorize, mcp.permissionMode);
    if (mcpProvider) providers.push(mcpProvider);
  }
  return providers.sort((a, b) => a.priority - b.priority);
}

export function clearSearchProviderCache(): void {
  searxngInstance = undefined;
}

/**
 * Search with automatic layer fallback.
 *
 * If `provider` is specified, only that layer is used.
 * If omitted, layers are tried in priority order until one succeeds.
 */
export async function searchWithFallback(
  query: string,
  options: SearchOptions = {},
  mcp?: { tools: Tool[]; authorize?: McpSearchAuthorization; permissionMode?: "plan" | "ask" | "bypass" },
): Promise<SearchResponse> {
  const selection = normalizeSearchProviderSelection(options.provider);
  const normalizedOptions: SearchOptions = selection === options.provider
    ? options
    : { ...options, provider: selection };

  if (selection === "mcp") {
    const provider = mcp ? createMcpSearchProvider(mcp.tools, mcp.authorize, mcp.permissionMode) : undefined;
    if (!provider) throw new Error('Provider "mcp" not available');
    return provider.search(query, normalizedOptions);
  }

  if (selection === "duckduckgo") {
    const provider = await createDuckDuckGoProvider();
    if (!provider) throw new Error('Provider "duckduckgo" not available');
    return provider.search(query, normalizedOptions);
  }

  const providers = await getSearchProviders(mcp);

  // A concrete built-in provider, an array of built-ins, or "all" is delegated
  // to pi-web-access. Keep the selection in options so it can choose the
  // requested provider instead of silently falling back to auto.
  if (selection !== undefined && selection !== "auto") {
    const builtin = providers.find((provider) => provider.priority >= 100);
    if (!builtin) {
      const label = Array.isArray(selection) ? selection.join(",") : selection;
      throw new Error(`Provider "${label}" not available`);
    }
    return builtin.search(query, normalizedOptions);
  }

  // Auto: try each layer in order
  let lastError: Error | undefined;
  for (const provider of providers) {
    try {
      return await provider.search(query, normalizedOptions);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      // Continue to next layer
    }
  }

  throw lastError ?? new Error("No search providers available");
}
