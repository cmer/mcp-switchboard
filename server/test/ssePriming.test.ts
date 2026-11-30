import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Hono } from "hono";
import { closeDb, initDb, type Db } from "../src/db/index.js";
import { agents, type AgentRow } from "../src/db/schema.js";
import { defaultUserId } from "../src/core/users.js";
import { SwitchboardHub } from "../src/core/switchboardHub.js";
import type { UpstreamManager } from "../src/core/upstreamManager.js";
import { createMcpApp } from "../src/http/app.js";
import type { AppContext } from "../src/http/context.js";
import { AgentOAuthStore } from "../src/oauth/agentOAuth.js";
import { encrypt, loadOrCreateKey } from "../src/lib/crypto.js";

const BASE = "https://sb.example.com";
const TOKEN = "test-agent-token";

let tmp: string;
let db: Db;
let app: Hono;
let hub: SwitchboardHub;
let agent: AgentRow;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-sse-prime-"));
  loadOrCreateKey(tmp);
  db = initDb(tmp);
  const userId = defaultUserId(db);
  agent = db
    .insert(agents)
    .values({ userId, slug: "antigravity", name: "Antigravity", role: "standard", tokenEnc: encrypt(TOKEN), createdAt: Date.now() })
    .returning()
    .get();

  const manager = {
    get: () => undefined,
    reconcile: async () => {},
  } as unknown as UpstreamManager;
  hub = new SwitchboardHub({ db, manager, version: "0.0.0-test" });
  const ctx = {
    db,
    hub,
    agentOAuth: new AgentOAuthStore(db),
  } as unknown as AppContext;
  app = createMcpApp(ctx);
});

afterEach(async () => {
  await hub.stopAll();
  closeDb(db);
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function initSession(): Promise<string> {
  const res = await app.request(`${BASE}/mcp/antigravity`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    }),
  });
  expect(res.status).toBe(200);
  const sid = res.headers.get("mcp-session-id");
  expect(sid).toBeTruthy();
  return sid!;
}

function openGetStream(sid: string, accept = "text/event-stream") {
  return app.request(`${BASE}/mcp/antigravity`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: accept,
      "Mcp-Session-Id": sid,
    },
  });
}

describe("standalone GET SSE stream priming", () => {
  it("flushes an initial SSE comment immediately so reverse proxies do not buffer 200 headers", async () => {
    const sid = await initSession();
    const res = await openGetStream(sid);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    // Must arrive right away without waiting for the 15s SDK keepalive timer.
    const first = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for SSE primer")), 500)),
    ]);
    expect(first.done).toBe(false);
    expect(decoder.decode(first.value)).toBe(": connected\n\n");

    // Subsequent server-initiated notifications still flow through the primed stream.
    hub.notifyAgent(agent.id, "tools");
    const second = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for notification")), 500)),
    ]);
    expect(second.done).toBe(false);
    expect(decoder.decode(second.value)).toContain("notifications/tools/list_changed");

    await reader.cancel();
  });

  it("propagates stream cancellation to the SDK transport so a client can reconnect without 409", async () => {
    const sid = await initSession();
    const first = await openGetStream(sid);
    expect(first.status).toBe(200);

    // While the first stream is open, a second GET is still rejected with 409 JSON (not wrapped).
    const conflict = await openGetStream(sid);
    expect(conflict.status).toBe(409);
    expect(conflict.headers.get("content-type")).toContain("application/json");

    // Cancelling the wrapped stream frees the SDK's standalone stream slot.
    await first.body!.cancel();

    const reconnect = await openGetStream(sid);
    expect(reconnect.status).toBe(200);
    const reader = reconnect.body!.getReader();
    const chunk = await reader.read();
    expect(new TextDecoder().decode(chunk.value)).toBe(": connected\n\n");
    await reader.cancel();
  });

  it("leaves non-SSE error responses untouched", async () => {
    const sid = await initSession();
    const res = await openGetStream(sid, "application/json");
    expect(res.status).toBe(406);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = await res.json();
    expect(body).toMatchObject({ jsonrpc: "2.0", error: { code: -32000 } });
  });
});
