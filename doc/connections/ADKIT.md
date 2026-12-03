# AdKit

Updated: 2026-12-03. Status: catalog definition reviewed against official
documentation, live provider metadata and the provider's server source. A
local instance completed discovery, client registration and the start of
sign-in. Live account qualification is outstanding.

AdKit (`adkit.so`) is an ads manager for AI agents. Its hosted MCP server reads
and changes ad campaigns on Meta, Google, TikTok, LinkedIn, Reddit, Microsoft
and X, reads results such as spend and conversions, uploads creative media,
and browses an ad library. AdKit saves each change as a draft first. It
appears in Apps and uses Paperclip's shared remote-MCP connection, vault,
catalog, grants, policies, gateway, and audit trail. It is a resource
connection, not Paperclip sign-in. No plugin, database migration, or
provider-specific runtime code is required. The definition carries a reviewed
tool list for risk classification.

Paperclip connects to AdKit's hosted MCP server at `https://mcp.adkit.so`
(Streamable HTTP) with one method:

- `mcp-oauth`: browser sign-in through AdKit's dynamic client registration.
  The connection acts as the AdKit user who signs in.

AdKit documents no API key for its MCP server, so there is no key method.

This curated connection is the polished route: it provides branding, method
guidance, and a publish warning. The same URL can also be connected from
**Connect your own MCP server**. See
[Connecting any remote MCP server](./GENERIC-REMOTE-MCP.md).

## Service involvement

AdKit hosts the MCP resource and the authorization server on the same origin.
Paperclip stores the OAuth tokens as secret references, discovers tools with
`tools/list`, and sends the access token on every governed call. Neither
Paperclip ID nor Paperclip Connect takes part. Dynamic client registration is
instance-local: each instance registers its own public client with its own
callback.

## Endpoints

| Purpose | URL |
| --- | --- |
| MCP resource | `https://mcp.adkit.so` |
| Protected-resource metadata | `https://mcp.adkit.so/.well-known/oauth-protected-resource` |
| Authorization-server metadata | `https://mcp.adkit.so/.well-known/oauth-authorization-server` |
| Issuer | `https://mcp.adkit.so` |
| Authorize | `https://mcp.adkit.so/api/mcp/oauth/authorize` |
| Token | `https://mcp.adkit.so/api/mcp/oauth/token` |
| Dynamic client registration | `https://mcp.adkit.so/api/mcp/oauth/register` |
| Paperclip connect (wizard) | `POST /api/companies/:companyId/tools/apps/connect` |
| Paperclip OAuth start | `POST /api/tools/oauth/:connectionId/start` |
| Paperclip callback | `GET /api/tools/oauth/callback` |

An unauthenticated `POST` to the MCP resource returns HTTP 401 with a
`WWW-Authenticate` header that names the protected-resource document. An
unauthenticated `GET` returns HTTP 200 with a public description of the
server, not a challenge. Paperclip reads the well-known protected-resource
document directly, so discovery does not depend on the challenge. That
document names one authorization server, the issuer above.

```mermaid
sequenceDiagram
    autonumber
    actor U as User's browser
    participant UI as Paperclip UI<br/>/apps/connect?source=adkit
    participant S as Paperclip instance server<br/>(cloud or self-hosted, same path)
    participant M as mcp.adkit.so<br/>(MCP resource, authorization server and approval screen)

    U->>UI: Click "Continue to sign in"
    UI->>S: POST /companies/:id/tools/apps/connect with galleryKey adkit
    S->>M: GET /.well-known/oauth-protected-resource (RFC 9728)
    M-->>S: authorization_servers is mcp.adkit.so
    S->>M: GET /.well-known/oauth-authorization-server (RFC 8414)
    M-->>S: authorize, token and registration endpoints
    alt First connect on this instance
        S->>M: POST /api/mcp/oauth/register (RFC 7591 DCR, public client, PKCE)
        M-->>S: client_id (stored and reused)
    else Client already known
        S->>S: Reuse stored client_id
    end
    S-->>UI: authorize URL with PKCE S256, state, scope and resource
    UI->>U: Open the authorize URL
    U->>M: GET /api/mcp/oauth/authorize (scope mcp)
    M-->>U: 302 to the AdKit approval screen at /setup
    U->>M: Sign in, choose the access level, click "Authorize agent"
    U->>S: 302 to GET /api/tools/oauth/callback with code and state
    S->>M: POST /api/mcp/oauth/token (code and code_verifier)
    M-->>S: access_token and refresh_token
    S->>M: POST / tools/list (Bearer access_token)
    M-->>S: tool catalog
    S-->>UI: Connection ready, open Permissions
```

The authorization server supports the `authorization_code` and
`refresh_token` grants, PKCE `S256`, and public clients
(`token_endpoint_auth_method: none`). It advertises one scope, `mcp`. It does
not advertise a Client ID Metadata Document or a revocation endpoint. The
server reports MCP protocol version `2024-11-05`, a handshake-based version
(see [MCP protocol versions](./MCP-PROTOCOL-VERSIONS.md)).

