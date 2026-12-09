# Run-reads data plane: port plan (research, 2026-12-08)

Read-only routes for agent runs: heartbeat-run detail/telemetry, company run lists, live runs,
agent commentary reads, provider traces, and agent detail/runtime reads. Source:
`server/src/routes/agents.ts`, `server/src/routes/agent-commentary.ts`,
`server/src/routes/activity.ts`; services under `server/src/services/`.

Equivalence bar ADR-004 (same routes, statuses, JSON after id/timestamp normalization). Auth is
not yet ported (HANDOFF.md "Next": auth before writes, and rules/api-route-expectations.mdc
requires access checks before reads) — every route below needs the actor model
(`req.actor`, `accessService.decide`) ported first.

## Per-route table

| Route (file:line) | Service functions | Tables | Access checks |
| --- | --- | --- | --- |
| GET `/api/heartbeat-runs/:runId` (routes/agents.ts:7541) | `heartbeat.getRun` (services/heartbeat/run-state.ts:1134), `getRetryExhaustedReason`, `decorateActiveRunStatus`, `buildRunOutputSilence` (heartbeat.ts:1790), `executionProjectionForRun`, `listRunIdentityContexts`, `runRedactions.redactForRun` (run-secret-redaction.ts), `redactCurrentUserValue` | `heartbeat_runs` (+ projection/identity tables) | `getAccessibleResource` (routes/authz.ts:338, company scope, 404), `assertRunTelemetryReadAllowed` → `access.decide company_scope:read` (agents.ts:1292), `assertRunReadAllowed` → `actorCanReadRun` 404 (agents.ts:844) |
| GET `/api/heartbeat-runs/:runId/events` (agents.ts:8033) | `heartbeat.getRunReadAccess` (run-state.ts:1216), `heartbeat.listEvents` (heartbeat-run-events.ts), `readTaskPanelActivations`, `redactEventPayload`, `runRedactions.redactForRun` | `heartbeat_runs`, `heartbeat_run_events` (+ task panel tables) | `getAccessibleResource` 404; `assertRunTelemetryReadAllowed` 403; `assertRunReadAllowed` 404 |
| GET `/api/heartbeat-runs/:runId/log` (agents.ts:8064) | `heartbeat.getRunLogAccess` (run-state.ts:1224), `heartbeat.readLog` (heartbeat.ts:4591, `readRecoverableRunLog` over `runLogStore`), `runRedactions.redactForRun` | `heartbeat_runs` (log_store/log_ref columns), run-log store (db-backed) | same three as events; streams with `Cache-Control: no-cache, no-store`, `offset`/`limitBytes` params |
| GET `/api/heartbeat-runs/:runId/provider-trace` (agents.ts:7843) | `providerTraces.inspect` (provider-trace-store.ts:576), `logActivity` (`provider_trace.redacted_viewed`) | `provider_trace_records`, object store | `assertInstanceAdmin` first, `getAccessibleResource` 404; activity log write; `Cache-Control: no-cache, no-store` |
| GET `/api/heartbeat-runs/:runId/provider-trace/download` (agents.ts:7973) | `providerTraces.download` (store:613), `logActivity` (`provider_trace.downloaded`) | `provider_trace_records`, object store | `assertInstanceAdmin`, `getAccessibleResource` 404, `notFound` if absent; ndjson attachment response |
| GET `/api/companies/:companyId/heartbeat-runs` (agents.ts:7355) | `heartbeat.listRuns` (run-state.ts:1803), `latestFailedRunsByAgent`, `getHeartbeatRunReadDecisions` (heartbeat-run-privacy.ts:64), `runRedactions.redactForRuns`, `redactHeartbeatRunListRow` | `heartbeat_runs` | `assertCompanyAccess`, `assertRunTelemetryReadAllowed` 403; per-row read decisions redact unreadable rows instead of dropping |
| GET `/api/companies/:companyId/provider-traces` (agents.ts:7373) | `providerTraces.listMetadataForRuns` (store:481), `logActivity` (`provider_trace.metadata_listed`) | `provider_trace_records` | `assertInstanceAdmin`, `assertCompanyAccess`; activity log write |
| GET `/api/companies/:companyId/live-runs` (agents.ts:7413) | inline drizzle query over `heartbeat_runs`⋈`agents` (agents.ts:7456–7528), `selectDashboardRunIds`, `executionProjectionsForRuns`, `heartbeat.buildRunOutputSilences`, `getHeartbeatRunReadDecisions`, `runRedactions.redactForRuns` | `heartbeat_runs`, `agents`, issues (for decisions) | `assertCompanyAccess`, `assertRunTelemetryReadAllowed` 403; unreadable rows redacted, not filtered |
| GET `/api/heartbeat-runs/:runId/issues` (routes/activity.ts:414) | `heartbeat.getRunReadAccess`, `svc.issuesForRun` (services/activity.ts:770), `issueReadSqlCondition` | `heartbeat_runs`, `issues` | `assertAuthenticated`; cross-tenant/missing → `200 []` (deliberate anti-oracle, activity.ts:421–426); `hasCompanyAccess`+`assertCompanyAccess`; `assertCompanyScopeReadAllowed` (activity.ts:188); `canActorReadHeartbeatRun` else `[]` |
| GET `/api/issues/:issueId/live-runs` (agents.ts:8128) | `issueService.getByIdentifier/getById`, `issueRunPresence.liveRuns` (services/issue-run-presence.ts:47) | `issues`, `heartbeat_runs`⋈`agents` | `getAccessibleResource` 404 only (read decisions inherited from issue) |
| GET `/api/companies/:companyId/agent-commentary` (routes/agent-commentary.ts:41) | `agentCommentaryReader.list` (services/agent-commentary-reader.ts:31), `issueReadSqlCondition`, `access.hasPermission/commentary:view` | `agent_commentary`⋈`agents`⋈`heartbeat_runs` left join `issues` | `assertCompanyAccess`; agents: own entries unless `commentary:view` else 403 with remediation link (line 20–25); board: `assertBoard` + `commentary:view` unless local_implicit/admin (line 32–39) |
| GET `/api/companies/:companyId/agent-commentary/:id` (agent-commentary.ts:56) | `agentCommentaryReader.get` (reader:50) | same as list | same; 404 "Commentary not found" for bad uuid/cross-scope |
| GET `/api/agents/:id` (agents.ts:4412) | `agentService.getById`, `resolveAgentSelfTrustPreset`, `buildAgentDetail`, `actorCanReadConfigurationsForCompany` (agents.ts:1746) | `agents` (+ detail joins) | `getAccessibleResource` 404; `assertAgentReadAllowed` 403 (agents.ts:1285, `decideAgentRead`); self-view trust-preset branch (403 denied / low-trust view); restricted vs full detail by config-read permission |
| GET `/api/agents/:id/runtime-state` (agents.ts:4573) | `heartbeat.getRuntimeState` (run-state.ts:1239) | `agent_runtime_state` | `assertBoard`; `getAccessibleResource` 404; `assertBoardCanManageAgentsForCompany` (agents.ts:1501, `agents:create` grant or connection-request context for agents) |
| GET `/api/agents/:id/task-sessions` (agents.ts:4584) | `heartbeat.listTaskSessions` (run-state.ts:1932), `redactEventPayload` | `agent_task_sessions` | same as runtime-state |
| GET `/api/agents/:id/config-revisions` (agents.ts:4450) | `agentService.listConfigRevisions`, `redactConfigRevision` | `agent_config_revisions` | `assertCanReadAgent` (agents.ts:1908): company access, board → `assertCanReadConfigurations`, agents → `agent_config:read` grant ladder; 404 vs 403 split |

