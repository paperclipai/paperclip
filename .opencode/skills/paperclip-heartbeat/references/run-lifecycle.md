# Heartbeat run lifecycle

## 1. Wake sources

`heartbeatService(db).invoke(agentId, source, contextSnapshot, triggerDetail, actor)` accepts:

| Source | Origin |
| --- | --- |
| `timer` | Scheduled heartbeat interval |
| `assignment` | Work assigned or checked out |
| `on_demand` | Manual wake / API / operator retry |
| `automation` | System automation, routines, monitors, recovery |

`triggerDetail` is `manual`, `ping`, `callback`, or `system`. Wake requests are stored in
`agent_wakeup_requests` with a status (`WAKEUP_REQUEST_STATUSES`) and the context snapshot.

`heartbeat_runs` rows carry `scope_kind` (`company` or `issue`), `issue_id`, `invocation_source`,
`trigger_detail`, `status`, `runtime_mode`, error/exit/signal, usage, result JSON, and phase/timestamp
fields.

## 2. Run statuses

`HEARTBEAT_RUN_STATUSES` (`packages/shared/src/constants.ts:1097`):

```text
queued, scheduled_retry, running, succeeded, interrupted, failed, cancelled, timed_out
```

`HEARTBEAT_RUN_TERMINAL_STATUSES` and `CANCELLABLE_HEARTBEAT_RUN_STATUSES` live in
`server/src/services/heartbeat/recovery.ts`. A terminal status does not by itself prove that the
provider stopped, the workspace was finalized, or cleanup finished — those are separate facts.

## 3. Admission and coalescing

`server/src/modules/wake-queue/domain/policy.ts` is the pure decision layer:

- `decideWakeAdmission(facts)` → `proceed` | `coalesce` | `defer`.
  - Coalesce when a same-execution-agent run is live, coalescing is allowed, the durable actor matches,
    and the wake need not create a new run boundary.
  - Defer when a live run holds the issue's execution lock but must not absorb this wake.
  - Proceed when no live run holds the lock.
- `decidePreDrain`, `decideQueuedCommentAction`, `decideWakeOutcome`, and `decideReleaseRecovery` govern
  the deferred-wake queue after a run releases an issue.

Queued comments are their own queue (`queued-comment-*` adapters), with revisions so a stale discard
returns `409`. Agents cancel their own queued comments with `?mode=cancel`.

## 4. Dispatch order

When an agent is at its concurrency limit, a freed slot starts the next run chosen by
`server/src/services/heartbeat/queued-run-dispatch-order.ts`. Four tiers:

1. **Person** — a run a person asked for (assignment, comment, chat, Retry) or any non-recovery run on a
   tree a person created (`createdByUserId` anywhere above).
2. **Work** — other agent/routine work.
3. **Recovery** — system recovery wakes.
4. **Old recovery backlog**.

Within a tier: readiness (in progress first), then priority, then oldest wait. Fairness bounds:
every 4th start is the oldest aged (60 min) ready run, preferring person work; recovery takes every 4th
start from lower-tier work while person work is ready. Queues are per agent, so cross-company ordering is
impossible. `queued-run-line.ts` computes the displayed place in line from the same facts, and
`queued-run-provenance.ts` defines `QUEUED_RUN_ORDER_CONTEXT_KEYS`.

## 5. Preparation

`runtime-execution.ts` drives a prepared run. Preparation phases and owners:

| Phase | Module |
| --- | --- |
| Task context, prompt, wake comments, plan | `task-context.ts`, `task-markdown.ts` |
| Effective config, credentials, skills, tool access | `execution-configuration.ts` |
| Environment selection (host, ssh, sandbox) | `environment-selection.ts` |
| Workspace resolution, reuse, validation, copy-back | `workspaces.ts`, `workspace-preparation.ts` |
| Session selection/resume and compaction | `session-preparation.ts`, `run-state.ts` |
| Runtime selection and dispatch | `runtime-selection.ts`, `runtime-execution.ts` |
| Output/log capture and redaction | `run-output.ts`, `run-log.ts` |

