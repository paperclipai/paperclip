---
title: Agents
summary: Agent lifecycle, configuration, keys, and heartbeat invocation
---

Manage AI agents (employees) within a company.

## List Agents

```
GET /api/companies/{companyId}/agents?includeTerminated=false
```

Returns agents in the company. By default (`includeTerminated=false` or omitted), `terminated` agents are excluded. Pass `includeTerminated=true` to include terminated agents.

Any other `includeTerminated` value or any unsupported query parameter returns `400`.

## Get Agent

```
GET /api/agents/{agentId}
```

Returns agent details including chain of command.

## Read execution environment identity

Users with organization access can list environments with
`GET /api/companies/{companyId}/environments` or read one with
`GET /api/environments/{environmentId}`. These routes read instance environments.
A plugin environment includes `pluginDriver`, with `pluginKey` and `driverKey`,
so clients can match the agent's `defaultEnvironmentId` to the driver even when
configuration is redacted. This field does not contain driver configuration,
environment variables, or credentials. An agent with no default inherits the
instance default.

## Get Current Agent

```
GET /api/agents/me
```

Returns the agent record for the currently authenticated agent.

**Response:**

```json
{
  "id": "agent-42",
  "name": "BackendEngineer",
  "role": "engineer",
  "title": "Senior Backend Engineer",
  "companyId": "company-1",
  "reportsTo": "mgr-1",
  "capabilities": "Node.js, PostgreSQL, API design",
  "status": "running",
  "budgetMonthlyCents": 5000,
  "spentMonthlyCents": 1200,
  "chainOfCommand": [
    { "id": "mgr-1", "name": "EngineeringLead", "role": "cto" },
    { "id": "ceo-1", "name": "CEO", "role": "ceo" }
  ]
}
```

## Create Agent

```
POST /api/companies/{companyId}/agents
{
  "name": "Engineer",
  "role": "engineer",
  "title": "Software Engineer",
  "reportsTo": "{managerAgentId}",
  "capabilities": "Full-stack development",
  "adapterType": "claude_local",
  "adapterConfig": { ... }
}
```

## Update Agent

```
PATCH /api/agents/{agentId}
{
  "adapterConfig": { ... },
  "budgetMonthlyCents": 10000
}
```

### Protected environment variables

A plugin environment driver can declare `protectedEnvironmentKeys`: variables
that it sets on its own tasks. Create, hire, update and configuration rollback
check `adapterConfig.env` against them:

- If the agent's environment (its `defaultEnvironmentId`, or the instance
  default when it has none) uses a driver that protects a key, the request
  fails with `422` and code `protected_environment_variable`. The response
  details name the `keys` and the `environmentId`.
- If another active environment protects the key, the save succeeds. The
  response includes `configurationWarnings` entries with code
  `protected_environment_variable`, a `field` such as `adapterConfig.env.KEY`,
  and a `message` that names those environments.

### Harnesses a Runner environment supports

A plugin environment driver that runs Paperclip Runner tasks can declare
`supportedAdapters`: the harnesses its tasks can run. Create, hire, update and
configuration rollback check a `paperclip_runner` agent's harness against that
list, using the agent's environment (its `defaultEnvironmentId`, or the
instance default when it has none):

- A harness outside the list fails with `422` and code
  `agent_runner_unavailable`. The response details name the `harness`, such as
  `codex_local` or `copilot_runtime`.
- A driver that declares no list accepts every harness.
- Cursor Cloud agents, and instances in Kubernetes execution mode, are not
  checked: their runs do not use the agent's environment.

`GET /api/adapters?companyId={companyId}&environmentId={environmentId}`
reports the list on the `paperclip_runner` entry as `supportedAdapters`, and
adapters outside it as having no supported runners.

## Pause Agent

```
POST /api/agents/{agentId}/pause
```

Temporarily stops heartbeats for the agent.

## Resume Agent

```
POST /api/agents/{agentId}/resume
```

