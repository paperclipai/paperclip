---
title: AI Connections
summary: List company AI connections, router pools, and AI provider plugins, including managed-harness descriptors and caller-scoped managed connections
---

Company-scoped AI connection endpoints manage saved AI provider accounts, router
pools, and ready AI provider plugins (`ai.providers.provide`) available to board
users and agents in a company.

## List AI Connections

```
GET /api/companies/{companyId}/ai-connections
GET /api/companies/{companyId}/ai-connections?agentId={agentId}
```

Requires an authenticated board user or agent with access to `{companyId}` and
`connections:read` (including personal self-service connections). Responses set
`Cache-Control: no-store`.

### Query Parameters

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `agentId` | UUID | No | Optional agent ID used to evaluate agent-scoped install eligibility (such as a managed-harness plugin connection installed only for a specific agent). Passing a non-UUID returns `422`. |

### Response (`200 OK`)

```json
{
  "currentUserId": "11111111-1111-4111-8111-111111111111",
  "canManageConnections": true,
  "pools": [],
  "pluginProviders": [
    {
      "pluginKey": "acme.managed-ai",
      "slug": "ai-provider-61636d652e6d616e616765642d6169",
      "name": "Acme Managed AI",
      "description": "Managed inference powered by Acme.",
      "protocol": "chat",
      "logoUrl": "/brands/apps/acme.svg",
      "darkLogoUrl": "/brands/apps/acme-dark.svg",
      "harnesses": ["opencode_local"],
      "managedHarness": {
        "baseHarness": "opencode_local",
        "label": "Acme AI",
        "hideFromPlugins": true,
        "hideModelSelector": true,
        "autoEnable": true
      },
      "managedConnection": {
        "connectionId": "22222222-2222-4222-8222-222222222222",
        "grantId": "33333333-3333-4333-8333-333333333333",
        "provider": "openai",
        "method": "api_key"
      },
      "available": true,
      "defaultModel": "acme/default",
      "models": [
        { "id": "acme/default", "label": "Acme Default" }
      ]
    }
  ],
  "connections": []
}
```

### Top-Level Fields

| Field | Type | Description |
|-------|------|-------------|
| `currentUserId` | string | Responsible user ID for this request. |
| `canManageConnections` | boolean | Whether the caller can manage company AI connections. |
| `pools` | array | Selectable AI router pools filtered by the caller's `connections:read` policy. |
| `pluginProviders` | array | Ready AI provider plugins implementing `ai.providers.provide` and their live catalog/availability state. |
| `connections` | array | Saved AI connections visible to the caller after `connections:read` filtering. |

### `pluginProviders[]` Managed Harness Fields

Plugins declaring `ai.providers.provide` may optionally expose managed-harness
metadata so the UI can present the provider directly in the agent Harness picker:

- `managedHarness` (optional object) — present only when the plugin manifest
  declares `managedHarness`; omitted for standard AI provider plugins.
  - `baseHarness` (`"opencode_local" | "codex_local" | "claude_local" | "hermes_local"`) — underlying harness used to execute runs.
  - `label` (optional string) — display name shown in the Harness picker (falls back to `name`).
  - `hideFromPlugins` (boolean, default `true`) — hides the plugin's app and connections from the Plugins gallery, Connections, and Attention surfaces.
  - `hideModelSelector` (boolean, default `true`) — hides manual model, thinking-effort, and connection selectors for agents using this managed harness; the provider worker selects the runtime model.
  - `autoEnable` (boolean, default `true`) — automatically provisions an active shared managed connection, organization grant, and company-wide install for eligible companies when the plugin is available (unless an operator previously disabled/archived the connection or revoked its grant).
- `managedConnection` (optional object) — active shared connection binding
  (`connectionId`, `grantId`, `provider`, `method`) that agents can bind to when
  selecting this managed harness.

### When `managedConnection` Is Absent

Callers must treat `managedConnection` as optional and only surface a managed
harness as selectable when `available` is `true` and `managedConnection` is
present. The server omits `managedConnection` in any of these cases:

1. The plugin does not declare `managedHarness`, or `available` is `false`.
2. No active, enabled managed connection exists for the company (for example,
   `autoEnable` is `false` and no managed connection was provisioned, or an
   operator disabled or archived the managed connection).
3. The managed connection's organization grant is revoked, or its
   `connection_grant_members` audience restricts access and does not include
   `currentUserId`.
4. The managed connection has no enabled company-wide install (`agentId` is
   `null`) and no enabled agent-scoped install matching the request's `agentId`
   query parameter. When `agentId` is omitted, only a company-wide install
   satisfies this check.
5. The caller fails the `connections:read` connection-management policy check
   for that `connectionId`.
6. The AI provider plugin's catalog declares `allowedUserEmailDomains` and the
   caller does not have a verified user email matching one of the allowed
   domains. In that case `available` is `false`, `models` is `[]`,
   `managedConnection` is omitted, and `POST /api/companies/{companyId}/ai-connections`
   or binding an agent to that provider returns `403`.

### Errors

| Status | Meaning |
|--------|---------|
| `401` | Unauthenticated request. |
| `403` | Caller lacks company access or `connections:read`. |
| `422` | `agentId` query parameter is not a valid UUID. |
