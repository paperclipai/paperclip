# Workload identity sign-in for remote MCP servers

Paperclip can sign in to a remote MCP server with the OAuth Workload
Authorization Grant (WAG,
[draft-carleton-workload-authz-grant](https://datatracker.ietf.org/doc/draft-carleton-workload-authz-grant/)).
The server's authorization server trusts the company's Paperclip issuer once.
After that, each agent gets its own short-lived token at call time. No keys and
no tokens are stored, and agents never see the grant or the token.

The feature is experimental. Turn on **Settings → Experimental → Workload
identity sign-in** (`enableWorkloadAuthorizationGrant`) to offer it. Turning it
off hides setup only; existing connections keep running.

## Requirements

- The Paperclip instance has a public HTTPS address with no port
  (`PAPERCLIP_PUBLIC_URL`), or a dedicated issuer address
  (`PAPERCLIP_WORKLOAD_IDENTITY_PUBLIC_URL`) for a private instance. The
  authorization server fetches the issuer's keys from it. See [the workload identity issuer](../../docs/api/workload-identity.md).
- The MCP server uses HTTPS and names its authorization server in its
  protected-resource metadata or `WWW-Authenticate` challenge, or the admin
  enters the authorization server's address.
- The authorization server publishes RFC 8414 or OIDC metadata with a
  `token_endpoint`. It does not have to list the grant: some servers list it
  only after the issuer is registered. Setup shows a note when neither
  `urn:ietf:params:oauth:grant-type:jwt-bearer` nor
  `urn:ietf:params:oauth:grant-profile:wag` is listed, and Test connection
  decides.
- Organization (shared) connections only. A personal connection signs in as
  its person.

## Setup

1. In **Apps → Connect an app → Connect your own MCP server**, enter the
   server's address. Under **How this server signs in → Change**, choose
   **Workload identity**, then **Continue**.
2. Paperclip finds the authorization server, saves a draft connection and
   publishes the company's signing key. The screen shows the values to register
   in the authorization server as a trusted workload identity provider:
   - Issuer: `https://<instance>/oidc/companies/<companyId>`
   - Key set (JWKS) URL: `<issuer>/jwks.json`
   - Audience: the authorization server's own issuer
3. Click **Test connection**. Paperclip exchanges a grant for the connection
   itself, lists the server's tools with the token, and turns the connection on.
   A refused test leaves the draft, so the admin can fix the authorization
   server and test again. **Start over** begins a new draft, for example with a
   different authorization server; the old draft stays in Apps until removed.

API: `POST /api/companies/{companyId}/tools/workload-grant`,
`GET /api/tool-connections/{connectionId}/workload-grant`,
`POST /api/tool-connections/{connectionId}/workload-grant/test`. All need
`connections:configure`. Creating and testing write
`tool_connection.workload_grant_created` and
`tool_connection.workload_grant_verified` activity entries.

## The grant

Paperclip signs each grant with the company's workload identity key (ES256):

| Field | Value |
|---|---|
| header `typ` | `oauth-wag+jwt` |
| `iss` | the company's issuer |
| `sub` | `agent:<agentId>` for an agent call; `connection:<connectionId>` for setup, catalog discovery and health checks |
| `aud` | the authorization server's issuer |
| `iat`, `exp` | 45 seconds apart |
| `jti` | random, new for each grant |
| `nickname` | the agent's name, at most 64 characters (display only) |

The token request is
`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`, `assertion`, and
`resource` (the MCP server URL, RFC 8707). It has no client authentication and
no `scope`. Paperclip ignores a `refresh_token` in the response.

`sub` and `aud` come from the server-side session and the connection's saved
settings, never from agent input. Each grant writes a
`workload_identity.grant_issued` tool-access audit event with the key ID,
subject, audience and expiry. The grant itself is never stored or logged.

## Tokens at call time

- The gateway caches one token per connection and subject until shortly before
  `expires_in` (default 5 minutes when the server omits it). The cache is in
  memory and bounded.
- A 401 from the MCP server drops the calling agent's cached token and exchanges
  a new grant. A tool call is never replayed: the caller gets
  `credentials_refreshed_retry_required` and retries. Opening an MCP session,
  listing tools, and reading resources or prompts retry once, because they have
  no side effects.
- Authorization server refusals are shown in plain words. The server's own error
  text is not shown:
  - `invalid_grant` becomes `workload_grant_not_trusted`. Servers use it both
    for an issuer they do not trust and for an agent they do not allow.
  - `invalid_target`, `invalid_scope` and `unauthorized_client` become
    `workload_grant_refused`.
  - `unsupported_grant_type` becomes `workload_grant_unsupported`.
  - Other failures become `workload_grant_unavailable`.
- A failed token request or a refusal for one agent does not change the
  connection's health, so other agents keep their tools. Health checks and tool
  discovery always sign in as the connection, whoever starts them, and report a
  problem with the whole connection.
- If the instance's public address changes after setup, signing stops with
  `workload_identity_issuer_changed`. Set the connection up again so the
  authorization server trusts the new issuer.

## Revoking access

- Disable or delete the connection in Paperclip. Signing stops at once.
- Remove the issuer, or one agent's subject, in the authorization server.
  Tokens already issued expire on their own schedule.
- An emergency key rotation (`POST /api/companies/{companyId}/workload-identity/rotation`
  with `{"step":"emergency"}`) stops every grant signed with the old key.

## Limits

- The WAG draft is an individual draft and can change.
- Grants are bearer assertions. The draft leaves sender-constrained tokens and
  mandatory replay checks open. Paperclip sends a fresh `jti` each time, so an
  authorization server can reject reuse.
- Each agent appears as its own workload in the authorization server. Setup and
  health checks add one more workload for the connection itself.
