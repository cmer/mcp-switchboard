import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { auth, UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolResultSchema,
  GetPromptResultSchema,
  ListPromptsResultSchema,
  ListResourcesResultSchema,
  ListToolsResultSchema,
  PromptListChangedNotificationSchema,
  ReadResourceResultSchema,
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
  ErrorCode,
  McpError,
  type Prompt,
  type Resource,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { Stream } from "node:stream";
import { expandArgs } from "../lib/argTemplate.js";
import { decrypt } from "../lib/crypto.js";
import { RingBuffer } from "../lib/ringBuffer.js";
import type { StdioSpawn } from "../lib/sandbox.js";
import type { ServerRow } from "../db/schema.js";

export type UpstreamState = "disabled" | "connecting" | "connected" | "backoff" | "needs_auth" | "stopped";
export type ChangedKind = "tools" | "prompts" | "resources";

export interface UpstreamEvents {
  /** A cache (tools/prompts/resources) changed — hub should fan out list_changed. */
  onCachesChanged: (serverId: number, kind: ChangedKind) => void;
  /** Connection state changed (for status UI + hub fanout when tools appear/disappear). */
  onStateChanged: (serverId: number, state: UpstreamState) => void;
  /** Build an OAuthClientProvider for a server (injected to avoid a core→oauth dependency). */
  makeOAuthProvider: (serverId: number) => OAuthClientProvider;
  /**
   * An `sse` server refused the legacy transport but connected over Streamable HTTP at the same
   * URL — persist `type: "http"` so the config matches reality. Returns the updated row.
   */
  onLegacySseFallback?: (serverId: number) => ServerRow | undefined;
  /**
   * Rewrite a stdio server's spawn to run inside its sandbox, with a line for its stderr log
   * saying how it runs. Throws (and the server goes to backoff) when it can't be sandboxed.
   */
  wrapStdio: (row: ServerRow, spawn: StdioSpawn) => { spawn: StdioSpawn; note: string };
}

/**
 * SSE GET statuses that mean "this URL doesn't speak legacy HTTP+SSE": 404/405 from Streamable-HTTP-only
 * servers, 410 Gone from servers that retired SSE (Cloudflare's `*.mcp.cloudflare.com/sse`).
 */
const LEGACY_SSE_REJECTED = new Set([404, 405, 410]);

const CALL_TIMEOUT_MS = 120_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 60_000;
const HEALTHY_RESET_MS = 30_000;
/** How long a refresh waits for the server's lists, and again for a reconnect if it needs one. */
const REFRESH_TIMEOUT_MS = 15_000;
/** Least time between a connection attempt and one asked for by an agent's refresh. */
const REFRESH_RECONNECT_COOLDOWN_MS = 10_000;

interface RequestOpts {
  onprogress?: (progress: { progress: number; total?: number; message?: string }) => void;
  signal?: AbortSignal;
}

export interface RefreshFailure {
  /**
   * `needs_auth`: a person has to authorize the server again. `cooldown`: it's down and was tried
   * moments ago. `failed`: the lists couldn't be read, or the reconnect didn't work.
   */
  kind: "needs_auth" | "cooldown" | "failed";
  /** The underlying error. Can carry the server's URL, paths or tokens: for its owner's agents only. */
  detail: string | null;
}

/** Outcome of `UpstreamConnection.refresh()`; tools are bare names, compared with the lists before it. */
export interface RefreshResult {
  /** A new connection was needed, because the old one was down or its session was gone. */
  reconnected: boolean;
  toolsAdded: string[];
  toolsRemoved: string[];
  /** Same name, different definition. */
  toolsUpdated: string[];
  failure?: RefreshFailure;
}

export class UpstreamConnection {
  readonly stderrLog = new RingBuffer(500);
  state: UpstreamState = "disabled";
  lastError: string | null = null;

  toolsCache: Tool[] = [];
  promptsCache: Prompt[] = [];
  resourcesCache: Resource[] = [];

  private client: Client | null = null;
  private transport: Transport | null = null;
  private attempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private healthyTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private connecting = false;
  private lastConnectAt = 0;
  private refreshing: Promise<RefreshResult> | null = null;

  constructor(
    public row: ServerRow,
    private events: UpstreamEvents,
  ) {}

  get serverId(): number {
    return this.row.id;
  }

  /** Replace config (after a PATCH) — caller should restart() afterwards. */
  updateRow(row: ServerRow): void {
    this.row = row;
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    await this.teardown();
    this.setState("stopped");
  }

  async restart(): Promise<void> {
    this.clearTimers();
    await this.teardown();
    this.attempts = 0;
    this.stopped = false;
    void this.connect();
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.healthyTimer) clearTimeout(this.healthyTimer);
    this.reconnectTimer = null;
    this.healthyTimer = null;
  }

  private async teardown(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.transport = null;
    if (client) {
      try {
        await client.close();
      } catch {
        // already dead
      }
    }
  }

  private setState(state: UpstreamState): void {
    if (this.state === state) return;
    this.state = state;
    this.events.onStateChanged(this.serverId, state);
  }

  /**
   * Connect a fresh Client. An `sse` server whose SSE stream is refused (see LEGACY_SSE_REJECTED) gets
   * one retry over Streamable HTTP at the same URL — same URL so OAuth tokens stay bound to the same
   * resource — and is switched to `http` once that works.
   */
  private async open(): Promise<{ client: Client; transport: Transport }> {
    try {
      return await this.openWith(this.row.type);
    } catch (err) {
      if (this.row.type !== "sse" || !(err instanceof SseError) || !LEGACY_SSE_REJECTED.has(err.code ?? 0)) {
        throw err;
      }
      const sseMsg = `${err.message} — server refused the legacy SSE transport`;
      this.stderrLog.push(`[switchboard] ${sseMsg}; retrying with Streamable HTTP at the same URL`);
      let opened: { client: Client; transport: Transport };
      try {
        opened = await this.openWith("http");
      } catch (httpErr) {
        // Keep UnauthorizedError intact so the caller lands in needs_auth rather than backoff.
        if (httpErr instanceof UnauthorizedError) throw httpErr;
        const httpMsg = httpErr instanceof Error ? httpErr.message : String(httpErr);
        throw new Error(
          `${sseMsg}, and Streamable HTTP at the same URL also failed: ${httpMsg}\n` +
            "→ Edit the server, set Transport to HTTP, and use the provider's Streamable HTTP URL " +
            "(often the same URL ending in /mcp instead of /sse).",
        );
      }
      const updated = this.events.onLegacySseFallback?.(this.serverId);
      if (updated) this.row = updated;
      this.stderrLog.push("[switchboard] connected over Streamable HTTP; transport switched from SSE to HTTP");
      return opened;
    }
  }

  private async openWith(type: ServerRow["type"]): Promise<{ client: Client; transport: Transport }> {
    const transport = this.buildTransport(type);
    const client = new Client({ name: "mcp-switchboard", version: "1.0.0" }, { capabilities: {} });
    client.onclose = () => {
      if (!this.stopped && this.client === client) {
        this.lastError = this.lastError ?? "connection closed";
        void this.scheduleReconnect();
      }
    };
    client.onerror = (err) => {
      this.lastError = err instanceof Error ? err.message : String(err);
    };
    try {
      await client.connect(transport);
    } catch (err) {
      await client.close().catch(() => {});
      throw err;
    }
    return { client, transport };
  }

  private buildTransport(type: ServerRow["type"] = this.row.type): Transport {
    return buildUpstreamTransport(this.row, type, {
      wrapStdio: this.events.wrapStdio,
      makeOAuthProvider: this.events.makeOAuthProvider,
      onNote: (line) => this.stderrLog.push(`[switchboard] ${line}`),
      onStderr: (chunk) => this.stderrLog.pushChunk(chunk),
    });
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.connecting) return;
    this.connecting = true;
    this.lastConnectAt = Date.now();
    this.setState("connecting");
    try {
      const { client, transport } = await this.open();
      this.client = client;
      this.transport = transport;
      this.lastError = null;

      this.registerNotificationHandlers(client);
      await this.refreshCaches();

      this.setState("connected");
      this.healthyTimer = setTimeout(() => {
        this.attempts = 0;
      }, HEALTHY_RESET_MS);
      this.events.onCachesChanged(this.serverId, "tools");
    } catch (err) {
      let msg = err instanceof Error ? err.message : String(err);
      if (/\b401\b|invalid_token|unauthorized/i.test(msg) && this.row.authType !== "oauth") {
        msg += "\n→ This server likely requires OAuth. Edit it, set Authentication to OAuth, then click Authorize.";
      }
      this.lastError = msg;
      await this.teardown();
      if (err instanceof UnauthorizedError) {
        this.setState("needs_auth");
      } else {
        void this.scheduleReconnect();
      }
    } finally {
      this.connecting = false;
    }
  }

  private async scheduleReconnect(): Promise<void> {
    await this.teardown();
    this.clearCaches();
    this.events.onCachesChanged(this.serverId, "tools");
    if (this.stopped) return;
    this.setState("backoff");
    const delay = Math.min(BACKOFF_BASE_MS * 2 ** this.attempts, BACKOFF_CAP_MS);
    this.attempts += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => void this.connect(), delay);
  }

  get nextRetryMs(): number {
    return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, this.attempts - 1), BACKOFF_CAP_MS);
  }

  private clearCaches(): void {
    this.toolsCache = [];
    this.promptsCache = [];
    this.resourcesCache = [];
  }

  private registerNotificationHandlers(client: Client): void {
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      await this.refreshTools();
      this.events.onCachesChanged(this.serverId, "tools");
    });
    client.setNotificationHandler(PromptListChangedNotificationSchema, async () => {
      await this.refreshPrompts();
      this.events.onCachesChanged(this.serverId, "prompts");
    });
    client.setNotificationHandler(ResourceListChangedNotificationSchema, async () => {
      await this.refreshResources();
      this.events.onCachesChanged(this.serverId, "resources");
    });
  }

  private async refreshCaches(signal?: AbortSignal): Promise<void> {
    await this.refreshTools(signal);
    await this.refreshPrompts(signal);
    await this.refreshResources(signal);
  }

  /**
   * Bring the cached lists up to date on an agent's request, without disturbing other agents: a
   * working connection is kept (so running calls survive and a local command isn't relaunched), and
   * only one that is already unusable is replaced. Concurrent requests share one refresh.
   */
  refresh(): Promise<RefreshResult> {
    this.refreshing ??= this.doRefresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async doRefresh(): Promise<RefreshResult> {
    const before = this.toolsCache;
    let reconnected = false;
    let failure: RefreshFailure | undefined;

    if (this.state === "connected") {
      try {
        await this.relist();
      } catch (err) {
        if (this.isSessionLost(err)) {
          failure = await this.reconnectForRefresh();
          reconnected = failure === undefined;
        } else {
          const detail = err instanceof Error ? err.message : String(err);
          failure = { kind: this.needsAuth() ? "needs_auth" : "failed", detail };
        }
      }
    } else {
      failure = await this.reconnectForRefresh();
      reconnected = failure === undefined;
    }

    const old = new Map(before.map((t) => [t.name, JSON.stringify(t)]));
    const now = new Map(this.toolsCache.map((t) => [t.name, JSON.stringify(t)]));
    return {
      reconnected,
      toolsAdded: [...now.keys()].filter((n) => !old.has(n)),
      toolsRemoved: [...old.keys()].filter((n) => !now.has(n)),
      toolsUpdated: [...now.keys()].filter((n) => old.has(n) && old.get(n) !== now.get(n)),
      ...(failure ? { failure } : {}),
    };
  }

  /** Read every list again over the live connection, telling agents only about lists that changed. */
  private async relist(): Promise<void> {
    const snapshot = (): Record<ChangedKind, string> => ({
      tools: JSON.stringify(this.toolsCache),
      prompts: JSON.stringify(this.promptsCache),
      resources: JSON.stringify(this.resourcesCache),
    });
    const before = snapshot();
    let timedOut = false;
    try {
      await this.forward(async () => {
        // Not AbortSignal.timeout(): firing after the lists arrived would send stray cancellations.
        const abort = new AbortController();
        const timer = setTimeout(() => {
          timedOut = true;
          abort.abort();
        }, REFRESH_TIMEOUT_MS);
        try {
          await this.refreshCaches(abort.signal);
        } finally {
          clearTimeout(timer);
        }
      });
    } catch (err) {
      throw timedOut ? new Error(`the server didn't list its tools within ${REFRESH_TIMEOUT_MS / 1000}s`) : err;
    } finally {
      // Also after a failure: the tool list may have been read before a later list failed.
      const after = snapshot();
      for (const kind of ["tools", "prompts", "resources"] as const) {
        if (before[kind] !== after[kind]) this.events.onCachesChanged(this.serverId, kind);
      }
    }
  }

  /** Replace an unusable connection, or join the attempt already running. Undefined once connected. */
  private async reconnectForRefresh(): Promise<RefreshFailure | undefined> {
    if (this.needsAuth()) return { kind: "needs_auth", detail: this.lastError };
    if (this.state !== "connecting") {
      // However many agents ask, the server (or the local command) isn't started in a tight loop.
      if (Date.now() - this.lastConnectAt < REFRESH_RECONNECT_COOLDOWN_MS) {
        return { kind: "cooldown", detail: this.lastError };
      }
      if (this.state === "connected") {
        await this.restart();
      } else {
        // Brings the pending retry forward; `attempts` stays, so the backoff keeps growing.
        this.clearTimers();
        void this.connect();
      }
    }
    await this.waitUntilSettled(REFRESH_TIMEOUT_MS);
    if (this.state === "connected") return undefined;
    const detail = this.state === "connecting" ? `still connecting after ${REFRESH_TIMEOUT_MS / 1000}s` : this.lastError;
    return { kind: this.needsAuth() ? "needs_auth" : "failed", detail };
  }

  private needsAuth(): boolean {
    return this.state === "needs_auth";
  }

  /**
   * A Streamable HTTP server that restarted no longer knows our session: every request fails until we
   * initialize again. The spec's answer is 404; some servers send 400 naming the session.
   */
  private isSessionLost(err: unknown): boolean {
    if (!(err instanceof StreamableHTTPError) || !(this.transport instanceof StreamableHTTPClientTransport)) return false;
    if (this.transport.sessionId === undefined) return false;
    return err.code === 404 || (err.code === 400 && /session/i.test(err.message));
  }

  /** Some servers advertise a capability but don't implement its list method. */
  private static isMethodNotFound(err: unknown): boolean {
    return err instanceof McpError && err.code === ErrorCode.MethodNotFound;
  }

  private async refreshTools(signal?: AbortSignal): Promise<void> {
    const client = this.client;
    if (!client) return;
    const caps = client.getServerCapabilities();
    if (!caps?.tools) {
      this.toolsCache = [];
      return;
    }
    const all: Tool[] = [];
    let cursor: string | undefined;
    try {
      do {
        const page = await client.request(
          { method: "tools/list", params: cursor ? { cursor } : {} },
          ListToolsResultSchema,
          { signal },
        );
        all.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
    } catch (err) {
      if (!UpstreamConnection.isMethodNotFound(err)) throw err;
    }
    this.toolsCache = all;
  }

  private async refreshPrompts(signal?: AbortSignal): Promise<void> {
    const client = this.client;
    if (!client) return;
    const caps = client.getServerCapabilities();
    if (!caps?.prompts) {
      this.promptsCache = [];
      return;
    }
    const all: Prompt[] = [];
    let cursor: string | undefined;
    try {
      do {
        const page = await client.request(
          { method: "prompts/list", params: cursor ? { cursor } : {} },
          ListPromptsResultSchema,
          { signal },
        );
        all.push(...page.prompts);
        cursor = page.nextCursor;
      } while (cursor);
    } catch (err) {
      if (!UpstreamConnection.isMethodNotFound(err)) throw err;
    }
    this.promptsCache = all;
  }

  private async refreshResources(signal?: AbortSignal): Promise<void> {
    const client = this.client;
    if (!client) return;
    const caps = client.getServerCapabilities();
    if (!caps?.resources) {
      this.resourcesCache = [];
      return;
    }
    const all: Resource[] = [];
    let cursor: string | undefined;
    try {
      do {
        const page = await client.request(
          { method: "resources/list", params: cursor ? { cursor } : {} },
          ListResourcesResultSchema,
          { signal },
        );
        all.push(...page.resources);
        cursor = page.nextCursor;
      } while (cursor);
    } catch (err) {
      if (!UpstreamConnection.isMethodNotFound(err)) throw err;
    }
    this.resourcesCache = all;
  }

  /** Forward a request; on 401 (OAuth) try one silent refresh + reconnect + retry. */
  private async forward<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.client || this.state !== "connected") {
      throw new Error(`Server "${this.row.slug}" is not connected (${this.state})`);
    }
    try {
      return await fn();
    } catch (err) {
      if (err instanceof UnauthorizedError && this.row.authType === "oauth") {
        const provider = this.events.makeOAuthProvider(this.serverId);
        const result = await auth(provider, { serverUrl: this.row.url! }).catch(() => "REDIRECT" as const);
        if (result === "AUTHORIZED") {
          await this.restart();
          await this.waitForConnected(10_000);
          return await fn();
        }
        this.setState("needs_auth");
        throw new Error(`Server "${this.row.slug}" needs re-authorization in the switchboard UI`);
      }
      throw err;
    }
  }

  /** Wait until a connect attempt has an outcome (connected, needs_auth, backoff, …) or the timeout passes. */
  async waitUntilSettled(timeoutMs: number): Promise<void> {
    const start = Date.now();
    while (this.state === "connecting" && Date.now() - start < timeoutMs) {
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  private async waitForConnected(timeoutMs: number): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (this.state === "connected") return;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`Server "${this.row.slug}" did not reconnect in time`);
  }

  async callTool(name: string, args: Record<string, unknown> | undefined, opts: RequestOpts) {
    return this.forward(() =>
      this.client!.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema, {
        onprogress: opts.onprogress,
        signal: opts.signal,
        timeout: CALL_TIMEOUT_MS,
        resetTimeoutOnProgress: true,
      }),
    );
  }

  async getPrompt(name: string, args: Record<string, string> | undefined, opts: RequestOpts) {
    return this.forward(() =>
      this.client!.request({ method: "prompts/get", params: { name, arguments: args } }, GetPromptResultSchema, {
        signal: opts.signal,
        timeout: CALL_TIMEOUT_MS,
      }),
    );
  }

  async readResource(uri: string, opts: RequestOpts) {
    return this.forward(() =>
      this.client!.request({ method: "resources/read", params: { uri } }, ReadResourceResultSchema, {
        signal: opts.signal,
        timeout: CALL_TIMEOUT_MS,
      }),
    );
  }
}

