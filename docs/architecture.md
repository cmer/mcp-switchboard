# Architecture and invariants

## Multi-user modules (`server/src/`)

- `core/userScope.ts`: user-scoped data access (built per request from the logged-in user for REST or the agent's owner for MCP).
- `core/adminView.ts`: Admin's names-and-counts window.
- `core/systemView.ts`: cross-user runtime machinery (runnable servers, fan-out, log retention).
- `core/agentReach.ts`: per-agent reach (owner's servers plus accepted, enabled shares under their alias, filtered by the matrix and enabled/running state). Listing, call/read resolution, lean search, `list_servers`, manager-agent targets, and log attribution all go through it.
- `core/users.ts`: users, Default user, and sessions.
- `core/setupCodes.ts`: one-time password setup codes (24h expiry, stored hashed; Admin hands them over and never learns a password).
- `cli.ts`: `mcp-switchboard` subcommands (`reset-password`, `login-mode`).
- `lib/cloudflareAccess.ts`: RS256 Access JWT verification via `jose` (`email` required on every admin request; agent paths ignore Access headers).
- `lib/sandbox.ts`: bubblewrap (Linux) and Seatbelt (macOS) sandbox for stdio servers. `docker/seccomp.json` adds bubblewrap syscalls (regenerate via `scripts/seccomp-profile.mjs`); `docker/entrypoint.sh` hands volumes to `node` and drops root.

## Multi-user and sharing invariants

- **Slugs:** unique per user. Own server slugs and accepted-share aliases share one namespace; clashes are rejected and `switchboard` is reserved.
- **Owned tables:** `servers`, `agents`, `agent_servers`, `shares`, `server_requests`, `request_logs`, and `user_settings` are queried only through `userScope.ts`, `adminView.ts`, or `systemView.ts` (enforced by `server/test/ownedTablesGuard.test.ts`).
- **Default user:** identified by the `defaultUserId` setting (renaming does not move it), sole Admin (`role = admin`), cannot be disabled or deleted, and owns the legacy one-segment `/mcp/<agent-slug>` route. Two-segment routes are always `/mcp/<username>/<agent-slug>`.
- **Shares:** recipients never see a server's URL, command, env, headers, credentials, or stderr, and cannot edit, restart, or re-share it. Their agents may refresh it (below), but get only a generic failure reason. Accepting, switching, renaming, revoking, or removing a share, and disabling a server or owner, notify affected live sessions. Revoke collects affected agents before deleting the share and its matrix rows.
- **Disabled users:** refused on agent endpoints with live sessions dropped; reconcile runs a server only when `server.enabled` and its owner is active.
- **Logs:** `request_logs` belong to the calling agent's owner, and the live SSE stream goes only to that user's subscribers. Retention pruning stays instance-wide.

## Runtime, sandboxing, and auth

- **Stdio sandbox:** every stdio spawn goes through `UpstreamEvents.wrapStdio` (`StdioSandbox.wrap`) and fails closed when enabled and unavailable. Sandboxed servers never see the data dir or other servers' homes (`SANDBOX_DIR/server-<id>`). Only the Admin can set `unsandboxed`, `hostPaths`, or toggle `sandboxStdio`; host paths may never overlap the data dir or `SANDBOX_DIR`. Network access is not sandboxed.
- **Stdio creation:** never created from a tool call. Users add stdio servers directly only with "can run local commands" (Admin always has it); otherwise it creates a server request that requires human approval. Requests never cross users.
- **Upstream multiplexing and sessions:** one shared upstream `Client` per server (keyed by server id) serves all agents and share recipients. Agent-facing sessions are in-memory only, keyed by agent id; unknown session id returns HTTP 404 so clients re-initialize. `list_changed` notifications fan out to affected live sessions on matrix or server changes, including share recipients.
- **Refresh (`switchboard__refresh_server`):** open to every agent without approval, so `UpstreamConnection.refresh` must never cut a working connection or relaunch a running local server. It re-lists over the live client, and reconnects only when the server is down or has forgotten the session, at most once per 10 seconds however many agents ask. It never retries a server in `needs_auth`, which would replace a pending authorization. `list_changed` fans out only for lists that changed. Restarting on demand stays with the owner and manager agents.
- **Lean mode:** `agents.tool_mode = 'lean'` exposes a constant-size meta-tool surface (search/describe/call) over the agent's reach; upstream tool schemas must never be added to a lean `tools/list`.
- **Secrets and upstream OAuth:** env vars, bearer tokens, and OAuth tokens are AES-256-GCM encrypted at rest (`server/src/lib/crypto.ts`). `DbOAuthProvider.redirectToAuthorization` captures the URL without auto-opening; `TokenRefresher` proactively renews at 80% of token lifetime.
- **Agent-facing OAuth (`server/src/oauth/agentOAuth.ts`, `server/src/http/agentOAuthRoutes.ts`):** mounted beside `/mcp` (on `MCP_PORT` when split, never admin-only). Consent uses a one-time in-memory pairing code minted through `userScope.ts` for the user's own agents, never the admin password or static token. Agent OAuth tokens and secrets are stored as SHA-256 hashes only. Every `/oauth/token` error returns JSON `{error}`; unknown clients receive `401 invalid_client` so they re-register.

## MCP SDK v2 migration notes

The server uses `@modelcontextprotocol/sdk` v1.x. When migrating to v2 (`@modelcontextprotocol/core`, `/client`, `/server`), low-level `Server` and `WebStandardStreamableHTTPServerTransport` carry over; manual work is `dbOAuthProvider.ts`, `tokenRefresher.ts` (not covered by the codemod), and reconciling v2's `zod@^4` requirement with `zod@^3` REST validation.
