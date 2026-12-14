# Soldy

Use the hosted Soldy MCP server to browse product ad templates and workspace assets, estimate costs, create media and check existing jobs. The connector uses an individual grant for one workspace. The Paperclip instance registers its own public client. Neither Paperclip ID nor the Paperclip Cloud OAuth broker participates.

## Setup

Use a Soldy account with access to the target workspace and an instance that can reach the MCP and authorization servers over HTTPS. The callback must use HTTPS or loopback HTTP. An administrator does not need to register an OAuth app manually.

1. Choose Soldy and restrict access to the intended agents.
2. Sign in to Soldy. Review the workspace and grant before approval. No special approval-button delay has been verified.
3. Check that writes and destructive actions use **Ask first** or **Off** before granting agents access. Keep card-only actions off for text-only runtimes.
4. Verify that `get_workspaces` returns the intended workspace. Check `get_marketing_templates` for ad templates. Both are reads.
5. Remove the connection to stop agent access. Check that the removed connection can no longer call a tool. Reconnect to select a different workspace.

## Protocol

The instance uses Streamable HTTP. The protected resource is `https://mcp.soldy.ai/mcp`. The issuer is `https://api.soldy.ai`. The user approves workspace access (`soldy:workspace`) and renewal (`offline_access`). The server has no separate read-only grant for this resource. Store credentials in the instance vault.

```mermaid
sequenceDiagram
  participant P as Paperclip instance
  participant B as User browser
  participant M as mcp.soldy.ai
  participant A as api.soldy.ai
  P->>M: GET /.well-known/oauth-protected-resource/mcp
  P->>A: GET /.well-known/oauth-authorization-server
  P->>A: POST /api/v1/mcp-oauth/register
  P->>B: Start sign-in with PKCE S256
  B->>A: GET /api/v1/mcp-oauth/authorize
  B->>P: Return to /api/tools/oauth/callback
  P->>A: POST /api/v1/mcp-oauth/token
  P->>M: POST /mcp with the workspace grant
```

The issuer advertises refresh at the same token endpoint and revocation at `https://api.soldy.ai/api/v1/mcp-oauth/revoke`. Verify provider revocation separately from local removal.

## Action review and sources

Created media consumes workspace credits. Four generation tools and `delete_quick_task` are classified as destructive. Recheck prices before approving generation and avoid resubmitting existing jobs. Uploads, saved products and avatars change the workspace. Tool arguments and supplied media go to Soldy.

The [Soldy MCP repository](https://github.com/solgers/soldy-mcp) documents the hosted endpoint. Use the [published tool registrations](https://github.com/solgers/soldy-mcp/tree/main/server/tools) to review changes against workspace-bound discovery. Update the method permission record and catalog override together. Keep new entries quarantined until reviewed. The bundled 180 by 180 PNG is the [Soldy plugin mark](https://github.com/solgers/soldy-mcp/blob/main/plugins/soldy/assets/logo.png).

Only public metadata and local fixtures have been checked. An isolated live test must cover browser consent, workspace access, a blocked action, approval cancellation, refresh, revocation and redacted audit events.
