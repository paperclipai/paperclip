# Dreamdata

Updated: 2026-12-10. Status: gated behind the experimental instance setting
`enableDreamdataConnector` (off by default) while Dreamdata OAuth client
allowlist approval (`mcp-feedback@dreamdata.io`) and staging live proof are
pending. When enabled, `managed` (`dreamdata.mcp`, via Paperclip Cloud's
managed OAuth broker) is the preferred method whenever the Cloud broker
advertises `dreamdata.mcp`; `mcp-own-oauth` is the automatic fallback when
`dreamdata.mcp` is unavailable (for deployments with a Dreamdata-allowlisted
OAuth client ID); `mcp-oauth` (DCR + PKCE `S256`) remains available as an
advanced method for self-hosted deployments whose callback URL has been
allowlisted directly by Dreamdata. All three methods currently have
`liveProof: "not-run"` in `doc/connections/tool-method-permission-reviews.json`
pending Dreamdata OAuth allowlist approval (`mcp-feedback@dreamdata.io`) and
staging live verification.

Dreamdata (`dreamdata.io`) is a B2B Go-To-Market and Revenue Attribution
platform. It appears in Apps and uses Paperclip's shared remote-MCP connection,
vault, catalog, grants, policies, gateway, agent instructions, and audit trail.
It is a resource connection, not Paperclip sign-in. No plugin, database
migration, or provider-specific server adapter is required.

Paperclip connects to Dreamdata's hosted MCP server at
`https://mcp.dreamdata.io/mcp` (POST-only Streamable HTTP) with three methods:

- `managed` (default when Paperclip Cloud advertises `dreamdata.mcp`): 1-click
  browser sign-in through Paperclip Cloud's managed OAuth broker
  (`dreamdata.mcp`), using fixed Cloud callback URLs
  (`https://my.paperclip.app/v1/connector/oauth/dreamdata/callback` and
  `https://my-staging.paperclip.app/v1/connector/oauth/dreamdata/callback`),
  OAuth 2.1 + PKCE `S256`, RFC 8707 `resource=https://mcp.dreamdata.io/mcp`,
  RFC 9207 `iss` validation, and refresh tokens.
- `mcp-own-oauth` (automatic fallback when `dreamdata.mcp` is not advertised):
  operator-supplied OAuth client ID (and optional client secret) allowlisted
  directly with Dreamdata via `mcp-feedback@dreamdata.io`.
- `mcp-oauth` (advanced): browser sign-in through Dreamdata's RFC 7591 dynamic
  client registration endpoint
  (`https://authenticate.dreamdata.io/oauth/2.1/register`) with PKCE `S256` on
  deployments whose callback URL has been allowlisted by Dreamdata.

Dreamdata's public REST API (`api.dreamdata.cloud/v1/batch`) is event-ingestion
only and does not expose Analytics Hub reporting, audiences, or company
journeys, so the official remote MCP server is the complete AI analytics
surface. Neither Composio nor Arcade carries Dreamdata.

## Service involvement

Dreamdata hosts the MCP resource (`https://mcp.dreamdata.io/mcp`) and the
OAuth 2.1 authorization server (`https://authenticate.dreamdata.io/oauth/2.1`).
Paperclip stores OAuth tokens as encrypted secret references in the instance
vault, discovers tools with `tools/list`, and sends credentials only through
the governed gateway.

- For **`managed` (`dreamdata.mcp`)**, Paperclip Cloud's connector broker
  handles the fixed callback URL, holds the Dreamdata OAuth client credentials,
  exchanges and refreshes tokens with PKCE `S256` and
  `resource=https://mcp.dreamdata.io/mcp`, and immediately seals tokens to the
  originating Paperclip instance's X25519 public key without persisting
  plaintext tokens in Cloud. Availability is advertised only after the Cloud
  broker has its Dreamdata OAuth client credentials and `dreamdata.mcp` profile
  enabled. Paperclip ID does not participate.
- For **`mcp-own-oauth`** and **`mcp-oauth` (DCR)**, neither Paperclip ID nor
  the Paperclip Cloud broker participates; credentials and OAuth state stay
  instance-local.

## Endpoints

