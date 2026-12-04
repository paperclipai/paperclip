# GreenTick

Updated: 2026-12-04. Status: catalog definition reviewed against the public
MCP server and its authorization-server metadata. Live account qualification
is outstanding.

GreenTick (`greentick.ai`) is a WhatsApp Business platform. Account owners
send messages, file templates, schedule broadcasts, and run automations. The
hosted MCP server lets an agent do that work in the signed-in owner's account.
It appears in Apps and uses Paperclip's shared remote-MCP connection, vault,
catalog, grants, policies, gateway, and audit trail. It is a resource
connection, not Paperclip sign-in. No plugin, database migration, or
provider-specific adapter is required.

Paperclip connects to `https://api.greentick.ai/mcp` (Streamable HTTP) with
one method:

- `mcp-oauth`: browser sign-in. On a public HTTPS origin, Paperclip presents
  its Client ID Metadata Document. `client_id` is
  `{origin}/api/tools/oauth/client-metadata`. `redirect_uri` is
  `{origin}/api/tools/oauth/callback`. The client is public. There is no
  client secret. PKCE is S256.

GreenTick rejects a `gt_live_` API key, so there is no key method. Dynamic
registration on GreenTick accepts only a loopback redirect on the path
`/callback`. Paperclip's callback path is `/api/tools/oauth/callback`, so a
loopback Paperclip cannot sign in. Review and customer setup use a public
HTTPS origin.

The same URL can also be connected from **Connect your own MCP server**. See
[Connecting any remote MCP server](./GENERIC-REMOTE-MCP.md).

## Service involvement

GreenTick hosts the MCP resource and the authorization server. Paperclip
stores the OAuth tokens as secret references, discovers tools with
`tools/list`, and sends the token on every governed call. Neither Paperclip
ID nor Paperclip Connect participates. Cloud and self-hosted instances use
the same path when the instance origin is public HTTPS.

## Endpoints

| Purpose | URL |
| --- | --- |
| MCP resource | `https://api.greentick.ai/mcp` |
| Protected-resource metadata | `https://api.greentick.ai/.well-known/oauth-protected-resource` |
| Authorization-server metadata | `https://api.greentick.ai/.well-known/oauth-authorization-server` |
| Authorize | `https://api.greentick.ai/oauth/authorize` |
| Token | `https://api.greentick.ai/oauth/token` |
| Sign-in page | `https://dashboard.greentick.ai` |

The authorization server supports `authorization_code` and `refresh_token`,
PKCE `S256`, public clients, Client ID Metadata Documents, and the scopes
`mcp` and `offline_access`. Access tokens last 1 hour. Refresh tokens last
30 days and rotate on each refresh. The consent response includes `iss` set
to `https://api.greentick.ai`.

## Scopes

Paperclip requests `mcp` and `offline_access`. There is no read-only scope.
The owner needs a Starter, Standard, or Premium plan. The grant is personal:
tools act as the GreenTick owner who signs in.

## Capabilities and policy

The definition's `reviewedTools` list is the risk source. Customer-messaging
tools are destructive and start as Ask first: `send_message`,
`send_conversation_media`, `send_catalog_message`, `send_product_message`,
`send_product_list`, `send_product_carousel`, `send_flow`,
`schedule_broadcast`, `enroll_automation`, `send_ad_conversions`,
`enable_ai_bot`, `publish_workflow`, `set_workflow_active`, and
`publish_flow`. Deletes, `discard_workflow_draft`, and `deprecate_flow` are
destructive too, so a new connection asks before removing saved data.

Other documented mutations are writes. That includes `cancel_scheduled_message`,
`create_template`, `create_contacts`, `upload_media`, `disable_ai_bot`, and
`assign_conversation`. A name that is not on the list is a write, including
when the server marks it read-only. A provider hint can raise a tool's risk.
It cannot lower it.

A draft is not a send. A success with `scheduled: true` is scheduled, not
delivered. The connector does not buy, change, pause, or cancel a plan, and
it does not take payment.

## Live proof

Not run in this change. Qualification needs a public HTTPS Paperclip origin
and a Starter, Standard, or Premium owner with no second factor. Stop after
listing accounts and approved templates. Do not send, schedule, enroll, or
publish during the first read.
