---
name: paperclip-heartbeat
description: >-
  Trace and change Paperclip's heartbeat execution pipeline: wake admission,
  coalescing, queued-run dispatch order, run states, preparation, retries,
  cancel/stop, restart recovery, routines and triggers, timers, watchdogs, and
  idle-safe background work. Use for stuck/queued/failed runs, scheduling
  behavior, routine changes, or any new background worker.
  Trigger paths: `server/src/services/heartbeat.ts`, `server/src/services/heartbeat/`, `server/src/modules/wake-queue/`.
---

# Paperclip Heartbeat

Agents do not run continuously. A wake request becomes a queued run, is dispatched under admission
rules, prepared, executed by a runtime, and settled. `server/src/services/heartbeat.ts` is the lifecycle
coordinator; behavior belongs in its modules.

## Purpose and scope

This skill governs run admission, dispatch, lifecycle, retries, recovery, routines, timers, and
background-work shape. It delegates harness execution to `paperclip-agent-runtime`, task semantics to
`paperclip-issues`, budgets/approvals to `paperclip-governance`, and DB changes to
`paperclip-database`.

## Activation and collaboration

Load this skill when a run is stuck, duplicated, never started, or never settled; when changing queue
or retry policy; when adding a routine or trigger; or when adding any background worker. Load
`paperclip-agent-runtime` when the failure is in the harness, session, workspace, or provider. Read
[references/run-lifecycle.md](references/run-lifecycle.md) for states, admission, dispatch order, retry
and recovery. Read [references/scheduling-and-idle.md](references/scheduling-and-idle.md) for routines,
timers, watchdogs, and the idle-safe background contract.

## Verified source map

```text
server/src/services/heartbeat.ts            coordinator; public service object
server/src/services/heartbeat/queue.ts      admission, coalescing, dispatch, queued comments
server/src/services/heartbeat/scheduling.ts timer/monitor scheduling and suppression
server/src/services/heartbeat/run-preparation.ts, execution-configuration.ts
server/src/services/heartbeat/session-preparation.ts, run-state.ts
server/src/services/heartbeat/workspaces.ts, workspace-preparation.ts
server/src/services/heartbeat/environment-selection.ts, runtime-selection.ts
server/src/services/heartbeat/runtime-execution.ts
server/src/services/heartbeat/run-completion.ts, run-lifecycle.ts
server/src/services/heartbeat/run-control.ts, retries.ts, recovery.ts
server/src/services/heartbeat/task-context.ts, task-markdown.ts
server/src/services/heartbeat/run-output.ts, run-log.ts
server/src/modules/wake-queue/                wake admission, queued comments, operator stop
server/src/modules/run-dispatch/              staleness, scheduled retries, dispatch policy
server/src/modules/execution-admission/       admission fencing
server/src/modules/active-run-watchdog/       stuck-run detection
server/src/services/routines.ts               routines, triggers, revisions
server/src/services/work-scheduler.ts         in-process named deadlines
server/src/services/delivery-work-coordinator.ts, delivery-work-notifications.ts
packages/db/src/work-signals.ts               DB work signals
packages/db/src/schema/heartbeat_runs.ts, agent_wakeup_requests.ts, routines.ts
rules/heartbeat-execution-boundaries.mdc
rules/sleep-aware-background-work.mdc
doc/heartbeat-internals.md
```

## Verified commands

```bash
pnpm dev
curl http://localhost:3100/api/health
pnpm exec vitest run server/src/services/heartbeat/queue.test.ts
pnpm exec vitest run server/src/services/heartbeat/scheduling.test.ts
pnpm test:runner-recovery          # native replacement/stopped-turn suites
npx paperclipai heartbeat run -a <agentId> --source on_demand --trigger manual
pnpm verify
```

Some heartbeat suites need embedded Postgres and take longer; use the shared runner rather than a custom
loop. `docs/api/agents.md` documents the wake and stop endpoints (`POST /api/agents/{id}/wakeup`, and the
board-only `POST /api/heartbeat-runs/{runId}/cancel`); both are registered in `server/src/routes/agents.ts`.

## Execution workflow

1. Classify the question: admission (did it queue?), dispatch (was it started?), preparation
   (environment/workspace/session), execution (harness/provider), or settlement (status, cost, resources).
2. Read the owning module named in the table above, then the coordinator wiring at its call site. Do not
   add policy to `heartbeat.ts`.
3. Inspect durable state: `heartbeat_runs` (status, error, runtime mode, phases, timestamps),
   `agent_wakeup_requests`, run events, and the agent's current status.
4. Reproduce with a focused module or assembled-service test. For lifecycle changes, exercise the public
   heartbeat path and assert persisted outcomes.
5. Make the smallest change in the owning module. Keep descending order explicit: admission →
   preparation → dispatch → execution → completion → cleanup.
6. Run the focused suite, then `pnpm verify`. Heartbeat changes usually need broader coverage; expect
   `pnpm verify` exit 2.

## Guardrails and verification

- **Admission is not execution authority.** Dispatch and preparation must recheck company scope,
  responsible-user authority, budgets, pause/stop, task eligibility, and agent invokability.
- **Keep the coordinator small.** `heartbeat.ts` is roughly stable; substantial policy, preparation,
  provider handling, or result processing goes in a module with a narrow typed contract
  (`rules/heartbeat-execution-boundaries.mdc`).
- **One owner per execution.** Every run and resource has an owner, lifetime, and release condition.
  Process-local state cannot establish authority over another process.
- **Completion has independent obligations.** Result acceptance, provider stop, workspace finalization,
  and cleanup are separate facts. Do not infer safe destruction or successor work from a terminal status
  alone.
- **Recovery preserves intent.** Resume admitted work under its recorded execution contract. New
  configuration needs a new admission; never silently reinterpret an existing run.
- **Cancellation and races.** Durable state governs competing Stop/completion/recovery effects. Persist
  the winning outcome before publishing notifications.
- **No new idle polling.** Use events, deadline registration, and durable predicates
  (`rules/sleep-aware-background-work.mdc`). No `setInterval` scan of empty work; no unconditional
  `nextRunAt`; no per-feature maintenance timer in `index.ts`.
- **Routine authority.** Agents can only create routines assigned to themselves; board operators can
  assign any agent (`docs/api/routines.md`).
- **Verification honesty.** State which suites ran, which required embedded Postgres, and any coverage
  deferred to CI.
