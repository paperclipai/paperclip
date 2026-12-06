---
name: paperclip-api-routes
description: >-
  Add or change Paperclip's Express API: route modules under server/src/routes/,
  service factories, zod validation, company/actor authorization, activity
  logging, HTTP error conventions, route mounting, contract synchronization, and
  supertest coverage. Use for new endpoints, status-code or payload changes, or
  debugging a route's auth and logging behavior.
  Trigger paths: `server/src/routes/`, `server/src/services/`, `server/src/middleware/`.
---

# Paperclip API Routes

The server is an Express control plane under `/api`. A route module is a function that returns an
Express `Router` and receives the database handle. Business behavior belongs in a service; the route
owns HTTP.

## Purpose and scope

This skill governs HTTP surface changes and their service wiring. It delegates persistence to
`paperclip-database`, authority semantics to `paperclip-governance`, client consumption to
`paperclip-ui`/`paperclip-cli`, and test execution to `paperclip-verify-release`.

## Activation and collaboration

Load this skill for any change under `server/src/routes/`, for a new service that a route needs, or when
a client gets an unexpected status/error shape. Load `paperclip-governance` whenever the endpoint reads
or writes approvals, budgets, permissions, secrets, or tool access. Load `paperclip-database` whenever
the route persists new state. Read [references/route-patterns.md](references/route-patterns.md) for the
concrete pattern and test harness, and
[references/authz-and-contracts.md](references/authz-and-contracts.md) for the authority model and
contract checklist.

## Verified source map

```text
server/src/routes/                 135 route modules; export <domain>Routes(db, …) => Router
server/src/routes/authz.ts         assertAuthenticated, assertBoard, assertBoardOrAgent,
                                   assertCompanyAccess, getAccessibleResource, getActorInfo
server/src/routes/index.ts         barrel re-exports
server/src/app.ts                  createApp: api router, mounting, error handler, static UI
server/src/middleware/validate.ts  validate(schema), validateIssueMutationBody(schema)
server/src/middleware/error-handler.ts  HttpError/Zod/error mapping
server/src/errors.ts               badRequest, unauthorized, forbidden, notFound, conflict,
                                   unprocessable, HttpError
server/src/services/               domain services; factories take Db
server/src/services/index.ts       service barrel (import direct module on cycles)
server/src/services/activity-log.ts  logActivity
packages/shared/src/validators/    zod schemas shared with UI/CLI
packages/shared/src/constants.ts   PERMISSION_KEYS, statuses, limits
server/src/__tests__/helpers/route-test-harness.ts  embedded-PG route tests
rules/api-route-expectations.mdc
docs/api/                          public API reference to update
```

Canonical small example: `server/src/routes/goals.ts` (list/get/create/update/delete with
`assertCompanyAccess`, `validate`, `logActivity`).

## Verified commands

```bash
pnpm dev                                   # server + UI on :3100
curl http://localhost:3100/api/health
pnpm exec vitest run server/src/__tests__/goal-routes.test.ts   # focused route suite (example pattern)
pnpm verify                                # incremental selection
pnpm -r typecheck                          # contract check across workspaces
```

Use the actual suite name for the routes you touched; list candidates with
`ls server/src/__tests__ | grep -i <domain>`. Many domains colocate tests as
`server/src/routes/<domain>.test.ts`.

## Execution workflow

1. Find the owning route module and its service. Read both before editing; check whether an existing
   endpoint already covers the need.
2. Add or change the zod schema in `packages/shared/src/validators/` so UI and CLI share it. Export it
   from the shared barrel.
3. Implement domain behavior in the owning service. Keep transactions there, not in the route.
4. Add the route: `assertCompanyAccess` (or the correct authority helper), `validate(schema)`, service
   call, `logActivity` for mutations, and a consistent response code.
5. Mount the router in `server/src/app.ts` if it is new (`api.use("<prefix>", <domain>Routes(db))`).
6. Update consumers: `ui/src/api/*` and/or `cli/src/commands/*`, plus `docs/api/*` when the endpoint is
   public.
7. Add a route test using the embedded-Postgres harness and `supertest`; prove the auth denial path and
   the happy path.
8. Run the focused suite, then `pnpm verify`.

## Guardrails and verification

- **Company access first.** Every company-data route calls `assertCompanyAccess` or resolves the
  resource through `getAccessibleResource`; no route may let an agent key reach another company.
  Instance-level routes (`health.ts`, `liveness.ts`, `ready.ts`, `public-mcp.ts`, `org-chart-svg.ts`)
  correctly have no company check.
- **Actor permissions.** Use `assertBoard` for board-only controls and `assertBoardOrAgent` where agents
  may act. Reuse `PERMISSION_KEYS`; do not invent permission strings.
- **Activity logging.** Every mutation writes `logActivity` with the real actor and a stable
  `<entity>.<verb>` action.
- **Error shape.** Throw from `server/src/errors.ts`; let the error handler map it. Never return `200`
  with an error body, and never leak provider/secret text.
- **Validation at the edge.** Parse bodies with shared zod schemas via `validate`; do not hand-roll
  field checks that duplicate the schema.
- **Contract sync.** Shared validators/types, server, UI client, and CLI flags change together
  (`AGENTS.md` §5.2).
- **Idempotency and races.** Mutations that can be retried need an explicit idempotency key or a
  compare-and-set condition; do not rely on a read-then-write without a guard.
- **Verification honesty.** Report focused tests and `pnpm verify` results. If `pnpm verify` exits 2,
  say so and identify the required broader coverage.
