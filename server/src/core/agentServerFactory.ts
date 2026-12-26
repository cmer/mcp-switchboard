import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type Prompt,
  type Resource,
  type ServerNotification,
  type ServerRequest,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { AgentRow } from "../db/schema.js";
import { parseImport, type ParsedServer } from "../lib/importParser.js";
import { schemaToTs } from "../lib/schemaToTs.js";
import {
  addServers,
  fileServerRequest,
  requestServerSummary,
  setMatrix,
  type AdminDeps,
} from "./adminActions.js";
import { agentReach, type AgentReach, type LiveTarget, type Reachable } from "./agentReach.js";
import { userScope } from "./userScope.js";
import { nsName, nsResourceUri, parseNsName, parseNsResourceUri } from "./namespace.js";
import type { RequestLogger } from "./requestLogger.js";
import type { RefreshFailure } from "./upstreamConnection.js";
import { paginate, searchTools, suggest, type SearchableTool } from "./toolSearch.js";

/**
 * Extends `AdminDeps` because the management meta-tools mutate the switchboard.
 * Its `notifyAgent` / `reconcile` callbacks are patched in from index.ts once
 * the hub exists — the hub builds these servers, so it can't be injected.
 */
export interface AgentServerDeps extends AdminDeps {
  version: string;
  /** Optional so tests can build agent servers without a logger. */
  logger?: RequestLogger;
}

export const META_TOOL_LIST_SERVERS = "switchboard__list_servers";
export const META_TOOL_ADD_SERVER = "switchboard__add_server";
export const META_TOOL_ASSIGN_SERVER = "switchboard__assign_server";
export const META_TOOL_LIST_AGENTS = "switchboard__list_agents";
export const META_TOOL_SERVER_STATUS = "switchboard__server_status";
export const META_TOOL_RESTART_SERVER = "switchboard__restart_server";
export const META_TOOL_REFRESH_SERVER = "switchboard__refresh_server";
export const META_TOOL_REQUEST_SERVER = "switchboard__request_server";
export const META_TOOL_REQUEST_STATUS = "switchboard__request_status";
export const META_TOOL_SEARCH_TOOLS = "switchboard__search_tools";
export const META_TOOL_DESCRIBE_TOOLS = "switchboard__describe_tools";
export const META_TOOL_CALL_TOOL = "switchboard__call_tool";

/** Every switchboard-owned tool is prefixed with the reserved slug, which no server may take. */
export const META_TOOL_PREFIX = "switchboard__";

/** Only manager agents see or may call these. */
const MANAGEMENT_TOOLS: Tool[] = [
  {
    name: META_TOOL_ADD_SERVER,
    description:
      "Register a new MCP server on the switchboard from a pasted config: a `claude mcp add …` line, an `mcpServers` JSON blob, or a single server object. Remote (http/sse) servers are created immediately; local stdio servers are filed as a request for the admin to approve, because running a command on the host needs a human. By default the new server is enabled for the calling agent, whose tool list updates in this same session.",
    inputSchema: {
      type: "object",
      properties: {
        config: {
          type: "string",
          description: "The config to import, exactly as found in a README (CLI line or JSON, code fences allowed).",
        },
        enable_for: {
          type: "array",
          items: { type: "string" },
          description: "Agent slugs to enable the new servers for. Defaults to the calling agent.",
        },
      },
      required: ["config"],
    },
  },
  {
    name: META_TOOL_ASSIGN_SERVER,
    description:
      "Enable or disable one server for one agent in the switchboard matrix. The target agent's live sessions are notified immediately.",
    inputSchema: {
      type: "object",
      properties: {
        server_slug: { type: "string", description: "Server slug (the tool-name prefix)." },
        agent_slug: { type: "string", description: "Agent slug, as listed by switchboard__list_agents." },
        enabled: { type: "boolean", description: "true to grant the server, false to revoke it." },
      },
      required: ["server_slug", "agent_slug", "enabled"],
    },
  },
  {
    name: META_TOOL_LIST_AGENTS,
    description:
      "List the agents configured on this switchboard: slug, name, role, and which servers each has enabled. Never returns tokens.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: META_TOOL_SERVER_STATUS,
    description:
      "Diagnose one server: connection state, last error, tool/prompt/resource counts, and recent stderr for local servers. Use it after adding a server that isn't working.",
    inputSchema: {
      type: "object",
      properties: { server_slug: { type: "string", description: "Server slug (the tool-name prefix)." } },
      required: ["server_slug"],
    },
  },
  {
    name: META_TOOL_RESTART_SERVER,
    description:
      "Restart one of your own servers and wait for it to come back: a local server relaunches its command (picking up new code), a remote one reconnects and re-fetches its tools, prompts and resources. Returns the new state and which tools were added or removed. Every agent using the server drops its in-flight calls, and their tool lists update automatically. Servers shared with you can only be restarted by their owner. If you only need a server's current tool list, use switchboard__refresh_server, which drops nothing.",
    inputSchema: {
      type: "object",
      properties: { server_slug: { type: "string", description: "Server slug (the tool-name prefix)." } },
      required: ["server_slug"],
    },
  },
];

const MANAGEMENT_TOOL_NAMES = new Set(MANAGEMENT_TOOLS.map((t) => t.name));