## Shared services and fan-out

- **`heartbeatService` (services/heartbeat.ts, 4,930 lines) + `createHeartbeatRunState`
  (services/heartbeat/run-state.ts)** is the biggest shared service: it backs every
  `/heartbeat-runs/*` route, both live-run lists, `/issues/:id/issues`, runtime-state and
  task-sessions, and is also the run engine (dispatch, timers, recovery). ADR-027 already pins it
  as the last module of `clippy-core` ("port order: fewest in-cycle imports first,
  `heartbeat.ts` last"). Its read surface alone pulls `run-state.ts` (~2,000 lines),
  `heartbeat-run-events.ts` (724), the run-log store, recovery (`buildRunOutputSilence` →
  `recovery/*`), and `run-secret-redaction.ts` (239).
- Second hub: **runRedactions + redaction helpers** (`run-secret-redaction.ts`,
  `agent-identity-redaction.ts`, `feedback-redaction.ts`, `live-run-event-redaction.ts`) — used by
  every run payload; must port before any run route leaves the fallback.
- Third: **authz** — `assertCompanyAccess`, `assertBoard`, `assertInstanceAdmin`
  (routes/authz.ts), `accessService.decide` (services/access.ts), `issueReadSqlCondition`
  (services/authorization.ts), `getAccessibleResource`, plus the per-file helpers in
  routes/agents.ts cited above. Per HANDOFF.md, actor resolution must land before these.

## Recommended first wave (fewest dependencies)

The rule of thumb: a route leaves the fallback only when all core code it reaches is Rust
(ADR-027). Rank by service fan-out and redaction depth:

1. **GET `/api/agents/:id/runtime-state`** — single table read (`agent_runtime_state`), no
   redaction, no joins. Needs `assertBoard`, `getAccessibleResource`, and
   `assertBoardCanManageAgentsForCompany`.
2. **GET `/api/agents/:id/task-sessions`** — same shape, one more table
   (`agent_task_sessions`) plus `redactEventPayload`.
3. **GET `/api/companies/:companyId/heartbeat-runs`** — one-table drizzle query
   (`listRuns`, run-state.ts:1803) but needs `getHeartbeatRunReadDecisions` and
   `runRedactions.redactForRuns`, so it lands once the access + redaction kernels exist; it is the
   natural first consumer that proves those kernels.

Deferred: `provider-trace*` (instance-admin + object store + activity-log writes),
`heartbeat-runs/:runId` detail (execution projection + identity history + silence), `log`
(abortable stream + log store), `events` (event redaction + panel view),
`agent-commentary` (permission ladder + remediation text), `/api/agents/:id`
(self-trust presets, restricted views — deepest branching).

## Recorded case coverage (rust/app-cases/http/)

Every route in this slice already has a recorded case (1114 cases total, replay green):

- `get-api-heartbeat-runs-runid.toml`, `-events`, `-log`, `-issues`,
  `-workspace-operations`, `-provider-trace`, `-provider-trace-download`
- `get-api-companies-companyid-heartbeat-runs.toml`, `-live-runs`, `-provider-traces`
- `get-api-issues-issueid-live-runs.toml`
- `get-api-companies-companyid-agent-commentary.toml`, `-id`
  (`post-api-companies-companyid-agent-commentary.toml` covers the write, out of slice)
- `get-api-agents-id.toml`, `-runtime-state`, `-task-sessions`, `-configuration`,
  `-config-revisions`, `-config-revisions-revisionid`

So each port is verified by replay of an existing case; no new recording is needed for wave 1.