export interface TransportDeps {
  wrapStdio: UpstreamEvents["wrapStdio"];
  makeOAuthProvider: (serverId: number) => OAuthClientProvider;
  /** A line about how the process runs (sandbox note). */
  onNote?: (line: string) => void;
  /** Raw stderr output of a stdio server. */
  onStderr?: (chunk: string) => void;
}

/** Headers a remote server is called with: its bearer token or its custom headers, decrypted. */
export function upstreamHeaders(row: ServerRow): Record<string, string> | null {
  if (row.authType === "bearer" && row.bearerTokenEnc) {
    return { Authorization: `Bearer ${decrypt(row.bearerTokenEnc)}` };
  }
  if (row.authType === "headers" && row.headersJsonEnc) {
    return JSON.parse(decrypt(row.headersJsonEnc)) as Record<string, string>;
  }
  return null;
}

/**
 * The client transport for `row` spoken over `type`. Shared by live connections and the
 * connection test, so a test exercises exactly what the server will run.
 */
export function buildUpstreamTransport(row: ServerRow, type: ServerRow["type"], deps: TransportDeps): Transport {
  if (type === "stdio") {
    const rawArgs: string[] = row.argsJson ? JSON.parse(row.argsJson) : [];
    const userEnv: Record<string, string> = row.envJsonEnc ? JSON.parse(decrypt(row.envJsonEnc)) : {};
    const expanded = expandArgs(rawArgs, userEnv);
    if ("error" in expanded) throw new Error(expanded.error);
    const { spawn, note } = deps.wrapStdio(row, {
      command: row.command ?? "",
      args: expanded.args,
      env: { ...getDefaultEnvironment(), ...userEnv },
      cwd: row.cwd ?? undefined,
    });
    deps.onNote?.(note);
    const transport = new StdioClientTransport({ ...spawn, stderr: "pipe" });
    const stderr = transport.stderr as Stream | null;
    stderr?.on("data", (chunk: Buffer) => deps.onStderr?.(chunk.toString("utf8")));
    return transport;
  }

  if (!row.url) throw new Error("Remote server has no URL");
  const url = new URL(row.url);
  const headers = upstreamHeaders(row);
  const authProvider = row.authType === "oauth" ? deps.makeOAuthProvider(row.id) : undefined;

  if (type === "http") {
    return new StreamableHTTPClientTransport(url, {
      authProvider,
      requestInit: headers ? { headers } : undefined,
    });
  }

  // SSE: setting eventSourceInit suppresses the auto Authorization header, so we
  // inject headers through a custom fetch that applies to every request instead.
  const fetchWithHeaders: typeof fetch | undefined = headers
    ? (input, init) => {
        const merged = new Headers(init?.headers);
        for (const [k, v] of Object.entries(headers)) if (!merged.has(k)) merged.set(k, v);
        return fetch(input, { ...init, headers: merged });
      }
    : undefined;
  return new SSEClientTransport(url, {
    authProvider,
    fetch: fetchWithHeaders,
  });
}