/** Every agent gets these, unless the admin switched requests off. */
const REQUEST_TOOLS: Tool[] = [
  {
    name: META_TOOL_REQUEST_SERVER,
    description:
      "Ask the switchboard admin to add an MCP server. Include `config` (a `claude mcp add …` line, an `mcpServers` JSON blob, or a single server object) when you have one — otherwise describe what you need in `reason` alone. Returns immediately with a request id; nothing runs until a human approves. If it is approved, the new tools appear in this session automatically.",
    inputSchema: {
      type: "object",
      properties: {
        config: {
          type: "string",
          description: "Optional config to import, exactly as found in a README (CLI line or JSON, code fences allowed).",
        },
        reason: {
          type: "string",
          description: "Why you need this server — the admin reads this when deciding.",
        },
      },
      required: ["reason"],
    },
  },
  {
    name: META_TOOL_REQUEST_STATUS,
    description:
      "Check the requests you filed with switchboard__request_server: status (pending/approved/denied) and the admin's note if there is one. Returns only this agent's own requests, newest first.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "number", description: "A single request id. Omit for all of this agent's requests." } },
    },
  },
];

const REQUEST_TOOL_NAMES = new Set(REQUEST_TOOLS.map((t) => t.name));

/** Shown to every agent in both modes: the roster is how a model picks between similar servers. */
const LIST_SERVERS_TOOL: Tool = {
  name: META_TOOL_LIST_SERVERS,
  description:
    "List the MCP servers behind this switchboard for this agent: slug (the tool-name prefix), what each server/account is for, connection status, and tool count. Call this when unsure which server's tools to use — e.g. which of several connected accounts of the same service.",
  inputSchema: { type: "object", properties: {} },
};

/**
 * Every agent gets this, with no approval: it can't cut another agent's calls or start new code (see
 * `UpstreamConnection.refresh`), and without it a server that can't send `list_changed` stays stale.
 */
const REFRESH_SERVER_TOOL: Tool = {
  name: META_TOOL_REFRESH_SERVER,
  description:
    "Refresh one server's tools, prompts and resources when its list looks out of date, e.g. a tool you expect is missing after the server was updated. Runs at once and drops no running calls: it re-reads the lists, reconnecting only if the connection is down. A running local server isn't relaunched, so it keeps its current code. Returns the tools added, removed and updated, or why it failed.",
  inputSchema: {
    type: "object",
    properties: { server_slug: { type: "string", description: "Server slug (the tool-name prefix)." } },
    required: ["server_slug"],
  },
};

/**
 * Lean mode's whole tool surface: instead of proxying every upstream tool, the agent gets a
 * constant three-call loop (search → describe → call). Descriptions stay terse because these
 * three are re-sent on every `tools/list`, which is exactly the cost lean mode exists to cut.
 */
const LEAN_TOOLS: Tool[] = [
  {
    name: META_TOOL_SEARCH_TOOLS,
    description:
      'Search this agent\'s available tools by intent, e.g. "create calendar event" or "list github issues". Returns ranked matches; then call switchboard__describe_tools before calling one.',
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Short intent phrase. Required unless `server` is given." },
        server: {
          type: "string",
          description: "Restrict to one server slug (see the roster). With an empty query, enumerates that server's tools.",
        },
        limit: { type: "number", description: "Max results, default 10, cap 25." },
        offset: { type: "number", description: "Pagination offset from a previous nextOffset." },
      },
    },
  },
  {
    name: META_TOOL_DESCRIBE_TOOLS,
    description:
      "Get full details for tools found via switchboard__search_tools: description and input/output shapes as compact TypeScript.",
    inputSchema: {
      type: "object",
      properties: {
        names: {
          type: "array",
          items: { type: "string" },
          description: 'Namespaced tool names, e.g. ["gmail__send_email"]. Max 8 per call.',
        },
      },
      required: ["names"],
    },
  },
  {
    name: META_TOOL_CALL_TOOL,
    description:
      'Call a tool by its namespaced name (from search results), e.g. { "name": "gmail__send_email", "arguments": { … } }.',
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Namespaced tool name: <server>__<tool>." },
        arguments: {
          type: "object",
          description: "Arguments matching the tool's inputType from switchboard__describe_tools.",
        },
      },
      required: ["name"],
    },
  },
];

const LEAN_TOOL_NAMES = new Set(LEAN_TOOLS.map((t) => t.name));

/** Search defaults: a page small enough to read, a cap small enough to stay cheap. */
const SEARCH_LIMIT_DEFAULT = 10;
const SEARCH_LIMIT_MAX = 25;
/** Descriptions are for triage in search results; the full text comes back from describe. */
const SEARCH_DESCRIPTION_CHARS = 160;
/** Describing more than a handful at once defeats the point of not listing everything. */
const DESCRIBE_MAX_NAMES = 8;

const STDIO_PENDING_NOTE =
  "stdio servers require admin approval — the admin will see this request in the web UI";

/** The agent's row as it is now, through its owner's scope. */
function currentAgent(deps: AgentServerDeps, agent: AgentRow): AgentRow | undefined {
  return userScope(deps.db, agent.userId).agents.get(agent.id);
}

