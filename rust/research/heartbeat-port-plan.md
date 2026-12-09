# Heartbeat run cycle: port plan (analysis, no code yet)

Slice: `server/src/services/heartbeat.ts` (4,930 lines) + `server/src/services/heartbeat/*`
(~62,850 lines, 60 modules). This is the hub of ADR-027's 369-file core cycle; per that ADR it
ports **last** into `clippy-core`, after its leaves. This plan maps it and names the seam.

## 1. The cycle map

### Entry points
- Factory `heartbeatService(db, options)` — `heartbeat.ts:893`. It is *not* a loop; it builds a
  closure over ~40 sub-services and returns an API object (returns at `heartbeat.ts:4688-4929`).
- Server bootstrap: `server/src/index.ts:982-985` creates it when
  `config.heartbeatSchedulerEnabled`, else an accounting-only instance.
- Route-level instances (each route file constructs its own): `routes/activity.ts:132`,
  `routes/attention.ts:52`, `routes/agents.ts:812`, `routes/issues.ts:3764`,
  `routes/approvals.ts:313`, `routes/status-cards.ts:32`, `routes/costs.ts:75`,
  `routes/execution-workspaces.ts:102`, `routes/issue-tree-control.ts:57`, `app.ts:650,789,1011`,
  `services/routines.ts:703`, and more (~30 sites).
- A handful of pure exported helpers: `isZombieRun` (`heartbeat.ts:732`),
  `filterZombieCoalesceTarget` (`:747`), `shouldAutoCheckoutIssueForWake` (`:753`),
  `resolveHeartbeatSchedulingSuppression` (`:867`), `getTaskDrainStatus` (`:685`).

### There is no `setInterval`. Timers are deadline-driven workers
The only `setTimeout` calls in `heartbeat.ts` are a yield (`:1864`), a deferred timer (`:1880`)
and a polling wait (`:4561-4567`). The loop is a **deadline work coordinator**:
- `registerScheduledWork` (`services/scheduled-work.ts:6-41`) registers three queues on the
  delivery coordinator: `routineSchedules`, `issueMonitors`, `agentTimers`, each with a `run`
  (a tick) and a `next` (next due at). Wired at `index.ts:2085-2096` to
  `heartbeat.tickAgentTimers` / `heartbeat.tickIssueMonitors` (`heartbeat.ts:4882-4886`).
- Queued-run dispatch is its own worker: `heartbeat/dispatch-work.ts:9-100` —
  `scheduledRetryDispatch` (retryMs 30s, `dispatch-work.ts:21-31`) and `queuedRunDispatch`
  (`:36-88`, redrive of undispatched queued runs via
  `services/queued-run-dispatch-liveness.ts`). Gated by `canRun() && readTaskDrain === null`
  (task drain, `scheduled-work.ts:28,35`).
- Every tick is additionally gated by **scheduling suppression**
  (`resolveHeartbeatSchedulingSuppression`, `heartbeat.ts:867` — worktree env
  `PAPERCLIP_IN_WORKTREE` + experimental setting override, `heartbeat.ts:957-1001`) and by the
  **reattach phase** admission window (`heartbeat/run-admission.ts:59-118`).

### The pick / dispatch loop (wake → claim → run)
1. **Wake in**: `enqueueWakeup` (`heartbeat/queue.ts:2794`) inserts `agent_wakeup_requests`
   and pokes the dispatcher. Route sources: comment/wake on an issue (`routes/issues.ts:2819,
   17970`), approvals, chat, timers.
2. **Dispatch pass**: `startNextQueuedRunForAgent` (`queue.ts:2570`) →
   `runQueuedDispatchPass` (`:2594`) → `claimQueuedRunsForAgent` (`:2622`) over
   `listQueuedRunCandidates` (`:2742`). **Ordering is pure**:
   `orderQueuedRunsForDispatch` / `queuedRunDispatchLine`
   (`heartbeat/queued-run-dispatch-order.ts:223,243`; classes `:58`, aging `:83`,
   share candidate `:109`).
3. **Claim**: `claimQueuedRun` (`queue.ts:1025`) in a transaction — issue execution lock
   (`lockIssueExecutionClaim` `:1430`, `bindClaimedIssueExecution` `:1503`), slot admission
   (`assertAgentRunSlotFree`, `heartbeat/run-slot-admission.ts:15`), admission gates
   (`confirmRunAdmissionStillOpen` `:920`; blocked-dependency cancel `:2065`; daily-cap cancel
   `:529`). Backoff bookkeeping `:2502-2538`.
