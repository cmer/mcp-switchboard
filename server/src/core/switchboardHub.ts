import crypto from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { AgentRow } from "../db/schema.js";
import { buildAgentServer, type AgentServerDeps } from "./agentServerFactory.js";
import { agentsUsingServer } from "./systemView.js";
import type { ChangedKind } from "./upstreamConnection.js";

interface SessionEntry {
  server: Server;
  transport: WebStandardStreamableHTTPServerTransport;
  lastSeen: number;
}

const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
const GC_INTERVAL_MS = 60 * 60 * 1000;
const SSE_PRIMER = new TextEncoder().encode(": connected\n\n");

/**
 * Flush an initial SSE comment frame immediately on the standalone GET stream.
 *
 * `@modelcontextprotocol/sdk`'s `WebStandardStreamableHTTPServerTransport` opens the GET stream
 * with no initial bytes and only writes `: keepalive\n\n` every 15s. Reverse proxies such as
 * Cloudflare hold the HTTP 200 response headers until the origin flushes at least one byte of body,
 * which stalls clients that wait for the GET response before finishing the handshake (such as
 * Google Antigravity) for 15 seconds or causes them to time out.
 */
function primeSseResponse(res: Response): Response {
  const ct = res.headers.get("content-type") ?? "";
  if (res.status !== 200 || !ct.includes("text/event-stream") || !res.body) return res;

  const reader = res.body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(SSE_PRIMER);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });

  return new Response(stream, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

function jsonRpcError(status: number, code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Owns all agent-facing MCP sessions. One Server+transport pair per session
 * (SDK requirement); sessions are in-memory only — after a switchboard restart,
 * unknown session ids get HTTP 404, which tells spec-compliant clients to
 * re-initialize.
 */
export class SwitchboardHub {
  /** agentId → sessionId → entry */
  private sessions = new Map<number, Map<string, SessionEntry>>();
  private gcTimer: NodeJS.Timeout | null = null;

  constructor(private deps: AgentServerDeps) {}

  startGc(): void {
    this.gcTimer = setInterval(() => this.gc(), GC_INTERVAL_MS);
    this.gcTimer.unref?.();
  }

  private gc(): void {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const sessions of this.sessions.values()) {
      for (const [sid, entry] of sessions) {
        if (entry.lastSeen < cutoff) {
          void entry.transport.close().catch(() => {});
          sessions.delete(sid);
        }
      }
    }
  }

  private agentSessions(agentId: number): Map<string, SessionEntry> {
    let map = this.sessions.get(agentId);
    if (!map) {
      map = new Map();
      this.sessions.set(agentId, map);
    }
    return map;
  }

  sessionCount(agentId: number): number {
    return this.sessions.get(agentId)?.size ?? 0;
  }

  async handleRequest(agent: AgentRow, req: Request): Promise<Response> {
    const sessions = this.agentSessions(agent.id);
    const sessionId = req.headers.get("mcp-session-id");

    if (req.method === "POST") {
      let body: unknown;
      try {
        body = await req.clone().json();
      } catch {
        return jsonRpcError(400, -32700, "Parse error: invalid JSON");
      }

      if (!sessionId && isInitializeRequest(body)) {
        let entry: SessionEntry | null = null;
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (sid) => {
            if (entry) sessions.set(sid, entry);
          },
          onsessionclosed: (sid) => {
            sessions.delete(sid);
          },
        });
        const server = buildAgentServer(agent, this.deps);
        entry = { server, transport, lastSeen: Date.now() };
        // Before connect(): the SDK chains onto whatever `onmessage` is already installed.
        this.deps.logger?.attach(agent, transport);
        await server.connect(transport);
        return transport.handleRequest(req, { parsedBody: body });
      }

      if (!sessionId) {
        return jsonRpcError(400, -32000, "Bad Request: missing mcp-session-id header (send initialize first)");
      }
      const entry = sessions.get(sessionId);
      if (!entry) return jsonRpcError(404, -32001, "Session not found — re-initialize");
      entry.lastSeen = Date.now();
      return entry.transport.handleRequest(req, { parsedBody: body });
    }

    // GET (SSE notification stream) and DELETE (session termination)
    if (!sessionId) return jsonRpcError(400, -32000, "Bad Request: missing mcp-session-id header");
    const entry = sessions.get(sessionId);
    if (!entry) return jsonRpcError(404, -32001, "Session not found — re-initialize");
    entry.lastSeen = Date.now();
    const res = await entry.transport.handleRequest(req);
    return req.method === "GET" ? primeSseResponse(res) : res;
  }

  /**
   * Fan out list_changed to every live session of agents that have `serverId` enabled — share
   * recipients included, since their per-agent switches are ordinary matrix rows.
   */
  notifyChanged(serverId: number, kind: ChangedKind): void {
    for (const agentId of agentsUsingServer(this.deps.db, serverId)) this.notifyAgent(agentId, kind);
  }

  /** Fan out list_changed to every live session of one agent (all kinds if omitted). */
  notifyAgent(agentId: number, kind?: ChangedKind): void {
    const sessions = this.sessions.get(agentId);
    if (!sessions) return;
    const kinds: ChangedKind[] = kind ? [kind] : ["tools", "prompts", "resources"];
    for (const entry of sessions.values()) {
      for (const k of kinds) {
        const send =
          k === "tools"
            ? entry.server.sendToolListChanged()
            : k === "prompts"
              ? entry.server.sendPromptListChanged()
              : entry.server.sendResourceListChanged();
        void send.catch(() => {});
      }
    }
  }

  notifyAllAgents(kind?: ChangedKind): void {
    for (const agentId of this.sessions.keys()) this.notifyAgent(agentId, kind);
  }

  /** Close and forget all sessions for an agent (e.g. on delete / token rotate). */
  async dropAgentSessions(agentId: number): Promise<void> {
    const sessions = this.sessions.get(agentId);
    if (!sessions) return;
    for (const entry of sessions.values()) {
      await entry.transport.close().catch(() => {});
    }
    this.sessions.delete(agentId);
  }

  async stopAll(): Promise<void> {
    if (this.gcTimer) clearInterval(this.gcTimer);
    for (const sessions of this.sessions.values()) {
      for (const entry of sessions.values()) await entry.transport.close().catch(() => {});
    }
    this.sessions.clear();
  }
}