/** Read from the db on every call so a role toggle in the UI applies to sessions that are already live. */
function agentRole(deps: AgentServerDeps, agent: AgentRow): string {
  return currentAgent(deps, agent)?.role ?? "standard";
}

/** Same freshness argument as the role: a mode toggle in the UI must apply to sessions already live. */
function toolMode(deps: AgentServerDeps, agent: AgentRow): "full" | "lean" {
  return currentAgent(deps, agent)?.toolMode ?? "full";
}

/** This agent's reach, with live connections: the only way from a name to a server. */
function reachOf(deps: AgentServerDeps, agent: AgentRow): AgentReach {
  return agentReach(deps.db, agent, deps.manager);
}

/**
 * Same freshness argument as the role: read per call so the Settings toggle hits live sessions. The
 * owner's setting, not the instance's; off hides the request tools entirely.
 */
function requestsEnabled(deps: AgentServerDeps, userId: number): boolean {
  return userScope(deps.db, userId).settings.get("allowServerRequests");
}

function jsonContent(value: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/**
 * A mistake the model can recover from on its own (bad slug, no query) comes back as a tool
 * error, not a protocol error: the model reads the text and retries in the same turn.
 */
function errorContent(text: string): { content: { type: "text"; text: string }[]; isError: true } {
  return { content: [{ type: "text", text }], isError: true };
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new McpError(ErrorCode.InvalidParams, `"${key}" is required and must be a non-empty string`);
  }
  return value.trim();
}

/** Parse errors come back to the agent as a tool error so it can fix the config and retry. */
function parseConfigOrThrow(config: string): ParsedServer[] {
  try {
    return parseImport(config);
  } catch (err) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Could not parse config: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function addServerTool(deps: AgentServerDeps, agent: AgentRow, args: Record<string, unknown>) {
  const config = requireString(args, "config");
  const parsed = parseConfigOrThrow(config);

  const warnings: string[] = [];
  const requested = Array.isArray(args.enable_for)
    ? args.enable_for.filter((s): s is string => typeof s === "string")
    : [agent.slug];
  // Everything the tool creates or files belongs to the agent's owner; enable_for reaches only their agents.
  const scope = userScope(deps.db, agent.userId);
  const enableForAgentIds: number[] = [];
  for (const slug of requested) {
    const row = scope.agents.bySlug(slug);
    if (row) enableForAgentIds.push(row.id);
    else warnings.push(`Unknown agent slug "${slug}" — not enabled for it`);
  }

  // stdio = arbitrary command execution on the host: never created from a tool call,
  // whatever the caller's role. It goes to the human as a request instead.
  const remote = parsed.filter((p) => p.type !== "stdio");
  const results = await addServers(deps, scope, remote, { createdByAgentSlug: agent.slug, enableForAgentIds });

  let next = 0;
  const outcomes = parsed.map((p) => {
    if (p.type === "stdio") {
      const { id: requestId, escalated } = fileServerRequest(scope, {
        agentId: agent.id,
        agentSlug: agent.slug,
        kind: "add_server",
        payload: p,
        reason: `Filed automatically from ${META_TOOL_ADD_SERVER} by "${agent.slug}"`,
      });
      return { slug: p.slug, status: "pending_approval", requestId, escalated, note: STDIO_PENDING_NOTE };
    }
    const result = results[next++];
    if ("error" in result) return { slug: p.slug, status: "error", error: result.error };
    if (result.row.authType === "oauth") {
      return { slug: result.row.slug, status: "needs_auth", note: "authorize in the web UI at /servers" };
    }
    const conn = deps.manager.get(result.row.id);
    return {
      slug: result.row.slug,
      status: conn?.state === "connected" ? "connected" : "connecting",
      toolCount: conn?.toolsCache.length ?? 0,
    };
  });

  return jsonContent(warnings.length > 0 ? { servers: outcomes, warnings } : { servers: outcomes });
}

function pendingMessage(ids: number[]): string {
  const label = ids.length === 1 ? `Request #${ids[0]}` : `Requests ${ids.map((id) => `#${id}`).join(", ")}`;
  return `${label} pending — the admin will review it. Your tools will update automatically if approved.`;
}

function requestServerTool(deps: AgentServerDeps, agent: AgentRow, args: Record<string, unknown>) {
  const reason = requireString(args, "reason");
  const config = typeof args.config === "string" && args.config.trim() !== "" ? args.config.trim() : null;

  // One row per parsed server, so the admin approves each config on its own merits. They land in
  // the owner's queue, or the Admin's for a local command the owner can't run.
  const scope = userScope(deps.db, agent.userId);
  const ids = config
    ? parseConfigOrThrow(config).map(
        (payload) =>
          fileServerRequest(scope, { agentId: agent.id, agentSlug: agent.slug, kind: "add_server", payload, reason }).id,
      )
    : [fileServerRequest(scope, { agentId: agent.id, agentSlug: agent.slug, kind: "freeform", reason }).id];

  return jsonContent({ requestIds: ids, message: pendingMessage(ids) });
}

function requestStatusTool(deps: AgentServerDeps, agent: AgentRow, args: Record<string, unknown>) {
  // Slug fallback covers rows filed before an agent was recreated; never widens past this agent.
  const rows = userScope(deps.db, agent.userId)
    .requests.forAgent(agent)
    .filter((row) => typeof args.id !== "number" || row.id === args.id);
  return jsonContent(
    rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      status: row.status,
      reason: row.reason,
      resolutionNote: row.resolutionNote,
      createdAt: row.createdAt,
      resolvedAt: row.resolvedAt,
      server: requestServerSummary(row),
    })),
  );
}