## Scopes

Paperclip requests `mcp`, the only scope that AdKit has. This is recorded as
an explicit review in
[`tool-method-permission-reviews.json`](./tool-method-permission-reviews.json).

The scope does not narrow access. AdKit narrows access with an access level
on each connection:

| Access level | What the connection can do |
| --- | --- |
| Read-only | View campaigns and read results. AdKit refuses a change. |
| Draft only | Create and change campaigns as drafts. AdKit saves a draft when the agent tries to publish. |
| Draft + Publish | Create and change campaigns as drafts, and publish them. |

The user chooses the level on the AdKit approval screen. If the user makes no
choice, the connection follows the default of each AdKit project. A new AdKit
project starts on Draft + Publish. The workspace role of the user is the upper
limit. Source: [Access levels](https://adkit.so/docs/agents/access-levels).

## Token behavior

These statements come from the AdKit server source. They were not exercised
through Paperclip.

- An access token is valid for 30 days. The token response carries
  `expires_in` and a refresh token.
- The grant ends when the user removes or disables the connection in AdKit,
  under **Devices & Keys**. Reconnect to continue.
- Removing the connection in Paperclip deletes the stored tokens. It does not
  remove the entry in AdKit, because AdKit has no revocation endpoint.

## Redirect constraints

Redirect constraints: `https-or-loopback-http`.

AdKit accepts an HTTPS callback on any host, and an HTTP callback on
`localhost` and `127.0.0.1`. It has no verified-domain list, so a self-hosted
Paperclip on its own HTTPS domain can use browser sign-in.

Registration probes against `https://mcp.adkit.so/api/mcp/oauth/register` on
2026-12-03. Each probe sent a public-client registration and no account
data. AdKit keeps no record of a registration: the client ID is a signed
value.

| Probed `redirect_uris` value | Result |
| --- | --- |
| `http://localhost:3100/api/tools/oauth/callback` | Accepted, HTTP 200 |
| `http://127.0.0.1:3100/api/tools/oauth/callback` | Accepted, HTTP 200 |
| `https://acme.paperclip.app/api/tools/oauth/callback` | Accepted, HTTP 200 |
| `https://paperclip.example.com/api/tools/oauth/callback` | Accepted, HTTP 200 |

AdKit answers a registration with HTTP 200, not HTTP 201. Paperclip accepts
both. The response echoes `redirect_uris`, `grant_types`, `response_types` and
`token_endpoint_auth_method: none`, and the client ID has 615 characters.

## Administrator setup

1. In AdKit, connect the ad platforms that agents should use, under
   **Settings → Integrations**. This step can also follow the connection:
   the `adkit_setup` action returns a link that a person opens.
2. In Paperclip, open **Apps → Browse → AdKit** and click
   **Continue to sign in**.
3. Sign in to AdKit. On the approval screen, read the **Access** row. Click
   **Change** to choose Read-only, Draft only, or Draft + Publish.
4. Click **Authorize agent**. Paperclip registers its own client, so no OAuth
   app and no callback registration are needed.

After the connection is ready, set the `adkit_manage` action to **Ask first**
or **Off** on the connection's **Permissions** screen if agents run
unattended.

To disconnect, remove the connection in Paperclip. Also remove the entry in
AdKit under **Devices & Keys**.

### Consent interaction

The AdKit approval screen shows the client name, the redirect URL, the access
level, the signed-in email address, and the **Authorize agent** and **Deny**
buttons. **Authorize agent** is enabled as soon as the screen loads; there is
no intentional delay. A signed-out user signs in first and returns to the same
screen. This description comes from the AdKit application source.

On 2026-12-03 a local instance built the authorize URL, and AdKit answered it
with HTTP 302 to the approval screen at `https://mcp.adkit.so/setup`. The
request carried the client name `Paperclip localhost-3199`. No person signed
in, so the screen itself was not exercised. Paperclip opens the screen in a
new window and keeps an **Open sign-in in a new tab** link for browsers that
block the window.

## Capabilities and policy

The method is risk tier S4, because the tool catalog can publish campaigns
that spend an ad budget.

The MCP resource registers 11 tools. Each tool publishes MCP annotations. The
definition carries a reviewed tool list (`reviewedTools`) with the same
result:

| Risk | Tools |
| --- | --- |
| Read (4) | `adkit_status`, `adkit_setup`, `adkit_help`, `adkit_integrations` |
| Write (3) | `adkit_upload_file`, `adkit_feedback`, `adkit_checkin` |
| Destructive (4) | `adkit_manage`, `adkit_projects`, `adkit_library`, `adkit_studio` |

- `adkit_manage` is one tool for reads and writes. It reads campaigns and
  results, and it creates, changes and publishes campaigns, ad groups and
  ads. AdKit marks it destructive, so Paperclip cannot allow its reads and
  hold its writes separately. The AdKit access level is the control that
  separates them.
- `adkit_projects` lists, creates and updates AdKit projects. AdKit marks it
  destructive because an update replaces saved fields.
- `adkit_library` browses ads from other advertisers. It also removes
  watchlist entries and replaces board fields, so AdKit marks it destructive.
- `adkit_studio` generates ad images and saves them as creative drafts. AdKit
  marks it destructive.
- `adkit_upload_file` uploads one image or video to an ad account.
- `adkit_setup` returns a link. A person must open it and sign in to the ad
  platform before an account is added.
- `adkit_integrations` reads connected GA4, Search Console and Merchant
  Center data.
- `adkit_feedback` sends a report to the AdKit team. `adkit_checkin` records
  that a new connection works.

Every other tool is a write, including a tool that AdKit adds later with a
read annotation. Add it to the list after review. A provider annotation can
raise a risk level and never lowers it.

The tool list comes from the AdKit server source and the public tool table at
<https://github.com/adkit/ads-mcp#tools>. It was not observed through
Paperclip discovery.

## Transport and auth

- Transport: `mcp_remote`, Streamable HTTP.
- OAuth: DCR, public client, PKCE, scope `mcp`. Acts for the AdKit user who
  signs in, within that user's workspace role and the access level of the
  connection.

## Resource filters

None. AdKit documents no query or header option that narrows the hosted
server. Tools take a project per call. Narrow further with the AdKit access
level and with per-action policies.

## Manifest

| Field | Value |
| --- | --- |
| Slug | `adkit` |
| Category | `analytics` |
| Methods | `mcp-oauth` (`dcr`, S4, scope `mcp`) |
| Server URL | `https://mcp.adkit.so` |
| Console links | docs `https://adkit.so/docs/agents/access-levels` |
| Capability profile | `write` (one method, so no picker; its description, with the publish warning, shows before sign-in) |
| Reviewed tools | 4 read, 3 write, 4 destructive, unlisted `write`, no quarantine |

The definition source is `scripts/app-definition-overrides/adkit.json`. The
`adkit` row in `packages/shared/src/self-serve-mcp-research.json` makes the
app connectable.

## Governance defaults

- Default profile and bindings: the standard connection profile; every
  discovered action starts Allowed under the current product default.
- Policies: operators narrow `adkit_manage`, `adkit_upload_file` and
  `adkit_studio` to Ask first or Off on the Permissions screen.
- Risk: the reviewed tool list in the definition, raised by the AdKit tool
  annotations where they are stricter.
- Quarantine rules: the shared defaults; no AdKit-specific exceptions.

## Brand provenance

Both files are the AdKit icon files that AdKit supplied. They are used
unchanged. The dark file is AdKit's own dark variant, not a recolor: the
light file draws the spark in dark gray, which is not visible on the dark
frame.

| File | Source | SHA-256 |
| --- | --- | --- |
| `ui/public/brands/apps/adkit.svg` (1300×1300 viewBox) | Supplied by AdKit (`logo-icon.svg`) | `2ffcc4c20ba4d2533f2e0c8b3f167c4f4b1a5e397397ecfd34ca3a1c9a28e140` |
| `ui/public/brands/apps/adkit-dark.svg` (1300×1300 viewBox) | Supplied by AdKit (`logo-icon-dark.svg`) | `cbbf075b438291b7840ddb67a312f7b63a3b4fb5b35780632616476778a7b3f5` |

## Validation hook

Environment: local instance in `local_trusted` mode at
`http://127.0.0.1:3199`, embedded database, 2026-12-03, on `master` at
`0208bbfbf` plus this definition. No AdKit account was used, so the lifecycle
stops before consent.

| Scenario | `mcp-oauth` |
| --- | --- |
| Setup and consent | Partial. The AdKit card and both icons show in Apps in the light and dark themes. `/apps/connect?source=adkit` opened the sign-in method. Preflight reported a reachable endpoint (HTTP 401), OAuth metadata and a registration endpoint. Consent: not run. |
| Authentication | Partial. Discovery selected the issuer `https://mcp.adkit.so`. Registration returned a public client for `http://localhost:3199/api/tools/oauth/callback`, and Paperclip saved a draft connection. The authorize URL carried PKCE `S256`, `state`, the scope `mcp` and the resource `https://mcp.adkit.so`. AdKit answered it with HTTP 302 to its approval screen. Sign-in and the token exchange: not run. |
| Catalog and configuration | Not run. A unit test covers the reviewed tool list. |
| Allowed execution | Not run. |
| Denied execution | Not run. |
| Runtime delivery | Not run. |
| Refresh and recovery | Not run. |
| Revoke and reconnect | Not run. |
| Activity and secret handling | Not run. |

Limits of this evidence:

- No sign-in, token exchange, tool discovery or governed call was made
  through Paperclip. The draft connection never became active.
- The token lifetime, the refresh grant and the approval screen are described
  from the AdKit source, not from an observed connection.
- Sign-in from an HTTPS instance was not exercised. Registration with an HTTPS
  callback was probed and accepted.