4. **Execute**: `executeRun` (`heartbeat.ts:1969`) → `executeRunAttempt` (`:2007`) →
   runtime selection (`heartbeat/runtime-selection.ts`), workspace preparation
   (`heartbeat/workspace-preparation.ts`), session preparation
   (`heartbeat/session-preparation.ts`), then `executeHeartbeatRuntime`
   (`heartbeat/runtime-execution.ts`) which runs the **legacy adapter in-process**
   (`server/src/adapters/index.ts:430` `getServerAdapter`/`runningProcesses`) or the **native
   runner** (PRP v1, ADR-015/031). Process identity is claimed with a conditional
   `heartbeatRuns` update (`heartbeat.ts:2090-2108`).
5. **Monitor**: zombies/silence — `isZombieRun` (`heartbeat.ts:732`),
   `scanSilentActiveRuns` (`heartbeat.ts:1773` → `recovery.scanSilentActiveRuns`), watchdogs
   (`taskWatchdogService`, `heartbeat.ts:1690`), liveness classification
   (`classifyAndPersistRunLiveness`, wired `heartbeat.ts:1144`). Recovery module
   `createHeartbeatRecovery` (wired `heartbeat.ts:1128-1152`; body
   `heartbeat/recovery.ts`, 3,264 lines): restart adoption, orphan reaping, lease sweeps.
6. **Run end**: `emitTerminalAgentTaskRun` (`heartbeat.ts:1733`) →
   `createHeartbeatRunCompletion` (`heartbeat/run-completion.ts:458`, wired
   `heartbeat.ts:1932`); settlement lanes `heartbeat/legacy-process-settlement.ts`,
   `heartbeat/process-settlement.ts`, `native-run-finalizations` writes; retries
   (`createHeartbeatRetries`, `heartbeat.ts:1093`; schedules pure in
   `heartbeat/retries.ts:433,458`); slot release → `startNextQueuedRunForAgent`
   (`heartbeat.ts:1667`) — the loop closes.
7. **Background work registry**: ~30 `register*Work` factories returned from
   `heartbeatService` (`heartbeat.ts:4688-4838`): deferred receipts, provider-limit resume,
   issue-state recovery, native finalization/review/response work, residual recovery, etc.,
   each with `canRun` + suppression gates.

## 2. The minimal seam (start point)

Pure decision functions — clock-and-rows-in, verdict-out, no I/O:

| Where | What |
|---|---|
| `heartbeat/queued-run-dispatch-order.ts:42-243` | whole module: dispatch classes, aging, ordering, dispatch line |
| `heartbeat/retries.ts:183-479` | lane verdicts + bounded retry/interrupted-preparation schedules (`:433`, `:458`), error family `:320` |
| `heartbeat/issue-monitor-deferral.ts:32,51,86,131,161,219,228,282` | monitor deferral delays and SQL condition builders |
| `heartbeat/timer-policy.ts:36-157` | `parseHeartbeatPolicy`, `projectTimerHeartbeatSchedule`, daily cap |
| `heartbeat/queue.ts:311,356,370` | wake admission predicates (comment required, defer/queue followup) |
| `heartbeat.ts:732,747,753,787,804,811,867,718` | zombie, coalesce target, auto-checkout, suppression, task-scope helpers |
| `heartbeat/run-admission.ts:59-118` | reattach-phase state machine (in-memory, clock-injected) |
| `heartbeat/run-failure-cause.ts`, `heartbeat/run-completion.ts:309,388,412` | failure classification/parsers |
| `heartbeat/task-markdown.ts`, `heartbeat/run-state.ts` predicates | task text + state predicates |

Effectful orchestration (behind traits/ports in Rust): the deadline coordinator
(`scheduled-work.ts`, `dispatch-work.ts`, `deadline-work.ts`), process spawns/adapters
(`heartbeat/runtime-execution.ts`, ADR-017 Node helpers, ADR-018 Rust ACP client), workspace
fs (`heartbeat/workspaces.ts`, `workspace-preparation.ts`), live-event publishing
(`heartbeat.ts:402`), recovery fs/leases (`heartbeat/recovery.ts`).

## 3. DB tables and queries (heartbeat.ts unless noted)

