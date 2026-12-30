# Track F: Local-Only, Unreachable, or Aggregator-Routed Providers

Not every requested vendor should become a native Paperclip connector immediately. Use this track when primary-source research shows that:
1. The vendor only offers a **local/desktop MCP server** (`localhost` / `local_stdio`) that a Cloud-hosted Paperclip instance cannot reach,
2. The vendor requires **Paperclip-level vendor approval** or closed partner allowlisting that blocks self-serve users, or
3. An **MCP aggregator** (Composio, Arcade, Executor, Zapier) already covers the vendor while a native connector is deferred.

## 1. Local-Only / Unreachable Providers (Go / No-Go Rule)

- **`local_stdio` is never a manifest-only shortcut.** Local stdio MCP is supported only through explicitly registered, reviewed command templates on a trusted local runtime host, and is disabled in authenticated/public Cloud deployments without that host. Never put an arbitrary CLI command in an `AppDefinition`.
- If a vendor's only MCP or API surface runs on the user's laptop (e.g., a desktop-only app with a local socket/port and no remote HTTP API), **stop during the Connector Brief** and tell the user clearly:
  - It cannot work for Paperclip Cloud users without a remote API/MCP or a supported local-runner bridge.
  - Record the research finding in `packages/shared/src/self-serve-mcp-research.json` (with an explicit unavailable reason) and do **not** expose a broken Connect card in the Apps gallery.
- Similarly, if a provider requires vendor-side approval of Paperclip itself before any customer can connect, keep the research record unavailable (or behind an `experimentalFeatureKey` while approval is pending) rather than shipping a dead Connect button.

## 2. How Native Connectors Interact With MCP Aggregators

Paperclip combines native `AppDefinition` entries with public aggregator snapshots (Composio and Arcade in `packages/shared/src/aggregator-app-catalog.ts`, plus routing in `packages/shared/src/connection-routing.ts`).

### Precedence & Discovery Rules
- **Native definitions always win** over aggregator routes in both `connections_search` and the Connectors gallery — including native definitions that are temporarily hidden or unavailable on the instance.
- When adding a **new native connector** for a service that previously appeared via Composio or Arcade:
  - Never advertise a duplicate aggregator card alongside a native connector. Confirm the slug and aliases align in `packages/shared/src/aggregator-app-catalog.ts` so native Connect offers suppress the Composio/Arcade entry (the only standing exception is legacy Google / Google Workspace coexistence), while any already-connected imported Composio/Arcade accounts remain visible under the canonical app card as **Via "<saved connection name>"**.
  - Run `packages/shared/src/aggregator-app-catalog.test.ts` to verify deduplication.
  - Native onboarding appears under **Paperclip** and **All**; provider filters only include native cards that actually have accounts managed by that provider.
- When **deferring a native connector** and relying on an aggregator instead:
  - Verify the service in the aggregator's official public catalog before updating `packages/shared/src/connection-routing.ts` (update only that app's verification date and aliases).
  - For Arcade's public snapshot, refresh via `node scripts/update-arcade-app-catalog.mjs --verified-at YYYY-MM-DD`.
  - Remember: a public catalog listing proves possible support, not that a user's gateway is configured or authorized.

### Key Aggregator Architecture Invariants (Do Not Break)
- **Gateway-wide access:** Composio, Arcade, and Executor gateways remain gateway-wide connections; Paperclip never creates child connections or broadens existing grants when authorizing an upstream app.
- **Observations are not grants:** `tool_connection_app_snapshots` and `tool_connection_app_syncs` store read-only account observations scoped to `(company, gateway, viewing human, effective credential version)` via `/api/tool-connections/:connectionId/aggregator/apps` (`/sync`, `/refresh`). They are never executable connections or authorization grants.
- **Explicit human choice for fallback:** `connections_search` owns next-step instructions. Falling back to an external aggregator requires an explicit `ask_user_questions` answer (`providerQuestion`) persisted and validated via `selectionInteractionId` in `connection_request`. A decline stays effective across continuations.
- **Direct Composio app setup vs. Arcade task draft:** Composio calls `COMPOSIO_MANAGE_CONNECTIONS` directly from the board (no task created, hosted auth link not persisted in audit/results; management console at `https://dashboard.composio.dev/~/org/connect/apps`). Arcade opens a task draft (`navigateOnCreate`) so the assigned agent verifies tools and requests human authorization via `connection_request` with frozen `toolNames`.
- If Composio cannot return a sign-in link for Buffer, Paperclip offers direct setup via the native Buffer connector (`/apps/connect?source=buffer`, personal API key from **Settings → API**). To connect through Composio instead, configure a custom Buffer OAuth app in a Composio Platform project and use a session from that project. [Buffer connector doc](../BUFFER.md) · [Buffer MCP setup](https://developers.buffer.com/guides/integrations/other-ai-tools.html) · [Composio's Buffer requirements](https://composio.dev/toolkits/buffer) · [Composio Platform auth configs](https://docs.composio.dev/kb/guide/dashboard-auth-configs-navigation)
- **Managed inventory bounds:** Arcade discovery paginates its admin account list using a separate user-owned project key (never substituting an OAuth gateway token). Executor reads its MCP integration inventory or fixed read-only `connections.list`/`integrations.list` calls — never arbitrary generated code.
- **Acceptance fixtures:** `server/src/__tests__/aggregator-app-discovery.test.ts`, `server/src/__tests__/aggregator-app-sync.test.ts`, `ui/src/pages/apps/Browse.test.tsx`, `tests/aggregator-accounts/test-drive.ts`.