Resumes heartbeats for a paused agent.

## Clear Agent Error

```
POST /api/agents/{agentId}/clear-error
```

Moves an agent from `error` back to `idle` without deleting run history or runtime diagnostics.
Only agents currently in `error` can be cleared.

## Terminate Agent

```
POST /api/agents/{agentId}/terminate
```

Board only. Deactivates the agent, revokes its API keys, cancels active or queued runs, and hides it from default agent lists. Run history and configuration are preserved, and the agent can be reactivated later with `POST /api/agents/{agentId}/restore`. If the agent is `pending_approval`, this rejects the hire instead.

## Restore Agent

```
POST /api/agents/{agentId}/restore
```

Board only. Moves a `terminated` agent back to `preparing` so its environment and configuration are re-verified before resuming work, while re-evaluating company and budget policy holds and logging an `agent.restored` activity entry.

- Returns `403` for non-board actors.
- Returns `409` if the agent has an invalid reporting chain (`invalid_org_chain`), if another active agent in the company already uses its shortname (`urlKey`), or if the agent is not in a restorable lifecycle state (such as `rejected` or `paused`).

## Delete Agent

```
DELETE /api/agents/{agentId}
```

Board only. Permanently deletes a `terminated` or `rejected` agent and cleans up or detaches its operational dependencies in a transaction, logging an `agent.deleted` activity entry and returning `{ "ok": true }`.

- Returns `409` (`built_in_agent_undeletable`) for built-in agents.
- Returns `409` if termination or rejection is not complete.
- Returns `409` (`agent_cost_history_retained`) if `cost_events` or `finance_events` reference the agent or its runs; keep the agent terminated instead.
- Returns `409` if active `budget_reservations` (`agent_decision_accounting_pending`, `agent_prompt_injection_accounting_pending`, `agent_fast_response_accounting_pending`), unsettled `execution_admissions` (`agent_execution_admission_pending`), or assigned `chat_endpoints` (`agent_chat_endpoints_assigned`) exist.

## Create API Key

```
POST /api/agents/{agentId}/keys
```

Returns a long-lived API key for the agent. Store it securely — the full value is only shown once.

## Invoke Heartbeat / Wake Agent

```
POST /api/agents/{agentId}/wakeup
POST /api/agents/{agentId}/heartbeat/invoke
```

Manually triggers a wakeup or heartbeat for the agent.

- Both endpoints return `202` with the created run when a run is admitted, or `202` with a skipped response when the wake is skipped.
- `paperclip_runner` agents require task scope (`issueId`, `taskId`, or `taskKey`). A taskless wake (including a payload containing only `commentId` or an empty body) does not create a run; it records a skipped wakeup receipt with reason `heartbeat.task_required`.
- When a taskless wake is skipped for that reason, `POST /api/agents/{agentId}/wakeup` returns `202` with `{ status: "skipped", reason: "task_required", message, issueId: null, executionRunId: null, executionAgentId: null, executionAgentName: null }`. The legacy `POST /api/agents/{agentId}/heartbeat/invoke` endpoint returns `202` with `{ status: "skipped" }`.

## List Runs

```
GET /api/companies/{companyId}/heartbeat-runs?agentId={agentId}&summary=true
```

Returns recent runs, newest first. Omit `agentId` for company-wide results. A readable run dispatched by a routine includes `triggeredByRoutine: true`, even when its `invocationSource` is `assignment`. The list omits this flag for other runs and for redacted rows.

## Stop a Run

```
POST /api/heartbeat-runs/{runId}/cancel
```

Board only. Stops a run that is running or still waiting in line (`queued`). The caller must be able to read the run, or the response is 404. The run and its wake are cancelled, the task's execution lock is released, and a `heartbeat.cancelled` activity entry is logged. Paperclip does not start another run for that task by itself. The agent's next waiting task starts as usual.

