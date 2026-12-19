# Scheduling, routines, and idle-safe background work

## 1. Routines

`server/src/services/routines.ts` (`routineService(db, deps)`) manages recurring work that creates runs.
Tables: `routines`, `routine_revisions`, `routine_documents`, `routine_triggers` (defined alongside the
routine schema family in `packages/db/src/schema/routines.ts`).

Constants (`packages/shared/src/constants.ts:804`):

| Concept | Values |
| --- | --- |
| Status | `active`, `paused`, `archived` |
| Trigger kind | `schedule`, `webhook`, `api`, `heartbeat` |
| Trigger signing | `bearer`, `app_webhook`, `hmac_sha256`, `github_hmac`, `fireflies_hmac`, `none` |
| Concurrency | `coalesce_if_active`, `always_enqueue`, `skip_if_active` |
| Catch-up | `skip_missed`, `enqueue_missed_with_cap` |
| Activity gate | `always`, `require_external_activity`; scope `company` or `project` |
| Variables | `text`, `textarea`, `number`, `boolean`, `select`, `date` |
| Run status | `received`, `coalesced`, `skipped`, `issue_created`, `completed`, `failed` |
| Run sources | `schedule`, `manual`, `api`, `webhook`, `heartbeat` |

Rules:

- Agents may create routines only for themselves; board operators may assign any agent.
- A `schedule` trigger needs `cronExpression`, `timezone`, and `nextRunAt`. Sparse cron searches reuse one
  parsed expression and skip impossible UTC dates before localized formatting.
- Webhook/API triggers use opaque public IDs in URLs, not resource UUIDs. Resource lookups require a
  complete UUID; short prefixes return the same `404` as missing.
- Revisions are snapshotted; edits create a new revision. Do not mutate a historical revision.
- Standing checks (`heartbeat` source) report outcomes without creating a task per check.

REST surface: `/api/companies/:companyId/routines`, `/api/routines/:routineId`,
`/api/routines/:routineId/triggers`, and run history. CLI: `paperclipai routine*` and
`paperclipai routine-api*`.

## 2. Deadline scheduling

Three layers, all durable-first:

1. **Durable rows** are the source of truth (routines `nextRunAt`, scheduled retries, monitor deadlines,
   watchdogs).
2. **`server/src/services/scheduled-work.ts`** registers deadline work through `registerDeadlineWork` on
   the delivery coordinator for `DELIVERY_QUEUES.routineSchedules`, `issueMonitors`, and `agentTimers`.
   Each has a `next` reader, `run` callback, `canRun` gate, retry interval, and coalescing.
3. **`server/src/services/work-scheduler.ts`** is the in-process named-deadline map (`schedule`, `cancel`,
   `nextWakeAt`, `stop`). Owners restore durable deadlines at startup.

Deadline rules from `doc/heartbeat-internals.md`:

- Startup restores the next deadline.
- Routine edits and monitor changes notify their worker after the enclosing transaction settles.
- Deadlines crossed during a scan trigger an immediate follow-up scan; work already overdue at scan start
  keeps heartbeat recovery.
- During idle drain, expired deadlines retry at the recovery interval while dispatch is paused; future
  deadlines keep their original timer.
- External database writers rely on the periodic recovery scan; an in-process notification alone is not
  sufficient.

## 3. Watchdogs and monitors

- `server/src/modules/active-run-watchdog/` detects stuck active runs.
- `server/src/services/task-watchdogs.ts`, `task-watchdog-work.ts`, `task-watchdog-scope.ts` implement
  task watchdogs and their idle schedule.
- Issue monitors (`server/src/services/issue-monitors.ts`) schedule checks and can create wakes; they do
  not grant execution authority.
- Deadlines are read through the registered readers (`readIdleWatchdogSchedule`,
  `readIdleRetrySchedule`, `readIdleQuotaSchedule`), not by polling tables.

## 4. The idle-safe contract

`rules/sleep-aware-background-work.mdc` applies to new or materially changed background work across
`server/src`, `packages/db/src`, adapters, plugins, and the runner.

Choose the trigger before the mechanism:

| Obligation | Required approach |
| --- | --- |
| Local state changes or an operation completes | direct call, event, promise, completion callback |
| A database write creates work | transaction-aware notification from the supported producer (`notifyDeliveryWork`, `work-signals.ts`) |
| A routine/expiry/retry is due later | register the actual next deadline with the shared scheduler |
| Unresolved delivery/cleanup/claim/write | recovery tied to that concrete obligation |
| Work must survive restart | reconstruct from the durable source of truth at startup |

Forbidden: `setInterval`, recursive timeouts, sleep loops, heartbeat callbacks that scan empty work, a
per-feature scheduler, an independent maintenance timer in `index.ts`, or unconditional
`nextRunAt = now + interval`. A larger interval or `.unref()` is not idle behavior. Retained completed
history alone must not keep a worker scanning.

Reuse `server/src/services/delivery-work-coordinator.ts` for coalescing, non-overlap, retries, and named
deadlines. Register, replace, and cancel the real next deadline; no pending obligation means no scheduled
scan. Use the shared database client for idle connection release; do not add keepalives.

Preserve obligations through drain and sleep: a wake is consumed by successful reconciliation, not by
notification receipt or a skipped run. Stop timers and await active work on shutdown.

## 5. Narrow polling exceptions

A bounded readiness probe for an active operation, protocol-required renewal, or reconciliation of an
external source with no notification/replay mechanism can need polling. The change must state:

- why an event or deadline is insufficient,
- the active scope,
- cadence and backoff,
- the stop condition,
- the sleep impact.

External-source reconciliation must stop when unconfigured or disabled. Being configured is not by itself
an exemption. Required periodic reconciliation still uses the shared scheduler.

## 6. Verification for scheduling changes

Prove:

- No recurring SQL/network calls after startup and settlement in three states: unconfigured, configured
  but idle, and retained completed history.
- The first real producer reactivates the worker.
- Transaction rollback and outer commit behavior.
- Restart reconstruction, retry, drain/resume, concurrent wakes, and shutdown.
- Timer-call assertions alone are not proof of quiet.

`doc/heartbeat-internals.md` §"Investigating polling load" and `doc/idle-sleep-safety.md` are the deeper
references. Worker quiet, DB disconnect, and actual host suspension are separate claims; do not claim
deployed sleep from unit tests.

## 7. Related tests

| Area | Suite |
| --- | --- |
| Delivery coordinator | `server/src/__tests__/scheduled-work-postgres.test.ts`, `server/src/__tests__/work-scheduler.test.ts` |
| Work scheduler | `server/src/services/work-scheduler.*` consumers' tests |
| Routines | `server/src/services/routines*.test.ts`, `routine-execution-status-*` |
| Watchdogs | `server/src/__tests__/task-watchdogs-incident-fixture.test.ts`, `server/src/modules/active-run-watchdog/domain/policy.test.ts` |
| Idle schedules | `server/src/services/*-idle-schedule.test.ts` |