function assignServerTool(deps: AgentServerDeps, agent: AgentRow, args: Record<string, unknown>) {
  const serverSlug = requireString(args, "server_slug");
  const agentSlug = requireString(args, "agent_slug");
  if (typeof args.enabled !== "boolean") {
    throw new McpError(ErrorCode.InvalidParams, '"enabled" is required and must be a boolean');
  }
  // The owner's own servers and accepted shares (by alias), for the owner's own agents. For a share
  // this flips the recipient's own matrix row; the shared server itself is never touched.
  const scope = userScope(deps.db, agent.userId);
  const server = scope.matrix.switchable().find((s) => s.name === serverSlug);
  if (!server) {
    throw new McpError(ErrorCode.InvalidParams, `Unknown server "${serverSlug}" — call ${META_TOOL_LIST_SERVERS}`);
  }
  const target = scope.agents.bySlug(agentSlug);
  if (!target) {
    throw new McpError(ErrorCode.InvalidParams, `Unknown agent "${agentSlug}" — call ${META_TOOL_LIST_AGENTS}`);
  }
  setMatrix(deps, scope, target.id, server.serverId, args.enabled);
  return jsonContent({ serverSlug: server.name, agentSlug: target.slug, enabled: args.enabled });
}

function listAgentsTool(deps: AgentServerDeps, agent: AgentRow) {
  // Deliberately its own projection: the REST serializer returns decrypted tokens. Owner's agents only.
  const rows = userScope(deps.db, agent.userId).agents.list();
  return jsonContent(
    rows.map((a) => ({
      slug: a.slug,
      name: a.name,
      role: a.role,
      servers: agentReach(deps.db, a)
        .list()
        .map((s) => s.name),
    })),
  );
}

function serverStatusTool(deps: AgentServerDeps, agent: AgentRow, args: Record<string, unknown>) {
  const slug = requireString(args, "server_slug");
  const scope = userScope(deps.db, agent.userId);
  const named = scope.matrix.switchable().find((s) => s.name === slug);
  if (!named) throw new McpError(ErrorCode.InvalidParams, `Unknown server "${slug}" — call ${META_TOOL_LIST_SERVERS}`);
  const conn = deps.manager.get(named.serverId);
  if (named.sharedBy !== undefined) {
    // Someone else's server: status and counts only. Its errors and stderr can carry the owner's
    // URLs, paths and tokens, so they never cross over.
    return jsonContent({
      slug: named.name,
      name: named.serverName,
      sharedBy: named.sharedBy,
      state: named.available ? (conn?.state ?? "connecting") : "unavailable",
      toolCount: conn?.toolsCache.length ?? 0,
      promptCount: conn?.promptsCache.length ?? 0,
      resourceCount: conn?.resourcesCache.length ?? 0,
    });
  }
  const row = scope.servers.get(named.serverId)!;
  return jsonContent({
    slug: row.slug,
    name: row.name,
    type: row.type,
    enabled: row.enabled,
    state: row.enabled ? (conn?.state ?? "connecting") : "disabled",
    lastError: conn?.lastError ?? null,
    toolCount: conn?.toolsCache.length ?? 0,
    promptCount: conn?.promptsCache.length ?? 0,
    resourceCount: conn?.resourcesCache.length ?? 0,
    ...(row.type === "stdio" ? { stderr: conn?.stderrLog.toArray().slice(-20) ?? [] } : {}),
  });
}

/** Long enough for a local server to spawn and list its tools; past it the agent can poll server_status. */
const RESTART_SETTLE_MS = 15_000;

async function restartServerTool(deps: AgentServerDeps, agent: AgentRow, args: Record<string, unknown>) {
  const slug = requireString(args, "server_slug");
  const scope = userScope(deps.db, agent.userId);
  const named = scope.matrix.switchable().find((s) => s.name === slug);
  if (!named) throw new McpError(ErrorCode.InvalidParams, `Unknown server "${slug}" — call ${META_TOOL_LIST_SERVERS}`);
  // A recipient can't restart a share: it would cut the owner's and every other recipient's calls.
  if (named.sharedBy !== undefined) {
    return errorContent(`"${slug}" is shared by ${named.sharedBy}; only its owner can restart it.`);
  }
  const row = scope.servers.get(named.serverId)!;
  if (!row.enabled) return errorContent(`"${slug}" is disabled — enable it in the switchboard web UI first.`);

  const before = new Set(deps.manager.get(row.id)?.toolsCache.map((t) => t.name) ?? []);
  if (!(await deps.manager.restart(row.id))) {
    return errorContent(`"${slug}" is not running on the switchboard, so there is nothing to restart.`);
  }
  const conn = deps.manager.get(row.id)!;
  await conn.waitUntilSettled(RESTART_SETTLE_MS);

  const after = new Set(conn.toolsCache.map((t) => t.name));
  const connected = conn.state === "connected";
  return jsonContent({
    slug: row.slug,
    state: conn.state,
    lastError: conn.lastError,
    toolCount: conn.toolsCache.length,
    promptCount: conn.promptsCache.length,
    resourceCount: conn.resourcesCache.length,
    // Only a connected server's list is fresh; mid-backoff the caches are empty, not changed.
    ...(connected
      ? {
          toolsAdded: [...after].filter((n) => !before.has(n)).map((n) => nsName(row.slug, n)),
          toolsRemoved: [...before].filter((n) => !after.has(n)).map((n) => nsName(row.slug, n)),
        }
      : {}),
    ...(!connected && row.type === "stdio" ? { stderr: conn.stderrLog.toArray().slice(-20) } : {}),
    ...(conn.state === "connecting"
      ? { note: `Still connecting after ${RESTART_SETTLE_MS / 1000}s — check ${META_TOOL_SERVER_STATUS} shortly.` }
      : {}),
  });
}