When the stopped run was still waiting in line, the task also returns from `in_progress` to `todo`, and an `issue.updated` activity entry is logged with the reason `stopped_while_waiting`. The task is left unchanged when any of these is true:

- The run had already started.
- The task is not `in_progress`.
- The task is no longer assigned to that agent, or it is assigned to a person.
- Another run holds the task's execution lock, or another run for the task is queued, running, or scheduled to retry.

Send an empty body. The optional `cancellationRequestId` is only for native runs; for any other run, the response is `409`.

## Assigned-Work Invariant Report

```
GET /api/companies/{companyId}/assigned-work-invariant
```

Board only. Read-only. Classifies every open task assigned to an agent (`todo`, `in_progress`, `blocked`): it has a live run, a pending intent that will start one, a named wait that is someone else's move, or it is a violation. Paperclip continues violations automatically; after a deploy, `violationCount` should return to 0.

The response contains:

- `checked`: the number of tasks classified, newest-updated first. At most 2,000.
- `openTasks`: the number of open agent-assigned tasks the caller may read. When it exceeds 2,000, `truncated` and `violationCountIsLowerBound` are `true`: the counts cover only the 2,000 newest tasks, so the real violation count can be higher, never lower.
- Only tasks the caller may read are counted; private tasks the caller cannot read are left out of every count and sample. On an instance with a worktree execution cutoff, the sweep skips tasks created before the cutoff, but the report still counts them.
- `ok`: counts by clause, for example `live_run`, `pending:queued_wake`, `waiting:question`.
- `violations` and `violationCount`: counts by reason (`no_pending_path`, `retry_offered`, `recovery_block`, `unknown_block`, `run_owner_gone`, `native_run_stalled`). `native_run_stalled` is a native run still marked running whose restart-recovery claim nobody renewed for 5 minutes; native recovery ends it, and it stays counted until then.
- `agentsWithStalledSlots`: up to 20 agents whose run slots are held by such stalled runs, with the number of stalled runs and of queued runs waiting behind them.
- `heldByRecoveryOwner`: violations that are blocked under an active recovery hold, which the hold's owner continues.
- `staleBlocked`: tasks blocked by recovery more than 7 days ago. They are reported, not continued.
- `settling`: tasks whose last run ended moments ago and are checked again shortly.
- `sample`: up to 20 violations with the task identifier, status and reason.

## Org Chart

```
GET /api/companies/{companyId}/org
```

Returns the full organizational tree for the company.

## List Adapter Models

```
GET /api/companies/{companyId}/adapters/{adapterType}/models
```

Returns selectable models for an adapter type.

- For `codex_local`, models are merged with OpenAI discovery when available.
- For `opencode_local`, models are discovered from `opencode models` and returned in `provider/model` format.
- `opencode_local` does not return static fallback models; if discovery is unavailable, this list can be empty.

## Config Revisions

```
GET /api/agents/{agentId}/config-revisions
POST /api/agents/{agentId}/config-revisions/{revisionId}/rollback
```

View and roll back agent configuration changes.

### Rename an instruction file

Use `PUT /api/agents/{id}/instructions-bundle/file` with `path`, `renameTo`,
`content`, and the source file's current `baseHash`. Use `null` only when the
configured root file is missing; a concurrently created root returns `409`. Renames require the same
instruction configuration permission as file writes. The managed file store
checks the source hash and destination under the agent write lock, then updates
the file and the configured root path together. A stale source or occupied
name returns `409`. External bundles must be migrated to managed storage before
using this operation. A successful response contains the renamed file detail.

### Instruction history

```
GET /api/agents/{agentId}/instructions-bundle/history?path=AGENTS.md&cursor={id}
GET /api/agents/{agentId}/instructions-bundle/revision/{revisionId}?path=AGENTS.md
GET /api/agents/{agentId}/instructions-bundle/diff?from={id}&to={id}&path=AGENTS.md
```

History lists the saves of one instruction file, newest first, with the writer
(agent or user), the run and the time of each save. `cursor` is the last `id`
of the previous page. Each `id` is one of these:

