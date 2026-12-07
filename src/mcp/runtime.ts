import type { Tool } from "../tools/types.ts";
import { loadMcpConfigFromEnv } from "./config.ts";
import { createStdioMcpClient, createStreamableHttpMcpClient } from "./client.ts";
import { createMcpCatalogTools } from "./catalog.ts";
import { createMcpTools } from "./tool-adapter.ts";
import type {
  LoadedMcpConfig,
  McpClientConnection,
  McpClientFactory,
  McpPromptDefinition,
  McpResourceDefinition,
  McpServerConfig,
  McpServerStatus,
  McpStdioServerConfig,
  McpToolDefinition,
} from "./types.ts";

function safeError(error: unknown, secrets: string[] = []): string {
  let message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ");
  const values = [...new Set(secrets.filter(Boolean))].sort((left, right) => right.length - left.length);
  for (const secret of values) {
    message = message.replaceAll(secret, "[REDACTED]");
  }
  return message.slice(0, 500);
}

export function mergeToolSets(...sets: Tool[][]): Tool[] {
  const names = new Set<string>();
  const merged: Tool[] = [];
  for (const tools of sets) {
    for (const tool of tools) {
      if (names.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
      names.add(tool.name);
      merged.push(tool);
    }
  }
  return merged;
}

type ServerRuntime = {
  config: McpServerConfig;
  status: McpServerStatus;
  client?: McpClientConnection;
  definitions: McpToolDefinition[];
  prompts: McpPromptDefinition[];
  resources: McpResourceDefinition[];
  reconnectAttempt: number;
  reconnectTimer?: NodeJS.Timeout;
  stableTimer?: NodeJS.Timeout;
  connectAbort?: AbortController;
  connectPromise?: Promise<void>;
  refreshPromise?: Promise<void>;
  refreshAgain?: boolean;
  unsubscribeToolsChanged?: () => void;
  unsubscribeCatalogChanged?: () => void;
  unsubscribeClose?: () => void;
};

type CatalogOverride = {
  server: ServerRuntime;
  client?: McpClientConnection;
  definitions: McpToolDefinition[];
};

type BuiltCatalog = {
  tools: Tool[];
  counts: Map<ServerRuntime, number>;
  warnings: Map<ServerRuntime, string | undefined>;
  assignedNames: Map<string, string>;
};

export class McpRuntime {
  private readonly servers: ServerRuntime[] = [];
  private readonly runtimeTools: Tool[] = [];
  private readonly assignedToolNames = new Map<string, string>();
  private readonly clientFactory: McpClientFactory;
  private closed = false;
  /** In-flight initial handshakes when created with `deferConnect`. */
  private initialConnects: Promise<void>[] = [];
  readonly configPath: string | undefined;

  private constructor(configPath: string | undefined, clientFactory: McpClientFactory) {
    this.configPath = configPath;
    this.clientFactory = clientFactory;
  }

  static async create(
    loaded: LoadedMcpConfig | undefined,
    options: {
      signal?: AbortSignal;
      clientFactory?: McpClientFactory;
      /**
       * Kick off every server handshake in parallel without awaiting it.
       * The returned runtime is immediately usable (empty tool snapshot,
       * "connecting" statuses); `whenReady()` resolves once the handshakes
       * settle and rejects when a required server failed. Callers that need
       * the old "await everything, fail fast" behavior omit this flag.
       */
      deferConnect?: boolean;
    } = {},
  ): Promise<McpRuntime> {
    const runtime = new McpRuntime(loaded?.path, options.clientFactory ?? (createStdioMcpClient as McpClientFactory));
    if (!loaded) return runtime;

    for (const config of loaded.servers) {
      const server: ServerRuntime = {
        config,
        definitions: [],
        prompts: [],
        resources: [],
        reconnectAttempt: 0,
        status: {
          id: config.id,
          transport: config.transport,
          required: config.required,
          state: config.enabled ? "connecting" : "disabled",
          toolCount: 0,
        },
      };
      runtime.servers.push(server);
    }

    if (options.deferConnect) {
      const connects: Promise<void>[] = [];
      for (const server of runtime.servers) {
        if (!server.config.enabled) continue;
        connects.push(runtime.startConnect(server, true, options.signal));
      }
      runtime.beginInitialConnects(connects);
      return runtime;
    }

    for (const server of runtime.servers) {
      if (!server.config.enabled) continue;
      try {
        await runtime.startConnect(server, true, options.signal);
      } catch (error) {
        await runtime.close();
        throw error;
      }
    }
    return runtime;
  }

  private beginInitialConnects(connects: Promise<void>[]): void {
    this.initialConnects = connects;
    // Mark rejections handled immediately so a fast required-server failure
    // cannot fire an unhandledRejection warning before any consumer calls
    // `whenReady()`; each real consumer still observes the rejection.
    if (connects.length > 0) void Promise.all(connects).catch(() => undefined);
  }

  /**
   * Resolve once the deferred initial handshakes settle. Rejects when a
   * required server failed; optional failures surface through `statuses()`.
   * Safe to call any number of times and at any point in the runtime's life.
   */
  whenReady(): Promise<void> {
    const connects = this.initialConnects;
    return connects.length === 0
      ? Promise.resolve()
      : Promise.all(connects).then(() => undefined);
  }

  private secrets(config: McpServerConfig): string[] {
    if (config.transport === "stdio") {
      return [config.command, config.cwd, ...config.args, ...Object.values(config.env ?? {})];
    }
    // http: redact url and header values
    return [config.url, ...Object.values(config.headers ?? {})];
  }

  private buildCatalog(override?: CatalogOverride): BuiltCatalog {
    const usedNames = new Set<string>();
    const tools: Tool[] = [];
    const counts = new Map<ServerRuntime, number>();
    const warnings = new Map<ServerRuntime, string | undefined>();
    const assignedNames = new Map(this.assignedToolNames);

    for (const server of this.servers) {
      const client = override?.server === server ? override.client : server.client;
      const definitions = override?.server === server ? override.definitions : server.definitions;
      if (!client) {
        counts.set(server, 0);
        warnings.set(server, undefined);
        continue;
      }
      const adapted = createMcpTools(
        server.config,
        client,
        definitions,
        usedNames,
        assignedNames,
      );
      tools.push(...adapted.tools);
      counts.set(server, adapted.tools.length);
      warnings.set(
        server,
        adapted.skippedTaskTools.length > 0
          ? `Skipped task-required tools: ${adapted.skippedTaskTools.join(", ")}`
          : undefined,
      );
    }
    return { tools, counts, warnings, assignedNames };
  }

  private commitCatalog(
    server: ServerRuntime,
    client: McpClientConnection | undefined,
    definitions: McpToolDefinition[],
  ): void {
    const catalog = this.buildCatalog({ server, client, definitions });
    server.client = client;
    server.definitions = definitions;
    this.assignedToolNames.clear();
    for (const [identity, name] of catalog.assignedNames) {
      this.assignedToolNames.set(identity, name);
    }
    const catalogTools = this.servers.some((entry) => entry.client)
      ? createMcpCatalogTools(this.servers, () => this.refreshCatalog())
      : [];
    this.runtimeTools.splice(0, this.runtimeTools.length, ...catalog.tools, ...catalogTools);
    for (const entry of this.servers) {
      entry.status.toolCount = catalog.counts.get(entry) ?? 0;
    }
    const warning = catalog.warnings.get(server);
    if (warning) server.status.warning = warning;
    else delete server.status.warning;
  }

  private startConnect(
    server: ServerRuntime,
    initial: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const pending = this.connectServer(server, initial, signal);
    server.connectPromise = pending;
    const clear = () => {
      if (server.connectPromise === pending) server.connectPromise = undefined;
    };
    void pending.then(clear, clear);
    return pending;
  }

  private clearStableTimer(server: ServerRuntime): void {
    if (server.stableTimer) clearTimeout(server.stableTimer);
    server.stableTimer = undefined;
  }

  private scheduleStableReconnectReset(server: ServerRuntime): void {
    this.clearStableTimer(server);
    if (server.reconnectAttempt === 0) return;
    const stableWindow = Math.max(1_000, Math.min(server.config.maxReconnectDelayMs, 10_000));
    server.stableTimer = setTimeout(() => {
      server.stableTimer = undefined;
      if (server.client && server.status.state === "ready") {
        server.reconnectAttempt = 0;
        delete server.status.reconnectAttempt;
      }
    }, stableWindow);
  }

  private abortServerConnect(server: ServerRuntime): void {
    server.connectAbort?.abort();
    server.connectAbort = undefined;
  }

  private attachConnectionListeners(server: ServerRuntime, client: McpClientConnection): void {
    server.unsubscribeToolsChanged = client.onToolsChanged?.(() => this.queueToolRefresh(server, client));
    server.unsubscribeCatalogChanged = client.onCatalogChanged?.(() => this.queueToolRefresh(server, client));
    server.unsubscribeClose = client.onClose?.((error) => this.handleDisconnect(server, client, error));
  }

  private detachConnectionListeners(server: ServerRuntime): void {
    server.unsubscribeToolsChanged?.();
    server.unsubscribeCatalogChanged?.();
    server.unsubscribeClose?.();
    server.unsubscribeToolsChanged = undefined;
    server.unsubscribeCatalogChanged = undefined;
    server.unsubscribeClose = undefined;
  }

  private async refreshCatalog(): Promise<void> {
    await Promise.all(this.servers.map((server) => this.loadCatalog(server, server.client)));
    if (this.runtimeTools.length > 0) {
      this.runtimeTools.splice(
        0,
        this.runtimeTools.length,
        ...this.runtimeTools.filter((tool) => tool.name !== "mcp_prompts" && tool.name !== "mcp_resource"),
        ...createMcpCatalogTools(this.servers, () => this.refreshCatalog()),
      );
    }
  }

  private async loadCatalog(
    server: ServerRuntime,
    client: McpClientConnection | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!client) {
      server.prompts = [];
      server.resources = [];
      return;
    }
    const [prompts, resources] = await Promise.all([
      client.listPrompts?.(signal).catch(() => []),
      client.listResources?.(signal).catch(() => []),
    ]);
    if (server.client !== client) return;
    server.prompts = (prompts ?? []).map((prompt) => ({ ...prompt, serverId: server.config.id }));
    server.resources = (resources ?? []).map((resource) => ({ ...resource, serverId: server.config.id }));
  }

  private async connectServer(
    server: ServerRuntime,
    initial: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.closed) return;
    if (signal?.aborted) {
      throw Object.assign(new Error("Operation aborted"), { name: "AbortError" });
    }
    if (server.reconnectTimer) {
      clearTimeout(server.reconnectTimer);
      server.reconnectTimer = undefined;
    }
    server.status.state = initial ? "connecting" : "reconnecting";
    const connectAbort = new AbortController();
    server.connectAbort = connectAbort;
    const abortConnect = () => connectAbort.abort();
    signal?.addEventListener("abort", abortConnect, { once: true });

    let client: McpClientConnection | undefined;
    try {
      client = await this.clientFactory(server.config, connectAbort.signal);
      const definitions = await client.listTools(connectAbort.signal);
      if (this.closed) {
        await client.close().catch(() => undefined);
        return;
      }
      if (connectAbort.signal.aborted) {
        await client.close().catch(() => undefined);
        throw Object.assign(new Error("Operation aborted"), { name: "AbortError" });
      }
      // Catalog requests must observe the connect abort: `close()` aborts the
      // handshake, and without the signal a server that stalls on
      // `prompts/list` would keep teardown waiting for the full timeout.
      await this.loadCatalog(server, client, connectAbort.signal);
      if (this.closed) {
        await client.close().catch(() => undefined);
        return;
      }
      if (connectAbort.signal.aborted) {
        await client.close().catch(() => undefined);
        throw Object.assign(new Error("Operation aborted"), { name: "AbortError" });
      }
      this.commitCatalog(server, client, definitions);
      this.attachConnectionListeners(server, client);
      server.status.state = "ready";
      delete server.status.error;
      this.scheduleStableReconnectReset(server);
    } catch (error) {
      await client?.close().catch(() => undefined);
      if (this.closed) return;
      server.status.state = "error";
      server.status.error = safeError(error, this.secrets(server.config));
      if (signal?.aborted) throw error;
      if (initial && server.config.required) {
        throw new Error(`Required MCP server ${server.config.id} failed: ${server.status.error}`);
      }
      this.scheduleReconnect(server);
    } finally {
      signal?.removeEventListener("abort", abortConnect);
      if (server.connectAbort === connectAbort) server.connectAbort = undefined;
    }
  }

  private reconnectDelay(server: ServerRuntime): number {
    const exponent = Math.min(Math.max(0, server.reconnectAttempt - 1), 20);
    return Math.min(
      server.config.maxReconnectDelayMs,
      server.config.reconnectDelayMs * (2 ** exponent),
    );
  }

  private scheduleReconnect(server: ServerRuntime): void {
    if (this.closed || !server.config.reconnect || server.reconnectTimer) return;
    server.reconnectAttempt += 1;
    const delay = this.reconnectDelay(server);
    server.status.state = "reconnecting";
    server.status.reconnectAttempt = server.reconnectAttempt;
    server.reconnectTimer = setTimeout(() => {
      server.reconnectTimer = undefined;
      void this.startConnect(server, false);
    }, delay);
  }

  private handleDisconnect(
    server: ServerRuntime,
    client: McpClientConnection,
    error?: Error,
  ): void {
    if (this.closed || server.client !== client) return;
    this.detachConnectionListeners(server);
    this.clearStableTimer(server);
    this.commitCatalog(server, undefined, []);
    server.status.error = safeError(error ?? new Error("MCP connection closed"), this.secrets(server.config));
    server.status.state = "error";
    this.scheduleReconnect(server);
  }

  private queueToolRefresh(server: ServerRuntime, client: McpClientConnection): void {
    if (this.closed || server.client !== client) return;
    if (server.refreshPromise) {
      server.refreshAgain = true;
      return;
    }
    const refresh = this.refreshTools(server, client).finally(() => {
      if (server.refreshPromise === refresh) server.refreshPromise = undefined;
      if (server.refreshAgain) {
        server.refreshAgain = false;
        this.queueToolRefresh(server, client);
      }
    });
    server.refreshPromise = refresh;
  }

  private async refreshTools(server: ServerRuntime, client: McpClientConnection): Promise<void> {
    try {
      const definitions = await client.listTools();
      if (this.closed || server.client !== client) return;
      await this.loadCatalog(server, client);
      if (this.closed || server.client !== client) return;
      this.commitCatalog(server, client, definitions);
      server.status.state = "ready";
      delete server.status.error;
    } catch (error) {
      if (this.closed || server.client !== client) return;
      server.status.warning = `Tool refresh failed: ${safeError(error, this.secrets(server.config))}`;
    }
  }

  snapshot(): Tool[] {
    return [...this.runtimeTools];
  }

  toolProvider(baseTools: Tool[] = []): () => Tool[] {
    return () => mergeToolSets(baseTools, this.snapshot());
  }

  statuses(): McpServerStatus[] {
    return this.servers.map(({ status }) => ({ ...status }));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const clients: McpClientConnection[] = [];
    const pendingConnections = this.servers
      .map((server) => server.connectPromise)
      .filter((promise): promise is Promise<void> => Boolean(promise));
    for (const server of this.servers) {
      if (server.reconnectTimer) clearTimeout(server.reconnectTimer);
      server.reconnectTimer = undefined;
      this.clearStableTimer(server);
      this.abortServerConnect(server);
      this.detachConnectionListeners(server);
      if (server.client) clients.push(server.client);
      server.client = undefined;
      server.definitions = [];
      server.prompts = [];
      server.resources = [];
      if (server.status.state !== "disabled") server.status.state = "closed";
      server.status.toolCount = 0;
      delete server.status.reconnectAttempt;
    }
    this.runtimeTools.splice(0, this.runtimeTools.length);
    await Promise.allSettled([
      ...clients.map((client) => client.close()),
      ...pendingConnections,
    ]);
  }
}

export async function createMcpRuntimeFromEnv(
  workspace: string,
  options: {
    environment?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    clientFactory?: McpClientFactory;
    /** Hand off to `McpRuntime.create({ deferConnect })` for TUI startup. */
    deferConnect?: boolean;
  } = {},
): Promise<McpRuntime> {
  const loaded = await loadMcpConfigFromEnv(workspace, options.environment);
  const defaultFactory: McpClientFactory = (config, signal) => {
    if (config.transport === "http") {
      return createStreamableHttpMcpClient(
        { url: new URL(config.url), timeoutMs: config.timeoutMs, headers: config.headers },
        signal,
      );
    }
    return createStdioMcpClient(config as McpStdioServerConfig, signal);
  };
  return McpRuntime.create(loaded, { ...options, clientFactory: options.clientFactory ?? defaultFactory });
}
