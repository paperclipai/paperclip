# Paperclip conventions and review rules

Read this before proposing a design that adds a module, worker, table, route, or shared contract.

## 1. The contributor contract (`AGENTS.md`)

Five engineering rules that override local convenience:

1. **Keep changes company-scoped.** Company boundaries are enforced in routes and services. The
   instance-wide exceptions are fixed in `rules/company-scope-exceptions.mdc`: announcement
   dismissals, the announcement publication-ID registry, personal workspace presentation preferences,
   per-user sidebar company order, and the instance-admin server metrics snapshot. A new exception must
   be added to that list.
2. **Keep contracts synchronized.** A schema/API behavior change updates `packages/db` exports,
   `packages/shared` types/constants/validators, `server` routes/services, and `ui` clients/pages.
3. **Preserve control-plane invariants.** Single-assignee task model; atomic issue checkout; approval
   gates for governed actions; budget hard-stop auto-pause; activity logging for mutating actions.
4. **Keep behavior with its owning module.** Provider protocols, payload parsing, and feature-specific
   sequencing stay in the owning module. Shared code uses narrow normalized contracts.
5. **Keep deployment policy out of Core.** Do not hardcode Cloud allowlists, provider choices, or
   deployment defaults. Core provides configuration mechanisms; deployments own policy.

## 2. Scoped rules (`rules/*.mdc`)

Each rule starts with `description`, `globs`, and `alwaysApply`. List them with:

```sh
grep -E '^(description|globs|alwaysApply):' rules/*.mdc
```

| Rule | Applies when |
| --- | --- |
| `api-route-expectations.mdc` | Any route under `server/src/routes/**` that reads/writes company data |
| `module-boundaries.mdc` (always) | Any shared contract or cross-module change |
| `company-scope-exceptions.mdc` | Adding instance-wide data |
| `heartbeat-execution-boundaries.mdc` | Touching `heartbeat.ts`, `heartbeat/**`, `heartbeat-*` |
| `sleep-aware-background-work.mdc` | New/changed background work, producers, startup wiring |
| `database-migration-snapshots.mdc` | Schema and migration changes |
| `upgrade-safe-run-state.mdc` | Run/session/launch/pack state, native runtime, recovery |
| `test-budget.mdc` | Adding or expanding tests |
| `ui-render-cost.mdc` | UI components and hooks |
| `runtime-dependency-boundaries.mdc` | Shared runtime paths and dependency cost |
| `pull-request-review.mdc` (always) | PR shape and verification claims |
| `feature-map-scope.mdc` | Editing `maps/**` |
| `acpx-profile-identity.mdc` | ACPX profiles, provider contracts, runner distributions |
| `chat-channel-platform-boundaries.mdc` | Chat channel implementations |
| `product-harness-responsibility.mdc` (always) | Dividing work between harness and product |
| `data-paths.mdc` | Telemetry, observability, and run-log separation |

Read the rule body when you are making a design decision in its area, when the description does not
settle compliance, or when a reviewer cites it.

## 3. Naming and vocabulary

- **Task = issue.** The UI copy standard is "task" (`DESIGN.md` principle 7), but APIs, routes, schema,
  and most code say `issue`. Treat them as one entity. New API/schema names follow existing `issue`
  naming; new user-facing copy follows "task".
- **Company**, **agent**, **run/heartbeat**, **issue**, **project**, **goal**, **routine**, **case**,
  **skill**, **plugin**, **connection** are distinct domain nouns. Do not overload them.
- TypeScript is ESM. Relative imports use the `.js` extension (`import { x } from "./y.js"`).
- Services are factories: `export function goalService(db: Db) { … }`, consumed as `goalService(db)`.
- Route modules export `export function goalRoutes(db: Db) { … return router; }`.

## 4. Error and response conventions

- Use the helpers in `server/src/errors.ts` (`badRequest`, `unauthorized`, `forbidden`, `notFound`,
  `conflict`, `unprocessable`, `HttpError`) instead of ad-hoc `res.status(...)` strings for errors.
- Common API codes: `400/401/403/404/409/422/500`. `429` (rate limit) and `503` (starting/draining)
  are valid where correct.
- Never hide a failure behind a success status.
- Mutations return the affected resource or a documented result shape; creation returns `201`.

## 5. Activity logging

Every mutation writes an activity-log entry with the acting principal. The canonical pattern is visible
in `server/src/routes/goals.ts`:

```ts
const actor = getActorInfo(req);
await logActivity(db, {
  companyId,
  actorType: actor.actorType,
  actorId: actor.actorId,
  agentId: actor.agentId,
  action: "goal.created",
  entityType: "goal",
  entityId: goal.id,
  details: { title: goal.title },
});
```

`logActivity` is exported from `server/src/services/index.ts` (`services/activity-log.ts`). Activity is
evidence, not a notification channel.

## 6. Authority

- `assertCompanyAccess(req, companyId)` for every company-scoped read/write.
- `assertBoard(req)` for board-only controls; `assertBoardOrAgent(req)` when agents may act.
- `assertAuthenticated(req)` for identity-only routes.
- `getAccessibleResource(req, res, promise, message)` for resources whose `companyId` must be checked.
- Permission keys live in `PERMISSION_KEYS` (`packages/shared/src/constants.ts:1186`). Reuse them; do
  not invent parallel permission strings.
- Board-only surfaces include budgets, costs, secrets, members/invites, plugins, environments, and
  tool gateways. Agents get explicit routes only.

## 7. Database conventions

- Schema files are one table family per module under `packages/db/src/schema/`.
- Tables are company-scoped unless the rule above allows otherwise; add company indexes in the table's
  callback.
- JSON payloads use `jsonb(...).$type<T>()` with a shared type.
- Timestamps are `timestamp(..., { withTimezone: true })` with `defaultNow()`.
- Migration and snapshot retention rules belong to `paperclip-database`.

## 8. Tests

- Prove behavior, not helper calls. Prefer one focused test at the layer that owns the behavior.
- `rules/test-budget.mdc` forbids unbudgeted real-clock sleeps over one second, historical SQL replay
  sprawl, brittle prose-grep tests, and tiny standalone embedded-Postgres files.
- Route-triggered heartbeats must `drainActiveRunExecutions()` (or the equivalent) before fixture
  deletion (`doc/test-infrastructure.md`).
- Use the existing fixtures under `server/src/__tests__/fixtures/` and
  `server/src/__tests__/helpers/`.

## 9. PR expectations

Fill every section of `.github/PULL_REQUEST_TEMPLATE.md` (including Model Used). A source file that
grows past 1,000 lines needs a stated reason. Do not claim a check passed if it was skipped,
interrupted, or run against a different revision.
