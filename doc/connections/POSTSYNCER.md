# PostSyncer

PostSyncer is a social media scheduler for 14 networks. People write, schedule and publish posts on the social accounts they connect in PostSyncer, read post and account analytics, and answer comments and Google reviews. This document describes the curated Track A connector for PostSyncer's provider-hosted MCP server.

Status: curated remote MCP definition, connectable and kept out of Browse (`catalogVisible: false`, listed in `APP_STORE_HIDDEN_SLUGS`). Public discovery verified on 2026-12-04. Account-bound live proof ran on a local instance on 2026-12-10 for setup, consent, catalog and one safe read (see [Live proof status](#live-proof-status)).

## Vendor

- App key / name / owner: `postsyncer` / PostSyncer / PostSyncer, LLC (postsyncer.com)
- Track: A (Curated Remote MCP)
- Reason for track choice: PostSyncer publishes an official, Cloud-reachable Streamable HTTP MCP server with OAuth 2.1, PKCE and DCR. Its tool surface covers the reads and writes listed below, so no REST adapter is necessary.
- Security tier: S4. Agents can publish posts and replies from the business's own social accounts, and delete actions are permanent.

## User Jobs (Top 3-5)

1. Write a post and save it as a draft, schedule it, or publish it now on one or more connected social accounts (`list-accounts`, `create-post`).
2. Report which posts and accounts did best (`get-analytics-summary`, `get-analytics-post`, `get-analytics-account`).
3. Answer new comments and Google reviews (`list-comments`, `create-comment`, `list-reviews`, `reply-to-review`).
4. Keep the calendar in order: list, change or remove scheduled posts (`list-posts`, `update-post`, `delete-post`).
5. Add media to the library for the next posts (`upload-media-from-url`, `list-media`).

## Transport & Auth

- Transport & endpoint: `mcp_remote`, `https://postsyncer.com/mcp` (Streamable HTTP; MCP 2025-11-25, also 2025-06-18 and 2025-03-26).
- Auth mode & OAuth client ownership: `oauth`, `ownershipModes: ["dcr"]`, `oauthClientRegistration` left unset (default client selection). The authorization server advertises DCR and no CIMD, so every instance registers its own public client.
- Scopes (exact reviewed allowlist): `mcp:use`. It is the only scope in the protected-resource metadata. It gives the connection the signed-in user's access through every tool, limited to the workspaces that user belongs to and to that user's role in each.
- Grant identity: `organization` (default). The connection acts for one PostSyncer user.
- Secret storage: `paperclip_vault`.
- Token lifetimes: access tokens last 15 days and refresh tokens 30 days. Each refresh returns a new refresh token and revokes the one used.
- Revocation behavior: PostSyncer has no token revocation endpoint today. Removing the connection in Paperclip stops all calls, and the stored tokens stop working when they expire.

## Connection Flow

```mermaid
sequenceDiagram
    participant U as Admin
    participant P as Paperclip instance
    participant S as postsyncer.com
    P->>S: POST /mcp (no token)
    S-->>P: 401 WWW-Authenticate with resource_metadata
    P->>S: GET /.well-known/oauth-protected-resource/mcp
    P->>S: GET /.well-known/oauth-authorization-server/mcp
    P->>S: POST /oauth/register (DCR, public client, PKCE S256)
    U->>S: GET /oauth/authorize (sign in and approve)
    S-->>P: redirect to /api/tools/oauth/callback with code
    P->>S: POST /oauth/token (code and PKCE verifier)
    P->>S: POST /mcp with bearer token (tools/list)
```

- Discovery: `https://postsyncer.com/.well-known/oauth-protected-resource/mcp`, `https://postsyncer.com/.well-known/oauth-authorization-server/mcp` (issuer `https://postsyncer.com/mcp`)
- Authorize: `https://postsyncer.com/oauth/authorize`
- Token: `https://postsyncer.com/oauth/token`
- Client registration: DCR at `https://postsyncer.com/oauth/register`
- Callback: the instance's own `/api/tools/oauth/callback`
- Redirect constraints: `https-or-loopback-http`. The server accepts any redirect URI a client registers. Loopback `http://localhost` callbacks are in use by other MCP clients today. Not yet probed with a Paperclip registration.
- Service involvement: neither Paperclip ID nor the Paperclip Cloud broker participates. Client registration is instance-local.

## Administrator Setup

- What the admin must register: nothing. The instance registers its own public client through DCR.
- Instance prerequisites: a reachable callback URL and a PostSyncer account with at least one social account connected in PostSyncer. A free PostSyncer account works: it has 2 connected social accounts and 30 posts a month. Labels, campaigns and repeating posts need a paid plan.
- How to verify end to end: connect with **Sign in with PostSyncer**, confirm the catalog lists the tools, then run `list-workspaces` from Permissions > Test.

## Actions & Governance

The catalog has up to 148 tools for OAuth connections. The 14 client approval tools show only in workspaces that have client approvals on. Every tool declares `readOnlyHint` or `destructiveHint`. The table lists the main ones; the full list with hints is at https://postsyncer.com/docs/mcp/tools-reference.

The definition's `reviewedTools` classifies all 150 tools from those published hints: 58 read, 57 write and 35 destructive (reviewed 2026-12-10). A new connection starts read tools on Allowed and every write and destructive tool on Ask first (`recommendedDefaultsForApp`), because the OAuth grant carries the signed-in user's full role and its writes publish from the business's own social accounts. A tool PostSyncer adds later counts as a write and is quarantined until someone reviews it (`unlisted: "write"`, `quarantineNewEntries: true`). An admin can move a tool to Allowed afterwards.

| Tool | Risk | Recommended status | Notes |
| --- | --- | --- | --- |
| `list-workspaces` | read | Allowed | Workspaces the user owns or joined. |
| `list-accounts` | read | Allowed | Connected social accounts and their IDs. |
| `list-posts`, `get-post` | read | Allowed | Drafts, scheduled and published posts. |
| `get-analytics-summary`, `get-analytics-post`, `get-analytics-account` | read | Allowed | Views, likes, comments and followers. |
| `list-comments`, `list-reviews` | read | Allowed | Comments and Google reviews PostSyncer collects. |
| `list-media` | read | Allowed | The workspace's media library. |
| `create-post` | write, external send | Ask first | Saves a draft, schedules a post, or publishes it now on the chosen networks. |
| `update-post` | destructive | Ask first | Changes a draft or a scheduled post; it overwrites what was there. |
| `create-comment` | write, external send | Ask first | A reply is posted publicly on the network. |
| `reply-to-review` | destructive, external send | Ask first | The reply is public on Google and replaces an earlier reply. |
| `hide-comment` | destructive | Ask first | Hides a comment on its network. |
| `upload-media-from-url` | write | Ask first | Adds a file to the media library. Safe to move to Allowed. |
| `delete-post` and the other `delete-*` tools | destructive | Ask first | Permanent. |
| `delete-account` | destructive | Ask first | Disconnects a social account from PostSyncer. |

When a tool can't do what was asked (a missing permission, a wrong field, a plan limit), it answers with an error result that says why. The server allows 60 requests a minute per user and answers `429` with `Retry-After` past that.

## Maintenance

- Owner of the provider server and its documentation: PostSyncer (support@postsyncer.com, https://postsyncer.com/docs/mcp/overview).
- Changes that affect clients are listed in https://postsyncer.com/docs/changelog. Changes to tools should be reflected in `reviewedTools` in `scripts/app-definition-overrides/postsyncer.json` and in `tool-method-permission-reviews.json`.

## Live proof status

| Scenario | Result |
| --- | --- |
| Preflight (public metadata) | pass: `POST /mcp` without a token returns 401 with `WWW-Authenticate` and `resource_metadata`; protected-resource and authorization-server metadata fetched on 2026-12-04 |
| Setup & consent | pass (2026-12-10, local instance): **Connect your own MCP server** with `https://postsyncer.com/mcp` detected browser sign-in, DCR registered Paperclip's own client, and PostSyncer's consent page asked for `mcp:use`. Connecting with `galleryKey: "postsyncer"` and method `mcp-oauth` created a draft whose sign-in URL requests `mcp:use` with `resource=https://postsyncer.com/mcp` |
| Authentication | pass: authorization code exchange with PKCE S256 succeeded; the connection is active with scope `mcp:use` |
| Catalog & config | pass: 148 actions (50 Read, 98 Write) for an account whose workspace has client approvals on |
| Allowed execution | pass: `list-workspaces` from Permissions > Test returned 7 workspaces in 0.8s |
| Denied execution | not run |
| Runtime delivery | not run |
| Refresh & recovery | not run |
| Revoke & reconnect | not run |
| Activity & redaction | not run |
