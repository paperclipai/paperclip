# Efekto

Efekto makes Facebook and Instagram lead ads from a business website, publishes them on the business's ad account and reports spend, inquiries and cost per inquiry. This document describes the curated Track A connector for Efekto's provider-hosted MCP server.

Status: curated remote MCP definition, `catalogVisible: false`. Public discovery verified. Account-bound live proof recorded on 2026-12-04 for setup, sign-in, catalog and read calls (see [Live proof status](#live-proof-status)).

## Vendor

- App key / name / owner: `efekto` / Efekto / Efekto (efekto.ai)
- Track: A (Curated Remote MCP)
- Reason for track choice: Efekto publishes an official, Cloud-reachable Streamable HTTP MCP server with OAuth 2.1, PKCE, DCR and CIMD. Its tool surface covers the reads and writes listed below, so no REST adapter is necessary.
- Security tier: S4. Some actions start or increase ad spend on the business's ad account.

## User Jobs (Top 3-5)

1. Check what is missing before the business's first campaign can start (`get_account_status`).
2. Show the ads Efekto would make for a website, before sign-up work is done (`preview_ads_from_website`).
3. Review pending ads and approve or reject them (`list_pending_ads`, `approve_ads`, `reject_ad`).
4. Report spend, inquiries and cost per inquiry, and list recent inquiries (`get_campaign_results`, `list_leads`).
5. Publish approved ads, pause or resume a campaign, and change the daily budget (`publish_ads`, `pause_campaign`, `resume_campaign`, `set_daily_budget`).

## Transport & Auth

- Transport & endpoint: `mcp_remote`, `https://efekto.ai/api/mcp` (Streamable HTTP).
- Auth mode & OAuth client ownership: `oauth`, `ownershipModes: ["dcr"]`, `oauthClientRegistration` left unset (default client selection). The authorization server advertises CIMD (`client_id_metadata_document_supported: true`) and DCR, so an instance with a public HTTPS callback uses a Client ID Metadata Document, and a loopback or private instance falls back to DCR.
- Scopes (exact reviewed allowlist): `efekto`, `offline_access`. These are the only scopes in the protected-resource and authorization-server metadata, and the `WWW-Authenticate` challenge asks for both.
- Grant identity: `organization` (default). The connection acts for one Efekto user. Efekto limits budget and spend actions to the account owner or an admin.
- Secret storage: `paperclip_vault`.
- Revocation behavior: tokens can be revoked at `https://efekto.ai/api/oauth/revoke` (RFC 7009). Removing the connection in Paperclip stops all calls.

## Connection Flow

```mermaid
sequenceDiagram
    participant U as Admin
    participant P as Paperclip instance
    participant E as efekto.ai
    P->>E: POST /api/mcp (no token)
    E-->>P: 401 WWW-Authenticate with resource_metadata
    P->>E: GET /.well-known/oauth-protected-resource/api/mcp
    P->>E: GET /.well-known/oauth-authorization-server
    alt Instance has a public HTTPS callback
        Note over P,E: CIMD: client_id is the instance's metadata document URL, no registration request
    else Loopback or private instance
        P->>E: POST /api/oauth/register (DCR, public client, PKCE S256)
    end
    U->>E: GET /oauth/authorize (sign in and approve)
    E-->>P: redirect to /api/tools/oauth/callback with code and iss
    P->>E: POST /api/oauth/token (code and PKCE verifier)
    P->>E: POST /api/mcp with bearer token (tools/list)
```

- Discovery: `https://efekto.ai/.well-known/oauth-protected-resource/api/mcp`, `https://efekto.ai/.well-known/oauth-authorization-server`
- Authorize: `https://efekto.ai/oauth/authorize`
- Token: `https://efekto.ai/api/oauth/token`
- Client registration: CIMD first (no request to Efekto), DCR at `https://efekto.ai/api/oauth/register` as the fallback
- Revocation: `https://efekto.ai/api/oauth/revoke`
- Callback: the instance's own `/api/tools/oauth/callback`
- Redirect constraints: `https-or-loopback-http` (declared, not yet probed with a live registration).
- Service involvement: neither Paperclip ID nor the Paperclip Cloud broker participates. Client registration (CIMD or DCR) is instance-local.

## Administrator Setup

- What the admin must register: nothing. The instance identifies itself with a CIMD client ID when its callback is public HTTPS, and otherwise registers its own public client through DCR.
- Instance prerequisites: a reachable callback URL. An Efekto account for the business. Publishing ads needs an active Efekto plan.
- How to verify end to end: connect with **Sign in with Efekto**, confirm the catalog lists the 12 tools below, then run `get_account_status` from Permissions > Test.

## Actions & Governance

| Tool | Risk | Recommended status | Notes |
| --- | --- | --- | --- |
| `get_account_status` | read | Allowed | Account and campaign readiness. |
| `list_businesses` | read | Allowed | Businesses the user can access. |
| `preview_ads_from_website` | read | Allowed | Generates preview ads for a URL. Takes about a minute. |
| `list_pending_ads` | read | Allowed | Ads waiting for approval. |
| `get_campaign_results` | read | Allowed | Spend, inquiries, cost per inquiry. |
| `list_leads` | read (personal data) | Allowed or Ask first | Returns names, phone numbers and email addresses of people who answered the ads. |
| `approve_ads` | write | Ask first | Approved ads can be published later. |
| `reject_ad` | write | Ask first | Rejects one ad. |
| `pause_campaign` | write | Ask first | Stops spend. |
| `publish_ads` | write, spend | Ask first | Two-step: the first call returns a summary and a one-time confirmation token, the second call with the token publishes. |
| `resume_campaign` | write, spend | Ask first | Two-step, as above. |
| `set_daily_budget` | write, spend | Ask first | Two-step. Provider caps raises (one raise per 24 hours, limited multiple of the current budget, owner or admin only). |

The two-step confirmation is enforced by Efekto, independent of Paperclip action policies. Paperclip's Ask first policy adds a human review before each call.

## Maintenance

- Owner of the provider server and its documentation: Efekto (hello@efekto.ai, https://efekto.ai/docs/mcp).
- Tool names and the confirmation flow are documented at https://efekto.ai/docs/mcp. Changes to tools should be reflected in `tool-method-permission-reviews.json`.

## Live proof status

| Scenario | Result |
| --- | --- |
| Preflight (public metadata) | pass: `POST /api/mcp` returns 401 with `WWW-Authenticate` and `resource_metadata`; both metadata documents fetched on 2026-12-03 |
| Setup & consent | pass (2026-12-04): loopback instance registered a public client through DCR; authorize request carried PKCE S256, `resource=https://efekto.ai/api/mcp`, `scope=efekto offline_access`; consent approved on an Efekto demo account |
| Authentication | pass: callback on `/api/tools/oauth/callback` completed, connection status `active` |
| Catalog & config | pass: catalog lists the 12 tools in the table above (6 read, 4 write, 2 destructive) |
| Allowed execution | pass: `get_account_status` returned readiness for a demo business (without `brand_id` on a multi-business account it returns the business list, as documented); `preview_ads_from_website` returned 3 ads and a sample inquiry |
| Denied execution | not run (spend tools not exercised) |
| Runtime delivery | not run |
| Refresh & recovery | not run |
| Revoke & reconnect | not run |
| Activity & redaction | not run |