async function refreshServerTool(reach: AgentReach, args: Record<string, unknown>) {
  const slug = requireString(args, "server_slug");
  const server = reach.list().find((s) => s.name === slug);
  if (!server) return unknownServer(reach, slug);
  if (!server.enabled) return errorContent(`"${slug}" is disabled — a person has to enable it in the switchboard web UI.`);
  const conn = reach.resolve(slug)?.conn;
  if (!conn) return errorContent(`"${slug}" is not running on the switchboard.`);

  const result = await conn.refresh();
  const { failure } = result;
  const own = server.sharedBy === undefined;
  const names = (tools: string[]) => tools.map((n) => nsName(slug, n));
  const unchanged = result.toolsAdded.length + result.toolsRemoved.length + result.toolsUpdated.length === 0;
  const content = jsonContent({
    slug,
    state: conn.state,
    ...(failure ? { error: refreshError(failure, server) } : { reconnected: result.reconnected }),
    toolCount: conn.toolsCache.length,
    // Mid-backoff the lists are empty, not changed.
    ...(conn.state === "connected"
      ? {
          toolsAdded: names(result.toolsAdded),
          toolsRemoved: names(result.toolsRemoved),
          toolsUpdated: names(result.toolsUpdated),
        }
      : {}),
    ...(!failure && unchanged && own && server.type === "stdio" && !result.reconnected
      ? { note: "This local server is still running the code it started with. New code needs a restart, by a manager agent or in the switchboard web UI." }
      : {}),
  });
  return failure ? { ...content, isError: true } : content;
}

/** Why a refresh failed. A share's own error can carry its owner's URLs, paths and tokens, so it stays out. */
function refreshError(failure: RefreshFailure, server: Reachable): string {
  const detail =
    server.sharedBy !== undefined
      ? `; ${server.sharedBy}, who shares this server, can see the details`
      : failure.detail
        ? `: ${failure.detail}`
        : "";
  switch (failure.kind) {
    case "needs_auth":
      return `The server has to be authorized again in the switchboard web UI${detail}`;
    case "cooldown":
      return `The server's connection is down and was tried moments ago; try again shortly${detail}`;
    default:
      return `The refresh failed${detail}`;
  }
}

/**
 * Prefix a tool/prompt description with the server's note so the model can
 * disambiguate same-named tools from different accounts (kept terse on purpose).
 */
export function annotateDescription(
  slug: string,
  serverDescription: string | null,
  description: string | undefined,
): string | undefined {
  if (!serverDescription) return description;
  return `(via ${slug}: ${serverDescription}) ${description ?? ""}`.trimEnd();
}

/** A received share says whose it is, so the model can tell the owner's account from the user's own. */
function rosterLine(s: Reachable): string {
  const from = s.sharedBy !== undefined ? ` (shared by ${s.sharedBy})` : "";
  return `- ${s.name}__* — ${s.serverName}${from}${s.description ? `: ${s.description}` : ""}`;
}

const REFRESH_HINT = `If a server was updated and its tools look missing or out of date, ${META_TOOL_REFRESH_SERVER} re-reads them.`;

function buildInstructions(deps: AgentServerDeps, agent: AgentRow): string {
  const rows = reachOf(deps, agent)
    .list()
    .filter((s) => s.enabled);
  const roster = rows.length === 0 ? "No servers are currently enabled for this agent." : rows.map(rosterLine).join("\n");
  // Lean mode's instructions carry the search→describe→call loop, because the tool list no
  // longer shows the model what is available.
  const lines =
    toolMode(deps, agent) === "lean"
      ? [
          "MCP Switchboard (lean mode): tools from multiple MCP servers are available by search, not listed upfront. Tool names are <server-slug>__<tool>.",
          "Workflow:",
          `1. ${META_TOOL_SEARCH_TOOLS} { query: "<intent + key nouns>" } — ranked matches.`,
          `2. ${META_TOOL_DESCRIBE_TOOLS} { names: [...] } — input/output shapes as TypeScript.`,
          `3. ${META_TOOL_CALL_TOOL} { name, arguments } — invoke the tool.`,
          `Search again with the \`server\` filter or a different phrasing if the first query misses. Call ${META_TOOL_LIST_SERVERS} for the roster and live status. ${REFRESH_HINT}`,
        ]
      : [
          "MCP Switchboard: aggregates multiple MCP servers. Tool and prompt names are prefixed with the upstream server slug as <server>__<name>; resource URIs as sb://<server>/….",
          "When several servers expose similar tools (e.g. multiple accounts of the same service), pick by prefix using the roster below.",
          `Call ${META_TOOL_LIST_SERVERS} for live status and details. ${REFRESH_HINT}`,
        ];
  if (requestsEnabled(deps, agent.userId)) {
    lines.push(
      `Need a server that isn't listed? ${META_TOOL_REQUEST_SERVER} files it for the admin to approve (paste the config if you have one); ${META_TOOL_REQUEST_STATUS} reads the verdict back.`,
    );
  }
  if (agentRole(deps, agent) === "manager") {
    lines.push(
      "",
      `Management: this agent may reconfigure the switchboard. ${META_TOOL_ADD_SERVER} registers a remote MCP server from a pasted config, ${META_TOOL_ASSIGN_SERVER} grants or revokes a server for an agent, ${META_TOOL_LIST_AGENTS} shows the agent roster, ${META_TOOL_SERVER_STATUS} diagnoses a server, and ${META_TOOL_RESTART_SERVER} restarts one (new upstream tools, or new code in a local server).`,
    );
  }
  lines.push("", "Servers:", roster);
  return lines.join("\n");
}