Config freshness (`doc/heartbeat-internals.md` "Config Freshness"): agent/project/environment/secret/
skill/workspace edits are sampled at the next run boundary. A running heartbeat finishes with the config
it started with. A changed effective config may force a fresh session, refreshed workspace runtime
config, or a replaced workspace/sandbox lease. The session fingerprint inputs and their classifications
are in `heartbeat/session-fingerprint-inputs.ts`.

## 6. Completion and settlement

`run-completion.ts` and `run-lifecycle.ts` own success/failure settlement:

- Persist the authoritative run status and result before publishing notifications.
- Record usage/cost (`run-cost-accounting.ts`, `cost_events`, accounting corrections).
- Finalize the agent status under an agent row lock (`heartbeat/agent-status.ts`).
- Release the issue execution lock and promote the next queued wake (`releaseIssueExecutionAndPromote`).
- Workspace finalization/copy-back and cleanup are separate obligations; a failure there can gate
  dependent wakes (`workspace_finalize=failed`) without repeating provider work.
- Publish activity/notifications after the durable state is written.

## 7. Retries

`heartbeat/retries.ts` and `modules/run-dispatch` choose retry behavior:

- Bounded transient retry delays (`BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS`,
  `BOUNDED_TRANSIENT_HEARTBEAT_RETRY_MAX_ATTEMPTS`).
- `scheduled_retry` status with a durable next-attempt time; promotion is a dispatch decision, not a
  timer in the route.
- Workspace-busy deferral (`WORKSPACE_BUSY_RETRY_WAKE_REASON`, base delay + jitter).
- Provider limit waits resume after the recorded limit window.
- Preparation waits (storage unavailable, AI connection busy, agent directory busy, runner revision wait)
  use explicit retry reasons.
- Failure retries carry `retryOfRunId` / `retryReason` / `previousRunId`; they are recovery-tier work.

## 8. Stop, cancel, and recovery

- `cancelRun(runId, reason, options)` and `cancelActiveForAgent` request Stop. The cancellation is
  recorded first; the executor settles it. A failed owned Stop stays visible until that executor settles.
- `cancelActiveForAgent` / `stopInvocationsForAgents` stop all active invocations for the scope.
- Restart recovery resumes admitted work under its recorded execution contract, then repairs persistence
  or cleanup without repeating completed provider work.
- Detached process handling uses `DETACHED_PROCESS_ERROR_CODE` and `isProcessAlive`; uncertainty stays
  pending rather than being marked safe.
- Orphan-run and agent-status repair run through startup/periodic recovery with grace periods and bounded
  batches (`doc/heartbeat-internals.md` "Agent status recovery").
- Native runs additionally reconcile controller ownership, leases, workspace finalization, and evidence;
  see `paperclip-agent-runtime`.

## 9. Investigate a specific run

```sh
# status, error, runtime mode, phases, usage
psql "$DATABASE_URL" -c "select id, status, runtime_mode, error, started_at, finished_at, native_phase from heartbeat_runs where id = '<runId>';"

# wake provenance
psql "$DATABASE_URL" -c "select id, status, source, trigger_detail, created_at from agent_wakeup_requests where id = '<wakeupRequestId>';"
```

Then use the API/CLI read surfaces: `paperclipai issue runs <issueId>`, `paperclipai issue active-run
<issueId>`, `GET /api/issues/{issueId}/diagnostics/wakes`, and the run log. Do not change state before
reading the run events and the executor's settlement state.

## 10. Test map

| Behavior | Suite |
| --- | --- |
| Queue admission/coalescing | `server/src/services/heartbeat/queue.test.ts` |
| Scheduling/suppression | `server/src/services/heartbeat/scheduling.test.ts` |
| Retries | `server/src/services/heartbeat/retries.test.ts` |
| Recovery | `server/src/services/heartbeat/recovery.test.ts` |
| Run completion | `server/src/services/heartbeat/run-completion.test.ts` |
| Native replacement/Stopped turn | `pnpm test:runner-recovery` |
| Assembled heartbeat behavior | `server/src/__tests__/heartbeat-*.test.ts` |
