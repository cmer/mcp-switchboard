# MCP Switchboard

Self-hosted multi-user MCP switchboard (`@cmer/mcp-switchboard`). Users configure MCP servers in a web UI (`web/`); agents connect to `/mcp/<username>/<agent-slug>` (or legacy `/mcp/<agent-slug>` for the Default user) and see tools namespaced `<server-slug>__<tool>`.

## Gotchas

- **Package manager and native builds:** pnpm (version pinned by `packageManager`). Workspaces and `allowBuilds` live in `pnpm-workspace.yaml`; any new native dependency must be added to `allowBuilds` or its binary will not build. Never commit `package-lock.json`.
- **ESM and MCP SDK:** `server/` is TypeScript ESM (`.js` import suffixes required) on `@modelcontextprotocol/sdk` v1.x (see [`docs/architecture.md`](docs/architecture.md) for v2 migration notes).
- **Packaging and runtime state:** `server/` is the published npm package; `scripts/prepack.mjs` copies `web/dist` into `server/dist/web`, so `pnpm build` must run first. Runtime state (`switchboard.db`, `secret.key`) defaults to `~/.config/mcp-switchboard` (`DATA_DIR` > `XDG_CONFIG_HOME` > `./data`); never commit it.
- **Core security invariants (full details in [`docs/architecture.md`](docs/architecture.md)):**
  - Usernames, server slugs, and agent slugs match `^[a-z0-9-]{1,64}$` with no underscores (so splitting `<server-slug>__<tool>` on the first `__` stays unambiguous). `switchboard` is reserved.
  - Owned tables are queried only through `userScope.ts`, `adminView.ts`, or `systemView.ts` (enforced by `server/test/ownedTablesGuard.test.ts`).
  - `agentReach.ts` is the sole path from a tool, prompt, or resource name to a server for an agent.
  - Every stdio server spawns through `UpstreamEvents.wrapStdio` (`StdioSandbox.wrap`, failing closed when sandbox is enabled and unavailable). Stdio servers are never created from a tool call.
  - Secrets are AES-256-GCM encrypted at rest; REST responses never expose decrypted secrets except agent tokens. Cloudflare Access verifies the RS256 JWT via `jose` and never trusts `Cf-Access-Authenticated-User-Email`.
- **Changelog:** track user-visible changes in `CHANGELOG.md` under `## [Unreleased]` (`Added` / `Changed` / `Fixed`) in the same change, stating the why. Skip internal refactors and test-only edits.

## Verification

Standard scripts (`pnpm dev`, `pnpm build`, `pnpm start`, `pnpm test`) are in `package.json`. To smoke-test an MCP endpoint after `pnpm dev`, POST `initialize` to `http://localhost:8787/mcp/<username>/<agent>` with `Authorization: Bearer <token>` and `Accept: application/json, text/event-stream`, capture `mcp-session-id`, and call `tools/list` (or use `npx @modelcontextprotocol/inspector`).

## Read when relevant

| Topic | Doc |
|---|---|
| Multi-user modules, isolation, sharing, OAuth, lean mode, SDK v2 notes | [`docs/architecture.md`](docs/architecture.md) |
| Stdio sandbox and Docker seccomp (`scripts/seccomp-profile.mjs`) | [`docs/sandbox.md`](docs/sandbox.md) |
| Lean tool mode | [`docs/lean-mode.md`](docs/lean-mode.md) |
| Configuration, reverse proxy, Cloudflare Access, access recovery | [`docs/configuration.md`](docs/configuration.md), [`docs/reverse-proxy.md`](docs/reverse-proxy.md), [`docs/cloudflare-access.md`](docs/cloudflare-access.md), [`docs/recovering-access.md`](docs/recovering-access.md) |
| Releases | [`.claude/skills/release/SKILL.md`](.claude/skills/release/SKILL.md) |
