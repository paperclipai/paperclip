# Permissions and approvals

## 1. Principals

| Principal | Identified by | Typical gate |
| --- | --- | --- |
| Board user | Session / CLI auth | Instance admin, membership role, permission keys |
| Agent | `agentId` + company, `X-Paperclip-Run-Id` for run-scoped actions | Company access, task assign scope, checkout ownership |
| Plugin | Plugin key + company + capability | Manifest capabilities, company config |
| Run | Run/agent binding | Execution-owned resources only |

`server/src/routes/authz.ts` provides:

- `assertAuthenticated` — any actor.
- `assertBoard` — human board user.
- `assertBoardOrgAccess` — board user with org access.
- `assertBoardOrAgent` — board user or agent (run-scoped writes included).
- `assertInstanceAdmin` — instance-level admin.
- `assertCompanyAccess` — membership/agent access to a company.
- `getAccessibleResource` — resolves a resource within the actor's scope.
- `getActorInfo` — normalized actor identity.

Errors use `server/src/errors.ts` and the central `middleware/error-handler.ts`; do not invent status
codes in a route.

## 2. Membership roles

`COMPANY_MEMBERSHIP_ROLES` (`packages/shared/src/constants.ts:1147`):

```ts
["owner", "admin", "operator", "viewer", "member"]
```

`HUMAN_COMPANY_MEMBERSHIP_ROLES` is the human subset. Agents are not members; their access is modeled
separately (`agent_permission_grants`, project access, assign scopes).

## 3. Permission keys

`PERMISSION_KEYS` (`constants.ts:1186`):

```text
agents:*                       skills:create | skills:suggest-changes
environments:manage            tools:admin | manage_connections | manage_profiles |
                               view_audit | use | manage_runtime
audit:view_agent_actions       commentary:view
inbox:manage                   users:invite | manage_permissions
tasks:assign | assign_scope | manage_active_checkouts | retry
joins:approve
```

Resolution lives in `services/access.ts`; authorization policies/grants in `services/authorization.ts`.
A member can hold a role plus explicit grants; effective permission is role-derived plus grants, minus
nothing unless a deny policy exists. Use the resolution helpers; never hand-roll an `if (role === ...)`
in a route.

## 4. Invites and joins

- Invites: create/list/revoke (`/api/companies/:companyId/invites`, `/api/invites/:token`), with
  role and optional grants.
- Join requests: agents/people may request access; `joins:approve` resolves them.
- CLI auth: `/api/cli-auth/challenges/:id`, `/api/cli-auth/me`, `/api/cli-auth/revoke-current`; board API
  keys live under `/api/board-api-keys`.
- Board claim/bootstrap tokens are one-time and must never be logged or committed.

## 5. Approvals

`APPROVAL_TYPES`:

```ts
["hire_agent", "approve_ceo_strategy", "budget_override_required", "request_board_approval"]
```

`APPROVAL_STATUSES`:

```ts
["pending", "revision_requested", "approved", "rejected", "cancelled"]
```

Flow (all decisions are board-only):

| Action | Route |
| --- | --- |
| Create | `POST /api/companies/:companyId/approvals` (or service from an agent path) |
| Read | `GET /api/companies/:companyId/approvals`, `GET /api/approvals/:id` |
| Decide | `POST /api/approvals/:id/approve`, `/reject` |
| Withdraw | `POST /api/approvals/:id/cancel` |
| Redo | `POST /api/approvals/:id/resubmit` |
| Discuss | `GET/POST /api/approvals/:id/comments` |

Semantics:

- A pending approval blocks the guarded action; nothing executes on the agent's behalf.
- `revision_requested` sends work back, not forward.
- Resolving records the actor (user id, membership role, timestamps) and activity.
- Hiring with board approval creates the agent first with `status: "pending_approval"`, then opens a
  linked `hire_agent` approval. Approval activates it (`onHireApproved` may run); pending does not mean
  that no agent exists.
- Budget override approvals are tied to a specific budget incident/scope.
- Approval visibility (`services/approval-visibility.ts`) and retention
  (`approval-retention.ts`) are enforced; do not bypass either to surface old records.

## 6. Audit

- Activity log (`activity_events`) for domain actions.
- Run events for agent execution.
- `secret_access_events` for secret use.
- `tool_access_audit_events` / `tool_call_events` for tool decisions.
- Authorization audit for grants/policies.

An audit write failure is surfaced (`recordToolRuntimeAuditWriteFailure`), not swallowed. When adding a
sensitive action, add its audit record in the same transaction or via the existing after-commit hook.

## 7. Debugging a denial

1. Read the response body: `error`, `code`, `message`, sometimes a required permission/status.
2. Determine route guard vs service guard by searching the route module and the service it calls.
3. Resolve the principal's effective role/grants with the access service.
4. Check company scope and project/agent scope.
5. For checkout/assignment denials, check issue status, ownership, `expectedStatuses`, and concurrency.
6. For approval-gated actions, check for a `pending` approval and its type.
7. Only then grant the narrow missing permission or fix the actor's scope.