Reads:
- `heartbeatRuns` select by id `heartbeat.ts:1059-1060`; run+company `:1229-1230`; source run
  `:1636-1638`; task workspace settings via `issues.executionWorkspaceSettings` `:1992-1993`;
  conversation ids `issues.conversationAgentId` `:2276-2277`; workspace intent
  `issues.workspaceSelection` `:2547-2548`; `projectWorkspaces` `:2555-2572`; all runs for
  agents `:4516`; leases join `environmentLeases`+`heartbeatRuns` `:4517-4521`;
  `agentWakeupRequests` `:4478-4479`; `agents` `:1312-1313`.
- Tick claims live in `heartbeat/*`: `claimDueTimerHeartbeatForAgent` (`queue.ts:411-445`),
  idle schedules (`idle-timer-schedule.ts:9`, `idle-quota-schedule.ts:11`),
  monitor next-at SQL (`issue-monitor-deferral.ts:282`), queued candidates
  (`queue.ts:2742`), max-concurrency SQL (`timer-policy.ts:26`).

Writes:
- `heartbeatRuns` update: process-identity claim `:2090-2108`; ai-router snapshot `:2821`,
  `:2839`; usage ledger `:2928-2930`; cost-accounting pending `:3249-3251`; status
  `:3374-3379`; agent status + run `:3499-3521`; result `:4396-4399`; legacy settlement
  stage `:4410-4415`; context snapshot `heartbeat.ts` native settle `:4187-4189`.
- `issues` update (responsible-user release) `:2710-2716`.
- `agents` update `:3515-3521`.

Table touch counts across `heartbeat/*.ts` + `heartbeat.ts` (reads+writes):
`heartbeat_runs` (84 from / 415 writes), `agent_wakeup_requests` (41/85), `issues` (32/204),
`agents` (5/104), `environment_leases` (14/73), `native_run_finalizations` (11/106),
`companies` (1/34), `execution_workspaces` (2/30), `issue_comments` (5/23),
`heartbeat_run_events` (4/23), `project_workspaces` (—/20), `native_runner_checkpoints`
(—/20), `environments` (1/15), `issue_recovery_actions` (3/13), `projects` (—/12),
`activity_log` (3/11), `native_run_results` (1/8), `agent_task_sessions` (6/8),
`case_handoffs` (7/7), `cases` (1/7), `issue_relations` (1/—), `workspace_operations`
(1/5), `budget_policies` (—/5), `chat_conversations` (1/—), `browser_use_sessions` (1/—),
`agent_session_goal_actions` (1/—), `agent_runtime_state` (1/3), `agent_config_revisions`
(1/—), `instance_settings` (1/—), plus membership/access tables (`auth_users`,
`company_memberships`, `issue_access_grants`, `issue_thread_interactions`) via run-state.

## 4. Dependency fan-out of `heartbeat.ts` (185 imports; ~111 local)

Grouped by portability:
1. **Already ported / existing crates**: `@paperclipai/db` (ADR-008 sqlx), `shared`
   (crash-points `:78`), `adapter-utils` (`:64,311,351`).
2. **Pure or near-pure services modules** (port first, §2 list): `heartbeat/*` decision
   modules, `run-failure-*`, `heartbeat-run-status-payload.ts:347`, `run-secret-redaction`,
   `run-trust-preset`.
3. **DB-heavy sibling services** (port as clippy-core modules): `issues.js:481` (the other
   hub), `issueService`, `budget*` (`:300,1047`), `run-cost-accounting:301`,
   `decision-models:282`, `secretService`, `companySkillService`, `environmentService`,
   `environmentRuntimeService` (`:1014-1019`), `workspaceOperationService:1025`,
   `providerTraceStore:1008`, `instanceSettingsService:943`, `task-watchdogs:1690`,
   `task-retry:17`, `issue-tree-resume:342`.
4. **Effectful infra, thin ports**: run log store (`:426`), live events (`:402`),
   delivery/notification workers (`:39-40`, `delivery-work-*`), storage-outage scopes
   (`:4`), dot-runner broker (`:50`), plugin worker manager (`:1013`).