/**
 * A namespaced name → (target, bare name), through the agent's reach. A server the agent can't reach
 * gets the same error as one that doesn't exist, so an agent can't probe for other servers.
 */
function resolveOrThrow(reach: AgentReach, namespaced: string): { target: LiveTarget; name: string } {
  const parsed = parseNsName(namespaced);
  if (!parsed) {
    throw new McpError(ErrorCode.InvalidParams, `Unknown name "${namespaced}" (expected <server>__<name>)`);
  }
  const target = reach.resolve(parsed.slug);
  if (!target) throw new McpError(ErrorCode.InvalidParams, `Unknown server "${parsed.slug}"`);
  return { target, name: parsed.name };
}

/**
 * The catalog lean mode searches over, rebuilt per call: caches move (an upstream reconnects,
 * the matrix changes) and a stale search space would offer tools that can no longer be called.
 * Same projection as the full-mode tool list, minus the schemas.
 */
function searchSpace(reach: AgentReach): SearchableTool[] {
  const space: SearchableTool[] = [];
  for (const { server, conn } of reach.connected()) {
    for (const tool of conn.toolsCache) {
      space.push({
        name: nsName(server.name, tool.name),
        server: server.name,
        description: annotateDescription(server.name, server.description, tool.description),
      });
    }
  }
  return space;
}

