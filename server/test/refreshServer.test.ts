import fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { eq } from "drizzle-orm";
import { buildAgentServer, META_TOOL_REFRESH_SERVER, type AgentServerDeps } from "../src/core/agentServerFactory.js";
import { UpstreamConnection, type RefreshResult } from "../src/core/upstreamConnection.js";
import type { UpstreamManager } from "../src/core/upstreamManager.js";
import { createUser, defaultUserId } from "../src/core/users.js";
import { userScope } from "../src/core/userScope.js";
import { closeDb, initDb, type Db } from "../src/db/index.js";
import { agents, agentServers, servers, shares, type ServerRow } from "../src/db/schema.js";
import { encrypt, loadOrCreateKey } from "../src/lib/crypto.js";

async function waitFor(pred: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = performance.now();
  while (!pred()) {
    if (performance.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((r) => setImmediate(r));
  }
}

describe("UpstreamConnection.refresh", () => {
  let http: Server;
  let url: string;
  let conn: UpstreamConnection;
  let changed: string[];

  /** What the fake upstream does; tests change it mid-flight. */
  let up: {
    tools: Record<string, string>;
    stateful: boolean;
    /** Answer every request with this status. */
    status?: number;
    /** Leave tools/list unanswered. */
    hang: boolean;
    methods: string[];
    release: () => void;
  };
  let sessions: Map<string, StreamableHTTPServerTransport>;

  function mcpServer(): McpServer {
    const mcp = new McpServer({ name: "fake", version: "1.0.0" });
    for (const [name, description] of Object.entries(up.tools)) {
      mcp.registerTool(name, { description }, async () => {
        if (name === "slow") await new Promise<void>((resolve) => (up.release = resolve));
        return { content: [{ type: "text", text: `${name} done` }] };
      });
    }
    return mcp;
  }

  beforeEach(async () => {
    changed = [];
    sessions = new Map();
    up = { tools: { ping: "pong" }, stateful: false, hang: false, methods: [], release: () => {} };
    http = createServer(async (req, res) => {
      if (req.method !== "POST") return void res.writeHead(405).end();
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      up.methods.push(body.method);
      if (up.status) return void res.writeHead(up.status).end("nope");
      if (up.hang && body.method === "tools/list") return;

      const sid = req.headers["mcp-session-id"] as string | undefined;
      let transport = sid ? sessions.get(sid) : undefined;
      if (sid && !transport) return void res.writeHead(404).end("Session not found");
      if (!transport) {
        const fresh = new StreamableHTTPServerTransport({
          sessionIdGenerator: up.stateful ? () => crypto.randomUUID() : undefined,
          enableJsonResponse: true,
          onsessioninitialized: (id) => void sessions.set(id, fresh),
        });
        await mcpServer().connect(fresh);
        transport = fresh;
      }
      await transport.handleRequest(req, res, body);
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
    conn = new UpstreamConnection({ id: 1, slug: "footage", type: "http", url, authType: "none" } as ServerRow, {
      onCachesChanged: (_id, kind) => changed.push(kind),
      onStateChanged: () => {},
      makeOAuthProvider: () => {
        throw new Error("no oauth");
      },
      wrapStdio: () => {
        throw new Error("no stdio");
      },
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    up.release();
    await conn.stop();
    http.closeAllConnections();
    await new Promise((r) => http.close(r));
  });

  async function start(): Promise<void> {
    conn.start();
    await waitFor(() => conn.state === "connected");
    changed.length = 0;
    up.methods.length = 0;
  }

  /** Move the clock past the reconnect cooldown, leaving real timers alone. */
  function skipCooldown(): void {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11_000 });
  }

  it("reports what a stateless server added, removed and changed, on the same connection", async () => {
    up.tools = { ping: "pong", old: "going away" };
    await start();
    up.tools = { ping: "pong, but louder", contact_sheet: "new" };

    expect(await conn.refresh()).toEqual({
      reconnected: false,
      toolsAdded: ["contact_sheet"],
      toolsRemoved: ["old"],
      toolsUpdated: ["ping"],
    });
    expect(conn.toolsCache.map((t) => t.name)).toEqual(["ping", "contact_sheet"]);
    expect(changed).toEqual(["tools"]);
    expect(up.methods).toEqual(["tools/list"]);
  });

  it("tells agents nothing when nothing changed", async () => {
    await start();
    expect(await conn.refresh()).toMatchObject({ toolsAdded: [], toolsRemoved: [], toolsUpdated: [] });
    expect(changed).toEqual([]);
  });

  it("leaves another agent's running call alone", async () => {
    up.tools = { slow: "takes a while" };
    await start();
    const running = conn.callTool("slow", {}, {});
    await waitFor(() => up.methods.includes("tools/call"));

    up.tools = { slow: "takes a while", extra: "new" };
    expect((await conn.refresh()).toolsAdded).toEqual(["extra"]);
    up.release();
    expect((await running).content).toEqual([{ type: "text", text: "slow done" }]);
  });

  it("shares one refresh between agents that ask at the same time", async () => {
    await start();
    const results = await Promise.all([conn.refresh(), conn.refresh(), conn.refresh()]);
    expect(up.methods).toEqual(["tools/list"]);
    expect(results[1]).toBe(results[0]);
  });

  it("opens a new session when the server restarted and forgot the old one, at most once per cooldown", async () => {
    up.stateful = true;
    await start();
    sessions.clear();
    up.tools = { ping: "pong", extra: "new" };

    expect((await conn.refresh()).failure?.kind).toBe("cooldown"); // it only just connected
    expect(up.methods).not.toContain("initialize");

    skipCooldown();
    expect(await conn.refresh()).toMatchObject({ reconnected: true, toolsAdded: ["extra"] });
    expect(conn.state).toBe("connected");

    sessions.clear();
    expect((await conn.refresh()).failure?.kind).toBe("cooldown");
  });

  it("keeps the connection and the known tools when the server only fails to answer", async () => {
    await start();
    skipCooldown();
    up.status = 404; // no session to lose, so this is not a reason to reconnect
    const result = await conn.refresh();
    expect(result).toMatchObject({ reconnected: false, toolsRemoved: [], failure: { kind: "failed" } });
    expect(result.failure!.detail).toContain("nope");
    expect(conn.state).toBe("connected");
    expect(conn.toolsCache.map((t) => t.name)).toEqual(["ping"]);
    expect(up.methods).not.toContain("initialize");
  });

  it("gives up on a server that never answers", async () => {
    await start();
    up.hang = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const refresh = conn.refresh();
    await waitFor(() => up.methods.includes("tools/list"));
    vi.advanceTimersByTime(15_000);
    expect((await refresh).failure).toEqual({ kind: "failed", detail: "the server didn't list its tools within 15s" });
  });

  it("brings a server that was down back without waiting for the next retry", async () => {
    up.status = 500;
    conn.start();
    await waitFor(() => conn.state === "backoff");
    expect((await conn.refresh()).failure?.kind).toBe("cooldown");

    up.status = undefined;
    skipCooldown();
    expect(await conn.refresh()).toMatchObject({ reconnected: true, toolsAdded: ["ping"] });
  });

  it("doesn't contact a server that is waiting to be authorized", async () => {
    conn.state = "needs_auth"; // retrying would replace the pending authorization a person may be completing
    expect((await conn.refresh()).failure?.kind).toBe("needs_auth");
    expect(up.methods).toEqual([]);
  });
});

describe(META_TOOL_REFRESH_SERVER, () => {
  let tmp: string;
  let db: Db;
  let deps: AgentServerDeps;
  let refresh: ReturnType<typeof vi.fn>;
  let conn: { state: string; refresh: typeof refresh } & Record<"toolsCache" | "promptsCache" | "resourcesCache", unknown[]>;
  const quiet: RefreshResult = { reconnected: false, toolsAdded: [], toolsRemoved: [], toolsUpdated: [] };
  const now = Date.now();

  function addServer(slug: string, extra: Partial<ServerRow> = {}): number {
    return db
      .insert(servers)
      .values({ userId: defaultUserId(db), slug, name: slug, type: "http", url: "https://x.test/mcp", createdAt: now, updatedAt: now, ...extra })
      .returning()
      .get().id;
  }

  function addAgent(slug: string, userId: number, serverIds: number[]): void {
    const id = db
      .insert(agents)
      .values({ userId, slug, name: slug, role: "standard", tokenEnc: encrypt("t"), createdAt: now })
      .returning()
      .get().id;
    for (const serverId of serverIds) db.insert(agentServers).values({ agentId: id, serverId, enabled: true }).run();
  }

  async function connect(slug: string): Promise<Client> {
    const server = buildAgentServer(db.select().from(agents).where(eq(agents.slug, slug)).get()!, deps);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(b), client.connect(a)]);
    return client;
  }

  async function call(agent: string, slug: string): Promise<{ text: string; isError?: boolean }> {
    const client = await connect(agent);
    const res = (await client.callTool({ name: META_TOOL_REFRESH_SERVER, arguments: { server_slug: slug } })) as any;
    return { text: res.content[0].text, isError: res.isError };
  }

  let footage: number;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-refresh-"));
    loadOrCreateKey(tmp);
    db = initDb(tmp);
    footage = addServer("footage");
    addServer("secret");
    addAgent("helper", defaultUserId(db), [footage]);
    refresh = vi.fn(async () => quiet);
    conn = { state: "connected", toolsCache: [{ name: "a", inputSchema: { type: "object" } }], promptsCache: [], resourcesCache: [], refresh };
    deps = {
      db,
      manager: { get: () => conn } as unknown as UpstreamManager,
      version: "test",
      notifyAgent: vi.fn(),
      reconcile: async () => {},
      probe: async () => "none",
    };
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("is offered to a standard agent, also when server requests are switched off", async () => {
    userScope(db, defaultUserId(db)).settings.set("allowServerRequests", false);
    const client = await connect("helper");
    expect((await client.listTools()).tools.map((t) => t.name)).toContain(META_TOOL_REFRESH_SERVER);
    expect(client.getInstructions()).toContain(META_TOOL_REFRESH_SERVER);
  });

  it("reports the changes under the names the agent calls", async () => {
    refresh.mockResolvedValue({ ...quiet, toolsAdded: ["new"], toolsRemoved: ["old"], toolsUpdated: ["a"] });
    const res = await call("helper", "footage");
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.text)).toEqual({
      slug: "footage",
      state: "connected",
      reconnected: false,
      toolCount: 1,
      toolsAdded: ["footage__new"],
      toolsRemoved: ["footage__old"],
      toolsUpdated: ["footage__a"],
    });
  });

  it("says why it failed, without a tool diff when the server is down", async () => {
    conn.state = "backoff";
    refresh.mockResolvedValue({ ...quiet, toolsRemoved: ["a"], failure: { kind: "failed", detail: "ECONNREFUSED" } });
    const res = await call("helper", "footage");
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.text)).toMatchObject({ state: "backoff", error: "The refresh failed: ECONNREFUSED" });
    expect(res.text).not.toContain("toolsRemoved");
  });

  it("explains that a local server's new code needs a restart", async () => {
    db.update(servers).set({ type: "stdio" }).where(eq(servers.id, footage)).run();
    expect(JSON.parse((await call("helper", "footage")).text).note).toMatch(/needs a restart/);
  });

  it("answers for a server the agent doesn't have exactly as for one that doesn't exist", async () => {
    const secret = await call("helper", "secret");
    const nope = await call("helper", "nope");
    expect(secret.isError).toBe(true);
    expect(secret.text.replace("secret", "nope")).toBe(nope.text);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("refuses a disabled server", async () => {
    db.update(servers).set({ enabled: false }).where(eq(servers.id, footage)).run();
    const res = await call("helper", "footage");
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/disabled/);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("works on a share by its alias, keeping the owner's error out of the answer", async () => {
    const bob = createUser(db, { username: "bob" });
    db.insert(shares).values({ serverId: footage, recipientUserId: bob.id, alias: "carl-footage", status: "accepted", createdAt: now }).run();
    addAgent("bobs", bob.id, [footage]);

    refresh.mockResolvedValue({ ...quiet, toolsAdded: ["new"] });
    expect(JSON.parse((await call("bobs", "carl-footage")).text).toolsAdded).toEqual(["carl-footage__new"]);

    for (const kind of ["failed", "cooldown", "needs_auth"] as const) {
      refresh.mockResolvedValue({ ...quiet, failure: { kind, detail: "https://private.test/?token=abc" } });
      const res = await call("bobs", "carl-footage");
      expect(res.isError).toBe(true);
      expect(res.text).not.toContain("private.test");
      expect(res.text).toContain("who shares this server");
    }
  });
});