5. **Process/Node-bound** (ADR-017/018): adapters (`:430`), native-runtime/* (~40 imports,
   `:3,7,16,21-37,63,69-73,418-451`), prompt-injection/decision model generators that call
   LLM providers (`:43,44`), GitHub launchers (`:359`), chat channels (`:322`).
6. **Node built-ins**: fs/path/execFile (`:367-369`) → std::fs/tokio::process.

## 5. Wave plan

**Wave 0 (records, no port)** — capture the pure-function corpus: their Vitest suites
(`heartbeat/*.test.ts`, e.g. `queued-run-dispatch-order.test.ts`, `retries.test.ts`,
`timer-policy` via `scheduling.test.ts`, `issue-monitor-deferral.test.ts`) as diff cases.
No HTTP needed.

**Wave 1 — pure decision layer** (smallest risk, zero DB): §2 table modules into
`clippy-core`. Gate by unit diffs. Unblocks nothing at the route layer yet — expected; per
ADR-027 routes leave the fallback only when all reached code is Rust.

**Wave 2 — run-state reads + pick/dispatch path** against embedded Postgres (ADR-008/019):
`heartbeat/run-state.ts` (reads `heartbeat.ts:898-930`), `queue.ts` claim path
(`:1025,:2570-2742`), `run-slot-admission.ts`, `scheduling.ts` ticks + idle schedules +
`timer-policy` DB reader. Prove with recorded cases (§6).

**Wave 3 — execution & completion**: `runtime-execution.ts`, `run-completion.ts`,
`session/workspace/environment preparation`, `retries.ts` claim+promote, legacy adapter
bridge (spawn via ADR-017 helper), native runner bridge (ADR-015 crate + ADR-031 names),
`process-settlement`/`legacy-process-settlement`, cost accounting hooks.

**Wave 4 — recovery, watchdogs, lifecycle ends**: `recovery.ts` (restart adoption, orphan
reaping, silence scans), `task-watchdogs`, shutdown/drain (`drainRunningRunsForShutdown`,
`handOffNativeRunsForShutdown`, task drain `heartbeat.ts:660-712`), upgrade readiness
(`heartbeat/upgrade-readiness.ts`), and the ~30 background work registrations
(`heartbeat.ts:4688-4838`). `heartbeat.ts` itself (the factory + `executeRun`) lands last,
as ADR-027 orders.

Why this order: each wave depends only on earlier ones; waves 0-1 need no DB or processes;
wave 2 is where HTTP-observable behavior starts, so recorded cases begin there; wave 4 is
the most effectful and least route-observed, so it goes last.

## 6. Recorded cases needed to prove equivalence (ADR-004 bar)

- **Pick/dispatch**: POST wake/comment on an issue (`routes/issues.ts:17970`,
  `:2819`) → `GET /api/issues/:id/runs` (`routes/activity.ts:384`) shows the new run
  `queued`→`running` with the expected dispatch order when several runs compete (covers
  `queued-run-dispatch-order`).
- **Run lifecycle read**: `GET /api/heartbeat-runs/:runId/issues` (`routes/activity.ts:414`),
  run status/summary via `routes/status-cards.ts:32` and `routes/attention.ts:52`.
- **Wake admission predicates**: followup wake while a run is active on the same issue →
  queued (not parallel) run; comment-required cases (`queue.ts:311-408`).
- **Retry lanes**: a failing run → bounded retry scheduled; retry-exhausted terminal status
  (`retries.ts:433`); visible via runs list and `routes/costs.ts:75` spend surface.
- **Timer heartbeat**: agent with a schedule → `tickAgentTimers` wakes it at the projected
  time (`timer-policy.ts:146`); observe via run creation + `agent_wakeup_requests` rows
  through API.
- **Issue monitors**: monitor due/deferral → wake or recovery issue created
  (`scheduling.ts:203-291`); observe via issues list + comments.
- **Slot/concurrency admission**: second run for a saturated agent stays queued
  (`run-slot-admission.ts:15`, `timer-policy.ts:26`).
- **Cancel/pause**: run cancel and agent pause routes (`heartbeat.ts:4888-4911`) → terminal
  status + release + next queued run starts (loop-close proof).
- **Zombie/silence recovery** (wave 4): kill a legacy run process out-of-band, then trigger
  the recovery sweep and observe the run's terminal status via the same run-read routes.

Note: cases must run against a scratch Clippy instance per ADR-028 (no shadow on the user's
instance), with the brand normalizer from ADR-031/ADR-033; rate-limit and time-window fields
wildcarded per RULES.md.