/** Non-numbers (and NaN) behave as "not given" so a model passing `"10"` gets the default, not an error. */
function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function truncate(text: string | undefined, max: number): string | undefined {
  if (text === undefined) return undefined;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Valid slugs come from this agent's own roster: an unknown slug never reveals another agent's servers. */
function unknownServer(reach: AgentReach, slug: string) {
  const valid = enabledNames(reach);
  return errorContent(
    valid.length === 0
      ? `Unknown server "${slug}" — no servers are enabled for this agent.`
      : `Unknown server "${slug}" — this agent's servers are: ${valid.join(", ")}.`,
  );
}

function enabledNames(reach: AgentReach): string[] {
  return reach
    .list()
    .filter((s) => s.enabled)
    .map((s) => s.name);
}

function searchToolsTool(reach: AgentReach, args: Record<string, unknown>) {
  const space = searchSpace(reach);
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const server = typeof args.server === "string" && args.server.trim() !== "" ? args.server.trim() : undefined;
  const limit = clampNumber(args.limit, SEARCH_LIMIT_DEFAULT, 1, SEARCH_LIMIT_MAX);
  const offset = clampNumber(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);

  // Dumping the whole catalog is exactly the cost lean mode exists to avoid, so an empty
  // search is refused rather than answered.
  if (query === "" && server === undefined) {
    return errorContent('Provide a query (e.g. "send email"), or a server slug to enumerate one server\'s tools.');
  }

  if (server !== undefined && !enabledNames(reach).includes(server)) return unknownServer(reach, server);

  // Empty query + a server is the "show me what this one can do" case; scores are meaningless there.
  const matches =
    query === ""
      ? space
          .filter((tool) => tool.server === server)
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((tool) => ({ ...tool, score: 0 }))
      : searchTools(space, query, { server });

  const page = paginate(matches, offset, limit);
  return jsonContent({
    items: page.items.map((match) => ({
      name: match.name,
      server: match.server,
      // Clipped for output only — scoring already saw the full text.
      description: truncate(match.description, SEARCH_DESCRIPTION_CHARS),
      score: match.score,
    })),
    total: page.total,
    hasMore: page.hasMore,
    nextOffset: page.nextOffset,
  });
}

/**
 * One entry of a describe batch. A name the agent may not use is reported exactly like a name
 * that does not exist — otherwise the error itself would disclose servers this agent lacks.
 */
function describeOne(reach: AgentReach, space: SearchableTool[], name: string): Record<string, unknown> {
  const notFound = () => ({ name, error: "tool_not_found", suggestions: suggest(space, name, 3) });

  let resolved: { target: LiveTarget; name: string };
  try {
    resolved = resolveOrThrow(reach, name);
  } catch {
    return notFound();
  }
  const { server, conn } = resolved.target;
  const tool = conn.toolsCache.find((t) => t.name === resolved.name);
  if (!tool) return notFound();

  const entry: Record<string, unknown> = {
    name,
    server: server.name,
    description: annotateDescription(server.name, server.description, tool.description),
  };
  // Null-prototype so a def named `__proto__` or `constructor` is stored as an ordinary key.
  const definitions: Record<string, string> = Object.create(null);
  const outputDefinitions: Record<string, string> = Object.create(null);

  // schemaToTs throws on anything that isn't a schema; one odd tool must not fail the batch,
  // so that entry falls back to the raw JSON Schema.
  const input = renderSchema(tool.inputSchema);
  if (input) {
    entry.inputType = input.type;
    for (const [key, value] of Object.entries(input.definitions)) definitions[key] = value;
  } else {
    entry.inputSchema = tool.inputSchema;
  }
  if (tool.outputSchema !== undefined) {
    const output = renderSchema(tool.outputSchema);
    if (output) {
      entry.outputType = output.type;
      // Input and output schemas each carry their own `$defs` and routinely reuse names for
      // different shapes. Overwriting would hand the model the wrong input contract, so a
      // conflicting output def is kept apart instead; identical ones just merge.
      for (const [key, value] of Object.entries(output.definitions)) {
        if (!Object.hasOwn(definitions, key)) definitions[key] = value;
        else if (definitions[key] !== value) outputDefinitions[key] = value;
      }
    } else {
      entry.outputSchema = tool.outputSchema;
    }
  }
  if (Object.keys(definitions).length > 0) entry.definitions = definitions;
  if (Object.keys(outputDefinitions).length > 0) entry.outputDefinitions = outputDefinitions;
  return entry;
}

function renderSchema(schema: unknown): { type: string; definitions: Record<string, string> } | null {
  try {
    return schemaToTs(schema);
  } catch {
    return null;
  }
}

function describeToolsTool(reach: AgentReach, args: Record<string, unknown>) {
  const names = args.names;
  if (!Array.isArray(names) || names.some((n) => typeof n !== "string")) {
    throw new McpError(ErrorCode.InvalidParams, '"names" is required and must be an array of namespaced tool names');
  }
  if (names.length > DESCRIBE_MAX_NAMES) {
    return errorContent(`Too many names — call with at most ${DESCRIBE_MAX_NAMES} per call.`);
  }
  const space = searchSpace(reach);
  return jsonContent({ tools: (names as string[]).map((name) => describeOne(reach, space, name)) });
}

/**
 * Progress forwarding for an upstream tool call, shared by the direct path and
 * switchboard__call_tool — the two must behave identically for the same tool.
 */
function upstreamCallOpts(
  progressToken: string | number | undefined,
  extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
) {
  return {
    signal: extra.signal,
    onprogress:
      progressToken !== undefined
        ? (p: { progress: number; total?: number; message?: string }) => {
            void extra
              .sendNotification({ method: "notifications/progress", params: { progressToken, ...p } })
              .catch(() => {});
          }
        : undefined,
  };
}

async function callToolTool(
  reach: AgentReach,
  args: Record<string, unknown>,
  progressToken: string | number | undefined,
  extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
) {
  const name = requireString(args, "name");
  // Wrapping a meta-tool would route it back through resolveTarget as server "switchboard".
  if (name.startsWith(META_TOOL_PREFIX)) {
    return errorContent(`Meta-tools are called directly, not through ${META_TOOL_CALL_TOOL}.`);
  }
  const { target, name: bare } = resolveOrThrow(reach, name);
  reach.recordUse(target.server);
  const toolArgs = args.arguments as Record<string, unknown> | undefined;
  return target.conn.callTool(bare, toolArgs, upstreamCallOpts(progressToken, extra));
}

/** Build the agent-facing MCP server: aggregates enabled upstreams with namespaced names. */
export function buildAgentServer(agent: AgentRow, deps: AgentServerDeps): Server {
  const server = new Server(
    { name: `mcp-switchboard-${agent.slug}`, version: deps.version },
    {
      capabilities: {
        tools: { listChanged: true },
        prompts: { listChanged: true },
        resources: { listChanged: true },
      },
      // MCP delivers instructions only in the `initialize` result and has no
      // `instructions_changed` notification, so the mode is read once here, at session build.
      // Flipping the mode mid-session updates tools/list and tools/call behaviour immediately,
      // but this session's instructions stay stale until the client re-initializes — a known
      // protocol limitation, not something the switchboard can push.
      instructions: buildInstructions(deps, agent),
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools: Tool[] = [];
    // Lean mode's list is constant-size: upstream tools are reachable through search, not listed.
    if (toolMode(deps, agent) === "lean") {
      tools.push(...LEAN_TOOLS);
    } else {
      for (const { server, conn } of reachOf(deps, agent).connected()) {
        for (const tool of conn.toolsCache) {
          tools.push({
            ...tool,
            name: nsName(server.name, tool.name),
            description: annotateDescription(server.name, server.description, tool.description),
          });
        }
      }
    }
    tools.push(LIST_SERVERS_TOOL, REFRESH_SERVER_TOOL);
    if (requestsEnabled(deps, agent.userId)) tools.push(...REQUEST_TOOLS);
    if (agentRole(deps, agent) === "manager") tools.push(...MANAGEMENT_TOOLS);
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    if (LEAN_TOOL_NAMES.has(req.params.name)) {
      if (toolMode(deps, agent) !== "lean") {
        throw new McpError(ErrorCode.InvalidParams, "This agent uses full tool exposure; call tools directly by name.");
      }
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      const reach = reachOf(deps, agent);
      switch (req.params.name) {
        case META_TOOL_SEARCH_TOOLS:
          return searchToolsTool(reach, args);
        case META_TOOL_DESCRIBE_TOOLS:
          return describeToolsTool(reach, args);
        default:
          return callToolTool(reach, args, req.params._meta?.progressToken, extra);
      }
    }
    if (REQUEST_TOOL_NAMES.has(req.params.name)) {
      if (!requestsEnabled(deps, agent.userId)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `"${req.params.name}" is disabled on this switchboard — ask the admin to add the server for you.`,
        );
      }
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      return req.params.name === META_TOOL_REQUEST_SERVER
        ? requestServerTool(deps, agent, args)
        : requestStatusTool(deps, agent, args);
    }
    if (MANAGEMENT_TOOL_NAMES.has(req.params.name)) {
      if (agentRole(deps, agent) !== "manager") {
        throw new McpError(
          ErrorCode.InvalidParams,
          `"${req.params.name}" requires the manager role — ask the switchboard admin to grant it to "${agent.slug}".`,
        );
      }
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      switch (req.params.name) {
        case META_TOOL_ADD_SERVER:
          return addServerTool(deps, agent, args);
        case META_TOOL_ASSIGN_SERVER:
          return assignServerTool(deps, agent, args);
        case META_TOOL_LIST_AGENTS:
          return listAgentsTool(deps, agent);
        case META_TOOL_RESTART_SERVER:
          return restartServerTool(deps, agent, args);
        default:
          return serverStatusTool(deps, agent, args);
      }
    }
    if (req.params.name === META_TOOL_REFRESH_SERVER) {
      return refreshServerTool(reachOf(deps, agent), req.params.arguments ?? {});
    }
    if (req.params.name === META_TOOL_LIST_SERVERS) {
      const catalog = reachOf(deps, agent)
        .list()
        .map((s) => {
          const conn = deps.manager.get(s.serverId);
          return {
            slug: s.name,
            toolPrefix: `${s.name}__`,
            name: s.serverName,
            description: s.description ?? null,
            // A share names its owner, and keeps how the owner reaches it (its type) to itself.
            ...(s.sharedBy !== undefined ? { sharedBy: s.sharedBy } : { type: s.type }),
            status: !s.enabled ? "disabled" : (conn?.state ?? "disabled"),
            toolCount: conn?.toolsCache.length ?? 0,
          };
        });
      return { content: [{ type: "text", text: JSON.stringify(catalog, null, 2) }] };
    }
    // Lean mode hides upstream tools from the list but does not block them: an agent that already
    // knows a namespaced name may still call it directly, with the same matrix enforcement.
    const reach = reachOf(deps, agent);
    const { target, name } = resolveOrThrow(reach, req.params.name);
    reach.recordUse(target.server);
    return target.conn.callTool(name, req.params.arguments, upstreamCallOpts(req.params._meta?.progressToken, extra));
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => {
    const prompts: Prompt[] = [];
    for (const { server, conn } of reachOf(deps, agent).connected()) {
      for (const prompt of conn.promptsCache) {
        prompts.push({
          ...prompt,
          name: nsName(server.name, prompt.name),
          description: annotateDescription(server.name, server.description, prompt.description),
        });
      }
    }
    return { prompts };
  });

  server.setRequestHandler(GetPromptRequestSchema, async (req, extra) => {
    const reach = reachOf(deps, agent);
    const { target, name } = resolveOrThrow(reach, req.params.name);
    reach.recordUse(target.server);
    return target.conn.getPrompt(name, req.params.arguments, { signal: extra.signal });
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    const resources: Resource[] = [];
    for (const { server, conn } of reachOf(deps, agent).connected()) {
      for (const resource of conn.resourcesCache) {
        resources.push({ ...resource, uri: nsResourceUri(server.name, resource.uri) });
      }
    }
    return { resources };
  });

  // Resource templates embed uriTemplates we can't rewrite losslessly — none in v1.
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [] }));

  server.setRequestHandler(ReadResourceRequestSchema, async (req, extra) => {
    const parsed = parseNsResourceUri(req.params.uri);
    if (!parsed) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown resource URI "${req.params.uri}" (expected sb://<server>/…)`);
    }
    const reach = reachOf(deps, agent);
    // Same error for a server this agent can't reach as for one that doesn't exist (see resolveOrThrow).
    const target = reach.resolve(parsed.slug);
    if (!target) throw new McpError(ErrorCode.InvalidParams, `Unknown server "${parsed.slug}"`);
    reach.recordUse(target.server);
    const result = await target.conn.readResource(parsed.uri, { signal: extra.signal });
    // Re-namespace URIs in the response so follow-up reads route correctly.
    return {
      ...result,
      contents: result.contents.map((c) => ({ ...c, uri: nsResourceUri(parsed.slug, c.uri) })),
    };
  });

  return server;
}
