# Authorization and contract reference

## 1. Actor model (`server/src/middleware/auth.ts`)

`actorMiddleware` resolves `req.actor` before routes run. Shapes:

| Actor | Source | Meaning |
| --- | --- | --- |
| `board` | session, board API key, local implicit, MCP OAuth, Cloud tenant | Full-control operator context for the companies they belong to |
| `agent` | hashed agent API key (`agent_api_keys`) or run-scoped JWT | An agent acting for one company; run JWT carries the run identity |
| `none` | unauthenticated | Rejected by protected routes |

Agent keys must never reach another company. Board access is full-control operator context, but it is
still bounded by company membership and instance-admin status.

## 2. Helpers (`server/src/routes/authz.ts`)

| Helper | Use |
| --- | --- |
| `assertAuthenticated(req)` | Identity required, no company scope |
| `assertBoard(req, controlPage?)` | Board-only control; optionally names the UI page that holds it |
| `assertBoardOrgAccess(req)` | Board actor with organization access |
| `assertBoardOrAgent(req)` | Either actor may proceed |
| `assertInstanceAdmin(req)` | Instance-wide administration |
| `assertCompanyAccess(req, companyId)` | Company boundary check; also applies responsible-user intersection |
| `getAccessibleResource(req, res, promise, notFoundMessage)` | Loads a row and returns it only if its `companyId` is accessible; writes 404 and returns `undefined` otherwise |
| `getActorInfo(req)` | Normalized `{ actorType, actorId, agentId, runId, … }` for activity logging |

`assertCompanyAccess` throws `403` with a code such as `RESPONSIBLE_USER_UNAUTHORIZED` or
`RESPONSIBLE_USER_UNAVAILABLE` when a responsible-user intersection denies access. Board-only denials
carry a `board_access_required` code and may name the UI page that owns the control.

## 3. Permission keys (`packages/shared/src/constants.ts:1186`)

```text
agents:create, agents:read, agents:configure, agents:suggest-changes,
skills:create, skills:suggest-changes, environments:manage,
tools:admin, tools:manage_connections, tools:manage_profiles, tools:view_audit,
audit:view_agent_actions, commentary:view, tools:use, tools:manage_runtime,
inbox:manage, users:invite, users:manage_permissions,
tasks:assign, tasks:assign_scope, tasks:manage_active_checkouts, tasks:retry,
joins:approve
```

Permission checks flow through `server/src/services/authorization.ts` and
`server/src/services/access.ts` (principal grants, memberships, human-role defaults). Routes use the
helpers above or the authorization service; they do not compare role strings manually.

## 4. Board-only surfaces

These have no agent route by design. If an agent needs the outcome, it must go through a governed
request or an approval:

- Company budgets and cost controls.
- Secrets and secret providers.
- Company members, invites, join requests.
- Plugin management (install, configure, enable/disable, upgrade, remove).
- Execution environments (list, probe, change).
- Tool gateways and tool-access administration.
- Prompt-injection prevention and decision-model settings.
- Agent profile tabs for keys, permissions, budgets, identity, configuration.

The mapping from a denied route to the board page that owns it lives in `BOARD_CONTROL_PAGES` in
`server/src/routes/authz.ts`. When you add a board-only route, extend that map so the denial message is
actionable.

## 5. Contract synchronization checklist

For any behavior change, walk every layer:

- [ ] `packages/db/src/schema/*` + `schema/index.ts`
- [ ] `packages/shared/src/validators/*` and exported types/constants
- [ ] `server/src/services/*` (domain behavior, transactions)
- [ ] `server/src/routes/*` (HTTP shape, auth, activity)
- [ ] `ui/src/api/*` and the page/component that calls it
- [ ] `cli/src/commands/*` when the CLI exposes the capability
- [ ] `docs/api/*` for public endpoints
- [ ] tests at the owning layer

A change that stops at the server is incomplete (`AGENTS.md` §5.2).

## 6. Response and status conventions

| Situation | Status |
| --- | --- |
| Successful read | `200` |
| Successful create | `201` |
| Successful bodyless action | `200` or `204` per existing domain convention |
| Validation failure | `400` (or `422` for documented semantic cases) |
| Missing/invalid credentials | `401` |
| Authenticated but not allowed | `403` |
| Missing resource (including cross-company) | `404` |
| State conflict (checkout race, duplicate) | `409` |
| Rate limit | `429` with `Retry-After` |
| Starting/draining/unavailable | `503` |

Error bodies are produced by the error handler; include a stable machine code in `details` when callers
need to branch on it.

## 7. Idempotency and concurrency

- Mutation retries need an explicit guard: an idempotency table (for example
  `issue_create_idempotency_keys`, `issue_thread_interaction_idempotency_keys`) or a compare-and-set
  update with an expected status/version.
- Checkout is atomic and single-assignee. Never "read status, then write" in two statements without a
  locking/conditional update.
- Budget and approval decisions use row locks and versions; hooks live in `paperclip-governance`.
- Long operations return an accepted work item; they do not hold the HTTP request open.

## 8. Security hygiene

- Never return provider error text, tokens, or secret values. Use the redaction helpers already applied
  by the error handler and logging policy.
- Never trust client-supplied company IDs, actor IDs, or run IDs. Resolve authority from `req.actor`.
- Validate file paths and URLs; the repository already has host/URL guards (`server/src/url-utils.ts`,
  `middleware/private-hostname-guard.ts`). Reuse them.
- Do not add an instance-wide route for convenience. Company scope is the default.