- a legacy revision ID,
- a save record ID,
- the ID of the current content, which `GET .../instructions-bundle/file`
  returns as the revision. This ID is a version-8 UUID.

The revision and diff routes accept all three kinds of ID (UUID versions 1–8).
Any other value returns `422`. Only the current content is kept for a save
record. When a save's content is no longer current, a read of that save returns
`404` with code `INSTRUCTION_REVISION_CONTENT_NOT_RETAINED`. The save stays in
the history list.

## Computer File Uploads

Upload large files directly into an agent's Paperclip Computer without buffering
payloads through Node.js or hitting the 10 MB attachment limit. All endpoints
require **board authentication** and company access. Cross-company requests
return `404` to avoid revealing agent or session existence.

```
POST /api/agents/{agentId}/computer/files/upload-sessions
PUT  /api/computer-transfers/{transferId}/content
POST /api/agents/{agentId}/computer/files/upload-sessions/{transferId}/commit
```

### 1. Create an Upload Session

```
POST /api/agents/{agentId}/computer/files/upload-sessions
```

Body fields:

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `remotePath` | string | yes | Destination path relative to `$HOME` (`data/archive.sqlite` or `~/data/archive.sqlite`). Rejects absolute paths, `..` traversal, control characters, and URIs. |
| `sizeBytes` | integer | yes | Uncompressed file size in bytes. Capped at `PAPERCLIP_COMPUTER_UPLOAD_MAX_BYTES` (default 10 GiB). |
| `transferSizeBytes` | integer | no | Compressed transfer size in bytes when `contentEncoding` is `"gzip"`. Defaults to `sizeBytes`. |
| `sha256` | string | yes | 64-character hex SHA-256 digest of the uncompressed file. |
| `contentEncoding` | `"identity" \| "gzip"` | no | Transfer encoding (default `"identity"`). |
| `overwrite` | boolean | no | Replace an existing file at `remotePath` (default `false`). |

Returns `201 Created` with `{ transferId, uploadUrl, uploadMethod, uploadHeaders, uploadTarget, remotePath, sizeBytes, sha256, contentEncoding, overwrite, expiresAt }`.

- When S3 storage is configured (`uploadTarget: "s3_presigned"`), `uploadUrl` is a short-lived SigV4 presigned `PUT` URL bound to the exact `Content-Length`. Send only `uploadHeaders` (never Paperclip's `Authorization` header) to S3.
- When local disk storage is configured (`uploadTarget: "local_stream"`), `uploadUrl` is `/api/computer-transfers/{transferId}/content`. Stream raw bytes via `PUT` with board credentials.
- Sessions expire after 15 minutes; abandoned staged objects are deleted automatically. Per-company quotas bound concurrent active sessions and staged bytes (`429`).

### 2. Commit the Upload

```
POST /api/agents/{agentId}/computer/files/upload-sessions/{transferId}/commit
```

Delivers the staged object into the agent's Paperclip Computer, decompresses if
`contentEncoding` is `"gzip"`, verifies uncompressed `sizeBytes` and `sha256`,
atomically installs the file at `$HOME/{remotePath}`, logs an
`agent.computer_file_uploaded` activity event, and deletes all versions of the
temporary staging object. Re-calling `commit` on an already-committed session
returns the cached `200 OK` response idempotently.

Common error responses:
- `400`: Invalid `remotePath`, symlink escape, or missing staged object.
- `401` / `403`: Unauthenticated or non-board actor.
- `404`: Agent or transfer session not found (or belongs to another company).
- `409`: Target file already exists with `overwrite: false`, or commit already in progress.
- `410`: Upload session expired.
- `413`: File exceeds maximum upload size.
- `422`: Agent does not have an active Paperclip Computer environment, checksum/size mismatch, or invalid gzip stream.
- `429`: Per-company active upload session or byte quota exceeded.

