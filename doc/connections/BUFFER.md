# Buffer

Updated: 2026-12-10. Status: `mcp-api-key` (personal Buffer API key sent as a
Bearer token to `https://mcp.buffer.com/mcp`) is the sole active connection
method for hosted and self-hosted Paperclip deployments (all 24 tools,
including post analytics `get_aggregated_post_metrics`, live-verified on
staging on 2026-12-10). Both OAuth paths (`managed` via Paperclip Cloud's
`buffer.mcp` broker and `mcp-oauth` via local DCR) are omitted from
`buffer.json` so **Apps → Buffer** goes straight to the Buffer API key screen
with no OAuth or "sign-in is unavailable" step: Buffer's DCR endpoint enforces
a redirect-URI allowlist on non-loopback HTTPS origins, and live staging
verification on 2026-12-10 proved `https://mcp.buffer.com/mcp` rejects Buffer
App Client OAuth tokens with HTTP `401` (Buffer App Client tokens only work
with Buffer's GraphQL API). Previously persisted `managed` and `mcp-oauth`
connection rows remain backward-compatible on the server.

Buffer (`buffer.com`) manages social media channels, post drafts, queues,
schedules, content ideas, reusable post templates, and post analytics. It
appears in Apps and uses Paperclip's shared remote-MCP connection, vault,
catalog, grants, policies, gateway, agent instructions, and audit trail. It is
a resource connection, not Paperclip sign-in. No plugin, database migration, or
provider-specific server adapter is required.

Paperclip connects to Buffer's hosted MCP server at `https://mcp.buffer.com/mcp`
(Streamable HTTP) with a single method:

- `mcp-api-key`: a personal Buffer API key created in **Settings → API**
  (`https://publish.buffer.com/settings/api`), sent in the
  `Authorization: Bearer <key>` header. Works on hosted Paperclip deployments
  and local installs without Cloud enrollment or OAuth allowlisting, and
  includes all 24 tools including post metrics (`get_aggregated_post_metrics`).
  Matches Buffer's official guidance for non-listed AI tools
  (`other-ai-tools.html`).

This curated connection is the preferred route for Buffer. Composio requires a
custom Buffer OAuth app and cannot issue a hosted sign-in link; connection
search and Browse prefer this built-in Buffer connector over Composio.

## Service involvement

Buffer hosts the MCP resource at `https://mcp.buffer.com/mcp`. Paperclip stores
the personal Buffer API key as a secret reference in the instance vault, sends
it in the `Authorization: Bearer <key>` header to discover tools with
`tools/list`, and sends credentials only through the governed gateway.

Neither Paperclip ID nor Paperclip Cloud's OAuth broker participates for
`mcp-api-key`; credentials stay instance-local. (The dormant `buffer.mcp` broker
profile remains off in Paperclip Cloud because `https://mcp.buffer.com/mcp`
rejects Buffer App Client OAuth tokens with HTTP `401`.)

## Connection flow

```mermaid
sequenceDiagram
  participant Op as Operator browser
  participant PC as Paperclip instance
  participant BM as mcp.buffer.com
  Op->>PC: Apps, Buffer, paste personal Buffer API key
  PC->>PC: Store API key as encrypted secret reference in vault
  PC->>BM: POST /mcp initialize and tools/list (Authorization: Bearer <key>)
  BM-->>PC: 24 Buffer MCP tools (including post analytics)
  PC-->>Op: Permissions screen (discovered actions start Allowed; operator can set Ask first or Off)
```

## Endpoints

| Purpose | URL |
| --- | --- |
| MCP resource (Streamable HTTP, POST-only) | `https://mcp.buffer.com/mcp` |
| Personal API key management | `https://publish.buffer.com/settings/api` |
| Official MCP integration docs | `https://developers.buffer.com/guides/integrations/mcp.html` |
| Official API-key setup docs | `https://developers.buffer.com/guides/integrations/other-ai-tools.html` |

Notes on Buffer's MCP endpoint (verified 2026-12-08 and 2026-12-10):

- `GET https://mcp.buffer.com/mcp` returns HTTP `405` (POST-only Streamable
  HTTP); unauthenticated `POST initialize` returns HTTP `401` with
  `WWW-Authenticate: Bearer realm="buffer-mcp", resource_metadata="https://mcp.buffer.com/.well-known/oauth-protected-resource/mcp"`.
- Authenticated `POST https://mcp.buffer.com/mcp` with
  `Authorization: Bearer <personal API key>` succeeds for `initialize`,
  `tools/list` (24 tools), and live tool calls including post analytics
  (`get_aggregated_post_metrics`).

## Scopes and permissions

- **`mcp-api-key` (sole active method):** Personal Buffer API keys do not use
  OAuth scope strings; a personal key carries the account's full Buffer MCP
  surface across all organizations and channels, including post metrics
  (`get_aggregated_post_metrics`). Paperclip enforces per-tool access control
  (Allowed / Ask first / Off) and new-tool quarantine (`quarantineNewEntries:
  true`) in the gateway.

## Historical OAuth findings

Buffer's two retired OAuth paths are preserved here for audit provenance and
backward compatibility with previously persisted rows:

- **Local DCR OAuth (`mcp-oauth`, retired from new setup):**
  - Endpoints: protected-resource metadata
    `https://mcp.buffer.com/.well-known/oauth-protected-resource/mcp`,
    authorization-server metadata
    `https://auth.buffer.com/.well-known/oauth-authorization-server`,
    authorize `https://auth.buffer.com/auth`, token
    `https://auth.buffer.com/token`, DCR `https://auth.buffer.com/reg`,
    Paperclip callback `/api/tools/oauth/callback`.
  - Protocol behavior: `auth.buffer.com` advertises `authorization_code`,
    `refresh_token` (single-use rotating refresh tokens with ~1 hour access
    tokens), PKCE `S256`, public clients (`token_endpoint_auth_method: "none"`),
    and `resource_parameter_supported: true`.
  - Reviewed scopes: `account:read posts:read posts:write ideas:read
    ideas:write insights:read offline_access` with `prompt=consent` (unrelated
    scopes such as `account:write`, `channels:write`, `engagements:*`,
    `snippets:*`, `notes:*`, `assets:*` were omitted).
  - Why retired: live probing on 2026-12-09 confirmed `POST
    https://auth.buffer.com/reg` enforces a redirect-URI allowlist for public
    MCP clients (`custom:client_category: "mcp"`): loopback HTTP callbacks
    (`http://localhost:...`) and allowlisted partner web origins return HTTP
    `201`, whereas non-allowlisted HTTPS origins (such as
    `https://paperclip.staging.paperclip.app/api/tools/oauth/callback` and
    `https://paperclip.app/api/tools/oauth/callback`) return HTTP `400`
    `{"error":"invalid_client_metadata","error_description":"Invalid public MCP client registration request"}`.
  - Compatibility: previously saved `mcp-oauth` rows still resolve via
    `RETIRED_PERSISTED_CONNECTION_METHODS` on the server (with
    `redirectConstraints: "https-or-loopback-http"` preserved) and stay
    reconnectable in the UI for existing local connections while remaining
    hidden from new setup.
- **Paperclip Cloud managed OAuth (`managed` / `buffer.mcp`, retired):**
  - Live staging verification on 2026-12-10 proved Buffer's registered App
    Client signs users in when RFC 8707 `resource` is omitted, but
    `https://mcp.buffer.com/mcp` rejects Buffer App Client tokens with HTTP
    `401` (App Client tokens only work against Buffer's GraphQL API).
  - Compatibility: `buffer.mcp` stays off in Paperclip Cloud; previously saved
    `managed` rows remain readable/removable on the server and show "Connection
    no longer supported" with a link to add a supported API-key connection in
    the UI.

## Administrator setup

1. In Buffer, open **Settings → API** (`https://publish.buffer.com/settings/api`)
   and create a personal API key.
2. In Paperclip, open **Apps → Browse → Buffer**, paste the key, and connect.
3. On the connection's **Permissions** screen, verify the discovered actions
   (read and write actions start **Allowed**; switch any write or delete action
   to **Ask first** or **Off** if desired) and optionally run `get_account` or
   `list_channels` from its **Test** button.
4. Optionally adjust standing **Agent instructions** on the connection's
   Permissions/settings screen (default instructions are enabled automatically
   when you connect; the editor is kept on the settings page rather than the
   initial connect screen).

To disconnect, remove the connection in Paperclip (and optionally revoke the
key in Buffer **Settings → API**).

## Provider consent, rate-limit, and safety notes

- **Whole-account reach:** Both OAuth and personal API keys reach every
  organization and channel in the Buffer account (Buffer has no per-organization
  scoping).
- **Shared rate-limit bucket:** All API keys and MCP connections on a Buffer
  account share one rate-limit bucket (Free: 150/15m, 600/24h; Essentials:
  450/15m, 1,800/24h; Team: 1,500/15m, 6,000/24h). Tool responses carry
  remaining quota and reset timers; `429` responses include `Retry-After`.
- **Non-idempotent writes:** `create_post` has no idempotency key and can
  publish immediately (`mode: "shareNow"`). `delete_post` and
  `delete_post_template` cannot be undone.

## Capabilities and policy

Buffer's live MCP server (`https://mcp.buffer.com/mcp`) exposes 24 tools
(17 documented at `https://developers.buffer.com/guides/integrations/mcp.html`
plus 7 tag and asset tools discovered live on 2026-12-08):

| Group | Tools | Risk | Default policy |
| --- | --- | --- | --- |
| Account & channels | `get_account`, `list_channels`, `get_channel` | read | Allowed |
| Posts & metrics (read) | `list_posts`, `get_post`, `get_aggregated_post_metrics` | read | Allowed |
| Ideas (read) | `list_ideas`, `list_idea_groups` | read | Allowed |
| Post templates, tags & assets (read) | `list_post_templates`, `get_post_template`, `list_tags`, `get_tag`, `list_assets` | read | Allowed |
| Posts, ideas, templates, tags & assets (write) | `create_post`, `edit_post`, `create_idea`, `create_post_template`, `update_post_template`, `create_tag`, `update_tag`, `upload_asset` | write | Allowed |

### Upload media from a Paperclip task

For a local workspace file, use `call_api` with the current task's
`POST /api/companies/{companyId}/issues/{issueId}/attachments` operation and
`files: [{ path: "media.png" }]`. Pass the returned attachment ID as
`taskAttachmentId` to Buffer's `upload_asset` with the Buffer organization ID.
This uses the existing upload action's connection permissions and approval rules.
Paperclip checks access to the task, verifies the stored file's size and digest,
and sends the bytes to Buffer. The temporary upload token stays in Paperclip.
The managed transfer uses Paperclip's buffered attachment limit (at most 10 MiB).
Check `list_assets` if Buffer reports that the asset is still processing.

| Deletes | `delete_post`, `delete_post_template`, `delete_tag` | destructive | Allowed |

All 24 tools are declared in `reviewedTools` on `buffer.json` with
`unlisted: "write"` and `quarantineNewEntries: true`, so any newly added Buffer
tool is quarantined on catalog refresh until reviewed. Operators can switch any
action (such as `create_post` or `delete_post`) to **Ask first** or **Off** on
the connection's Permissions screen.

## Standing agent instructions

`buffer.json` ships a reviewed `agentInstructions` template (`buffer-default-v1`,
version 1) based on Buffer's official Efficient API Usage guide:

- Fetch `get_account` and `list_channels` once per session and reuse IDs and
  timezone.
- Never invent Buffer IDs or confuse social-network post IDs with Buffer IDs.
- Filter `list_posts` by status and date range one page at a time.
- Default to drafts (`saveToDraft: true`) or the queue (`addToQueue`) unless
  explicitly asked to publish immediately (`shareNow`).
- Never blindly retry timed-out writes; check `list_posts` first.
- Watch reported quota and stop/report `Retry-After` on `429`.

Operators can edit, reset, or disable these instructions on the connection's
Permissions screen.

## Brand provenance

Buffer's official vector icon from `https://buffer.com/icons/favicon.svg` uses
a single `<path>` with a `<style>` media query switching between `#231F20`
(light) and `#FFFFFF` (dark). Because Paperclip's brand asset validator rejects
inline `@media` theme queries, the exact official path and `viewBox="0 0 512 512"`
were split into separate light and dark SVG assets:

| File | Source | SHA-256 |
| --- | --- | --- |
| `ui/public/brands/apps/buffer.svg` (light, `#231F20`) | `https://buffer.com/icons/favicon.svg` | `15fbce7b452bf7b16701d0312c9fdc505640fdba68b3e9163f92603d040baedf` |
| `ui/public/brands/apps/buffer-dark.svg` (dark, `#FFFFFF`) | `https://buffer.com/icons/favicon.svg` | `8b1278c3f41f6c488c2c29cc5c40008e83527853a844d5381881b96812c7f9bf` |

## Validation status

- **2026-12-08 live DCR OAuth proof (`mcp-oauth`):**
  - Non-registering metadata preflight passed (`endpointReachable: true`,
    `metadataFound: true`, `registrationAdvertised: true`).
  - Interactive browser OAuth sign-in in an isolated instance
    (`http://localhost:3101/BUF/apps/connect?source=buffer` →
    `https://auth.buffer.com` → `/api/tools/oauth/callback`) created an active
    organization-scoped DCR connection and discovered all 24 live MCP tools.
  - All 8 live reads succeeded (`get_account`, `list_channels`, `list_posts`,
    `list_ideas`, `list_idea_groups`, `list_post_templates`, `list_tags`, and
    `get_aggregated_post_metrics`, proving `insights:read` works via DCR OAuth).
  - Write governance verified: a temporary `require_approval` policy parked
    `create_post_template` as `ask_first` without upstream execution; under
    Allowed policy, disposable `create_post_template` → `get_post_template` →
    `delete_post_template` and `create_tag` → `delete_tag` write/cleanup cycles
    succeeded with zero leftover data (test account had 0 connected social
    channels, so `create_post`/`delete_post` were not exercised live).
  - Run-scoped agent gateway delivery verified: exposed all 24 Buffer tools,
    delivered the `buffer-default-v1` standing instructions snapshot, and
    completed live `get_account`.
  - Fail-closed denied execution verified: cross-company actor (`404`),
    ungranted agent (`0` tools / `403`), quarantined tool (`404`), disabled
    connection (`404`), and revoked grant (`409`).
  - Catalog refresh + forced live OAuth rotating refresh-token rotation
    (`refreshOAuthGrantCredentials({ forceRefresh: true })`) succeeded, rotated
    the stored credential value, preserved connection identity and instructions,
    and passed a subsequent live `get_account` read.
  - Secret scan across 4 live decrypted token canaries (pre- and post-rotation)
    found 0 leaks across connection, grants, catalog, activity, and server logs.
- **2026-12-10 live staging Cloud OAuth finding (`buffer.mcp`):**
  - End-to-end staging OAuth (`my-staging.paperclip.app`) confirmed Buffer's
    registered App Client signs users in and returns sealed tokens to Paperclip
    when RFC 8707 `resource` is omitted, but `https://mcp.buffer.com/mcp`
    rejects Buffer App Client tokens with HTTP `401` (Buffer App Clients only
    authenticate against Buffer's GraphQL API at `https://api.buffer.com`,
    whereas `mcp.buffer.com` accepts personal API keys or Buffer-allowlisted
    MCP clients). `buffer.mcp` was turned off on staging and kept off in
    production, and `managed` was removed from `buffer.json` so hosted
    deployments go straight to `mcp-api-key`.
- **2026-12-10 live staging API-key proof (`mcp-api-key`):**
  - Connected a newly created personal Buffer API key live on
    `paperclip.staging.paperclip.app` against `https://mcp.buffer.com/mcp`,
    creating an organization-scoped connection available to **Any agent** with
    all 24 actions discovered and defaulted to **Allowed** (and `Agent
    instructions` shown only on the Permissions/settings page).
  - Verified 3 live agent tool executions (`get_account`, `list_channels`, and
    `get_aggregated_post_metrics`), confirming both core reads and
    `insights:read` post analytics work over personal Buffer API keys.
  - Also verified deterministically in `connector-tool-policy.test.ts`
    (vaulted Bearer header, zero secret leakage, Allowed defaults, standing
    `buffer-default-v1` instructions, and `quarantineNewEntries` drift policy).