| Purpose | URL |
| --- | --- |
| MCP resource | `https://mcp.dreamdata.io/mcp` |
| Protected-resource metadata | `https://mcp.dreamdata.io/.well-known/oauth-protected-resource/mcp` |
| Authorization-server metadata | `https://authenticate.dreamdata.io/.well-known/oauth-authorization-server/oauth/2.1` |
| Issuer | `https://authenticate.dreamdata.io/oauth/2.1` |
| Authorize | `https://authenticate.dreamdata.io/oauth/2.1/authorize` |
| Token | `https://authenticate.dreamdata.io/oauth/2.1/token` |
| Dynamic client registration | `https://authenticate.dreamdata.io/oauth/2.1/register` |
| Cloud callback (production) | `https://my.paperclip.app/v1/connector/oauth/dreamdata/callback` |
| Cloud callback (staging) | `https://my-staging.paperclip.app/v1/connector/oauth/dreamdata/callback` |
| Instance-local callback | `/api/tools/oauth/callback` |

Notes on Dreamdata's protocol behavior (verified 2026-12-10):

- `GET https://mcp.dreamdata.io/mcp` returns HTTP `405` (POST-only Streamable
  HTTP); unauthenticated `POST` returns HTTP `401` with
  `WWW-Authenticate: Bearer scope="read reports:write audiences:write dashboards:write configuration:write configuration:delete", resource_metadata="https://mcp.dreamdata.io/.well-known/oauth-protected-resource/mcp"`.
- `authenticate.dreamdata.io/oauth/2.1` advertises `authorization_code` and
  `refresh_token`, PKCE `S256`, `client_secret_basic`, `client_secret_post`,
  and `none`, `authorization_response_iss_parameter_supported: true`, and
  `client_id_metadata_document_supported: false` (CIMD is not supported).
- **OAuth client allowlist:** Dreamdata enforces an allowlist of OAuth clients
  and has no self-serve OAuth developer console. Unlisted clients or redirect
  URIs are rejected until `mcp-feedback@dreamdata.io` lists them.

## Reviewed Scopes & Tools

Paperclip requests only the 4 documented scopes:

- `read` — run saved reports, query audiences, inspect company journeys, and
  discover report-builder components (24 read tools)
- `reports:write` — save newly built reports (`report_builder_save_report`)
- `audiences:write` — save newly built audiences (`save_audience`)
- `dashboards:write` — create new dashboards (`create_dashboard`)

Undocumented administrative scopes (`configuration:write`,
`configuration:delete`, `activation:write`) are intentionally withheld.

All 27 documented tools are explicitly classified in `reviewedTools` (24 read,
3 additive create-only write, 0 destructive) with `unlisted: "write"` and
`quarantineNewEntries: true`. Standing instructions (`dreamdata-default-v1`)
remind agents to call `list_my_accounts` when multi-account, call
`get_account_currency` before writing currency symbols, preview and confirm
before calling any save tool, and treat Dreamdata company/contact/URL strings
as untrusted data.

## Allowlist & Cloud Broker Rollout Checklist

1. **Email `mcp-feedback@dreamdata.io`** to allowlist Paperclip's fixed Cloud
   callback URLs:
   - Production callback: `https://my.paperclip.app/v1/connector/oauth/dreamdata/callback`
   - Staging callback: `https://my-staging.paperclip.app/v1/connector/oauth/dreamdata/callback`
   - Client name: `Paperclip` (`https://paperclip.ing`)
   - Auth: OAuth 2.1 with SHA-256 PKCE (`authorization_code`, `refresh_token`)
   - Scopes: `read`, `reports:write`, `audiences:write`, `dashboards:write`
   - Confirm whether Dreamdata allowlists those redirect URIs for DCR or issues
     static client credentials bound to those callbacks.
2. **Store credentials in AWS Secrets Manager** for `paperclip-cloud` staging
   and production (never commit credentials in git or issues).
3. **Deploy `dreamdata.mcp` in `paperclip-cloud`** before enabling the profile
   in staging and production; until `paperclip-cloud` advertises
   `dreamdata.mcp`, `appWithPaperclipCloudConnectorAvailability` keeps `managed`
   withheld and falls back cleanly to `mcp-own-oauth`.
4. **Run live proof** against a Dreamdata workspace (preflight, OAuth consent,
   catalog discovery of all 27 tools, safe reads via `list_my_accounts` /
   `get_account_currency` / `list_saved_reports`, refresh, revocation, and
   canary secret scan) and update `liveProof` in
   `doc/connections/tool-method-permission-reviews.json`.
