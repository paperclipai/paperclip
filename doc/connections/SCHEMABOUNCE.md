# SchemaBounce

Updated: 2026-11-29. Status: catalog definition reviewed against public
provider metadata; live account qualification outstanding.

SchemaBounce hosts AI agents and exposes them through a hosted MCP server. The
tools cover agents and their runs, tasks, approvals, workflows, schedules,
goals, metrics and agent memory, plus pipelines, schemas, connections, sinks,
the audit log and workspace settings. It appears in Apps and uses Paperclip's
shared remote-MCP connection, vault, catalog, grants, policies, gateway and
audit trail. No plugin, provider-specific runtime code or database migration is
added.

Paperclip connects to `https://mcp.schemabounce.com/mcp` (Streamable HTTP) with
one method:

- `mcp-oauth`: browser sign-in through SchemaBounce's dynamic client
  registration. The connection acts as the user who signs in. A customer may
  instead supply their own registered OAuth client (`customer` ownership).

SchemaBounce documents no API key for this server, so there is no key method.
Provider documentation: https://schemabounce.com/docs/builders/hosted-mcp.

## Connection flow

1. Paperclip requests the MCP resource without a token and reads
   `https://mcp.schemabounce.com/.well-known/oauth-protected-resource`, which
   names `https://api.schemabounce.com` as the authorization server.
2. Paperclip reads
   `https://api.schemabounce.com/.well-known/oauth-authorization-server` and
   registers a client at its `registration_endpoint`.
3. The operator is redirected to the authorization endpoint with PKCE `S256`
   and the resource indicator, signs in and approves access.
4. Paperclip exchanges the code at the token endpoint and stores the tokens as
   secret references. It discovers tools with `tools/list`.

## Endpoints

| Purpose | URL |
| --- | --- |
| MCP resource | `https://mcp.schemabounce.com/mcp` |
| Protected-resource metadata | `https://mcp.schemabounce.com/.well-known/oauth-protected-resource` |
| Authorization-server metadata | `https://api.schemabounce.com/.well-known/oauth-authorization-server` |
| Authorize | `https://api.schemabounce.com/api/v1/oauth/authorize` |
| Token | `https://api.schemabounce.com/api/v1/oauth/token` |
| Dynamic client registration | `https://api.schemabounce.com/api/v1/oauth/register` |
| Revocation | `https://api.schemabounce.com/api/v1/oauth/revoke` |
| Paperclip callback | `/api/tools/oauth/callback` |

The authorization server advertises `authorization_code`, `refresh_token` and
`client_credentials` grants, PKCE `S256`, the token endpoint auth methods
`client_secret_basic` and `none`, and resource indicators. Redirect constraint:
`https-or-loopback-http`.

## Scopes

The protected-resource metadata lists 18 scopes: `state:read`, `state:write`,
`operations:read`, `pipeline:read`, `pipeline:write`, `discovery:read`,
`environments:read`, `schemas:read`, `schemas:write`, `audit:read`,
`connections:read`, `connections:write`, `sinks:read`, `sinks:write`,
`adl:read`, `adl:write`, `settings:read` and `settings:write`. Paperclip
requests all of them, because the tool catalog spans every area and Paperclip
does not request per-tool scopes. This is recorded as an explicit review in
[`tool-method-permission-reviews.json`](./tool-method-permission-reviews.json).

## Risk tier

The method is `S4`. The server exposes read and write tools in one catalog,
including delete actions and tenant-administrative areas (connections,
credentials, billing and workspace settings). That matches the S4 definition in
[First 30 matrix](./FIRST-30-MATRIX.md#security-tiers): tenant-wide admin and
irreversible writes. Tool calls are bounded by the signed-in user's SchemaBounce
workspace permissions. Some SchemaBounce changes also park for human approval on
the SchemaBounce side.

## Administrator setup

Nothing needs to be registered: Paperclip registers its own client the first
time someone connects. The instance needs an HTTPS or loopback origin.

1. In Paperclip, open **Apps**, select **SchemaBounce** and continue to
   SchemaBounce.
2. Sign in to SchemaBounce and approve access.
3. On the connection's **Permissions** screen, set delete and administrative
   actions to **Ask first** or **Off** if agents run unattended.

To disconnect, remove the connection in Paperclip.

## Evidence and limits

- Public metadata fetched 2026-11-29: the protected-resource document, the
  authorization-server document and their endpoints, as listed above.
- Artwork: the SchemaBounce favicon (192 by 192 PNG) supplied by the
  provider's own site repository. The same file serves both themes.
- Not run: an account-bound connection, tool discovery, a governed write and
  revocation. Do not describe this entry as production-qualified until those
  checks pass.
