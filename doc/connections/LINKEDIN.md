# LinkedIn Connection

Paperclip connects to LinkedIn through a reviewed native REST adapter (`server/src/services/connectors/linkedin/`) because LinkedIn does not publish an official remote MCP server.

## Scope & v1 vs. v2 Capabilities

LinkedIn separates its APIs into two approval tiers:

- **v1 (Self-Serve — shipped):** Uses *Sign In with LinkedIn using OpenID Connect* (`openid`, `profile`, `email`) and *Share on LinkedIn* (`w_member_social`).
  - `linkedin_get_profile` (`read`): Reads the authenticated member's profile and `urn:li:person:<sub>`. Also used for health checks (`probe()`).
  - `linkedin_create_post` (`destructive`, S4): Publishes a personal text or link/article post via `POST https://api.linkedin.com/rest/posts`. Always derives `author` from the authenticated grant so callers cannot spoof another member.
  - `linkedin_delete_post` (`destructive`, S4): Deletes a personal post by URN via `DELETE https://api.linkedin.com/rest/posts/{encoded_urn}`.
- **v2 (Deferred — requires LinkedIn Community Management API commercial review):** Company Page posting, reading posts/comments (`r_member_social` / `r_organization_social`), analytics, and programmatic 365-day refresh tokens.
- **Not supported by LinkedIn public APIs:** DMs/messaging, connection requests, feed browsing, and people search.

## Service Involvement Statement

- **Managed method (`managed`, `platform_shared`):** Uses **Paperclip Cloud** (`my.paperclip.app/v1/connector/oauth/linkedin/callback`, profile `linkedin.share`) for the fixed LinkedIn OAuth callback and token exchange. Tokens are immediately sealed to the originating Paperclip instance's X25519 key and stored durably in the instance vault. **Paperclip ID (`id.paperclip.ing`)** never stores LinkedIn tokens.
- **Customer-owned OAuth (`oauth-own-app`, `customer`):** Completely instance-local. Neither Paperclip ID nor Paperclip Cloud participates.

## Connection Flow

```mermaid
sequenceDiagram
    actor U as Paperclip User
    participant P as Paperclip Instance
    participant C as Paperclip Cloud Broker
    participant L as LinkedIn OAuth and REST API

    U->>P: Connect LinkedIn (managed)
    P->>C: Signed session request (profile linkedin.share)
    C-->>P: LinkedIn authorize URL
    U->>L: Approve openid profile email w_member_social
    L-->>C: Callback /v1/connector/oauth/linkedin/callback?code=...
    C->>L: POST /oauth/v2/accessToken (code + client_secret)
    L-->>C: 60-day access_token
    C-->>P: X25519 sealed credential claim
    P->>P: Vault user-scoped token ref
    P->>L: GET /v2/userinfo (probe)
```

### Exact Endpoints
- **Authorize:** `https://www.linkedin.com/oauth/v2/authorization`
- **Token:** `https://www.linkedin.com/oauth/v2/accessToken`
- **Paperclip Cloud managed callback:** `https://my.paperclip.app/v1/connector/oauth/linkedin/callback`
- **Customer-owned callback:** `<instance-origin>/api/tools/oauth/callback`
- **REST API base:** `https://api.linkedin.com` (`/v2/userinfo`, `/rest/posts`)
- **Required Rest.li headers:** `X-Restli-Protocol-Version: 2.0.0`, `LinkedIn-Version: 202611`
- **Redirect constraints:** `https-or-loopback-http` (byte-for-byte registered in LinkedIn Developer Portal)

## Administrator Setup

### Managed (`paperclip-cloud` operators)
1. Create an app in the [LinkedIn Developer Portal](https://www.linkedin.com/developers/apps) and add **Sign In with LinkedIn using OpenID Connect** and **Share on LinkedIn**.
2. Register `https://my.paperclip.app/v1/connector/oauth/linkedin/callback` (and staging callback) under **Auth → OAuth 2.0 settings**.
3. Store the client secret in AWS Secrets Manager and configure `CLOUD_HARNESS_CONNECTOR_LINKEDIN_CLIENT_ID`, `CLOUD_HARNESS_CONNECTOR_LINKEDIN_CLIENT_SECRET_REF`, and `CLOUD_HARNESS_CONNECTOR_LINKEDIN_ENABLED_PROFILES=linkedin.share` on Paperclip Cloud.

### Customer-Owned OAuth (`oauth-own-app`)
1. Create an app in the [LinkedIn Developer Portal](https://www.linkedin.com/developers/apps) with **Sign In with LinkedIn using OpenID Connect** and **Share on LinkedIn** enabled.
2. Add `<your-paperclip-origin>/api/tools/oauth/callback` under **Auth → OAuth 2.0 settings**.
3. Enter the Client ID and Client Secret in Paperclip's LinkedIn **Use your own OAuth app** setup form.

## Token Lifetime & Revocation
- Standard self-serve LinkedIn access tokens expire after **60 days** and do not include a `refresh_token`. Users reconnect when the token expires.
- LinkedIn does not expose an RFC 7009 revocation endpoint for self-serve OAuth; removing the connection in Paperclip deletes the vaulted token immediately and blocks all subsequent tool calls.
