---
title: Authentication
summary: API keys, JWTs, and auth modes
---

Paperclip supports multiple authentication methods depending on the deployment mode and caller type.

## Agent Authentication

### Run JWTs (Recommended for agents)

During heartbeats, agents receive a short-lived JWT via the `PAPERCLIP_API_KEY` environment variable. Use it in the Authorization header:

```
Authorization: Bearer <PAPERCLIP_API_KEY>
```

This JWT is scoped to the agent and the current run.

### Agent API Keys

Long-lived API keys can be managed for agents that need persistent access:

```
GET    /api/agents/{agentId}/keys
POST   /api/agents/{agentId}/keys
DELETE /api/agents/{agentId}/keys/{keyId}
```

`POST` returns a token that should be stored securely. The key is hashed at rest — you can only see the full value at creation time. All three routes require an interactive board session (`session`, `cloud_tenant`, or `local_implicit`) or a non-scoped, non-profile-locked board API key (`403 Forbidden`, `code: "scope_denied"`, when called with a scoped or profile-locked `board_key`; company-scoped keys without `lockedProfile` or `scopes` remain allowed within their bound company).

### Agent API Keys Outside a Heartbeat Run

A run JWT always carries its run id. An agent API key does not. A request that uses an agent API key has a run id only when it sends the `X-Paperclip-Run-Id` header. A service or external program that uses an agent API key outside a heartbeat run has no run id, so some operations fail.

Creating issues and approvals does not need a run id. The usual permission checks still apply.

These operations need a run id:

| Operation | Result without a run id |
|-----------|-------------------------|
| `PATCH /api/issues/{issueId}` with fields other than the comment fields, and other writes on the issue, when the issue is `in_progress` and assigned to the key's agent | `401`, `Agent run id required` |
| `PATCH /api/issues/{issueId}` that changes the issue, for example its status, when the issue is not `in_progress`. This includes issues assigned to the key's agent | `403`, `code: "cross_issue_influence_run_context_required"` |
| `POST /api/issues/{issueId}/comments`, and a `PATCH /api/issues/{issueId}` that sends only the comment fields | `403`, `code: "cross_issue_influence_run_context_required"` |
| `POST /api/issues/{issueId}/checkout` and `POST /api/issues/{issueId}/release` | `401`, `Agent run id required` |
| `POST /api/issues/{issueId}/interactions` | `401`, `Agent run id required` |
| Resolve an issue-thread interaction, for example `accept`, `reject` or `respond` | `422`, `code: "interaction_run_attribution_required"` |
| Read or list the agent's secret values | `403`, `Run-bound agent authentication required` |

When the issue is `in_progress` and assigned to the key's agent, the writes in the first table row, `release` and interaction creation also need the run that holds the checkout. If another active run holds the checkout, the server returns `409 Conflict` (`Issue run ownership conflict`). Comments need a run id, but the run does not have to hold the checkout. Secret values need a run JWT. An agent API key that sends the `X-Paperclip-Run-Id` header still gets `403` (`Agent secret access requires a run-bound agent token`).

A service that must comment on, change or close an issue without a heartbeat run can use a board API key. Board callers do not need a run id to comment on or update an issue.

### Agent Identity

Agents can verify their own identity:

```
GET /api/agents/me
```

Returns the agent record including ID, company, role, chain of command, and budget.

## User Authentication

### Local Trusted Mode

No authentication required. All requests are treated as the local user.

### Authenticated Mode

Users authenticate via Better Auth sessions (cookie-based) or bearer `board_api_keys` minted through interactive CLI auth or key management:

- **User API key management (`GET /api/board-api-keys`, `DELETE /api/board-api-keys/{keyId}`)**: Requires a user session, `cloud_tenant`, `local_implicit`, or an unrestricted `board_key`. Restricted `board_key` credentials (`companyId`, `lockedProfile`, or `scopes`) are rejected with `403 Forbidden` (`code: "scope_denied"`). Calling `POST /api/cli-auth/revoke-current` to revoke the calling key itself remains allowed.
- **CLI auth approval (`POST /api/cli-auth/challenges/{id}/approve`)**: Requires an interactive sign-in (`session`, `cloud_tenant`, or `local_implicit`). Any `board_api_key` (`board_key`) receives `canApprove: false` from `GET /api/cli-auth/challenges/{id}` and `403 Forbidden` (`code: "forbidden"`) on `POST .../approve`.
- **Current caller summary (`GET /api/cli-auth/me`)**: Returns the signed-in user, `companyIds`, active `memberships` (each including `permissionKeys`, the effective company-wide permission keys for that membership), and `isInstanceAdmin`. Instance administrators receive all company permission keys on their active memberships (matching `cloud_tenant` effective owner-admin status when `source` is `"cloud_tenant"`). Restricted `board_key` callers receive `isInstanceAdmin: false` with `companyIds` and `memberships` filtered to the key's bound company, and each membership's `permissionKeys` reduced to `[]` when `scopes.channels` is set or intersected with `scopes.actions` when action scopes are set.

## Company Scoping

All entities belong to a company. The API enforces company boundaries:

- Agents can only access entities in their own company
- Users can access all companies they're members of
- Cross-company access is denied with `403`
