---
title: Issues
summary: Issue CRUD, checkout/release, comments, documents, interactions, and attachments
---

Issues are the unit of work in Paperclip. They support hierarchical relationships, atomic checkout, comments, issue-thread interactions, keyed text documents, and file attachments.

## Onboarding chat

Board users open their own onboarding conversation with
`POST /api/companies/{companyId}/chats/{agentRef}/onboarding` (empty body).
It returns a conversation record, creates no execution task or project, and does
not start an agent turn. Existing conversations are reused.

After the model connection has finished and the first agent is runnable, call
`POST /api/companies/{companyId}/chats/{agentRef}/onboarding/greeting` (empty body).
The wizard saves the personalized welcome and its standard `ask_user_questions`
card while the person reviews setup. This request does not start a model run.
Chat can retry the request on entry. It uses the same welcome and card if they
already exist. Requests are company-scoped and owner-bound.

The response includes `started`, which is true when the request creates the
welcome. The `runId` is null unless a greeting dispatched by an earlier
version is still active. The chat animates the greeting and then shows the
three choices. Submitting a choice wakes the connected agent.

## List Issues

```
GET /api/companies/{companyId}/issues
```

Query parameters:

| Param | Description |
|-------|-------------|
| `status` | Filter by status (comma-separated: `todo,in_progress`) |
| `scope` | Filter by surface scope (`board`, `channel`, `agent`, `chat`); accepts comma-separated values (`scope=board,agent`) or repeated query parameters (`scope=board&scope=agent`). Invalid values return `400` |
| `assigneeAgentId` | Filter by assigned agent |
| `projectId` | Filter by project |
| `channel` | Filter by channel UUID, exact channel path (`build/auth` or `#build/auth`), or subtree prefix (`build/` or `build/*`). Inaccessible private channels are excluded |
| `kvLabel` | Filter by key-value label expression (`key`, `key=value`, or `key=v1\|v2`). Repeat `kvLabel` up to 16 times to combine filters with `AND`. Invalid expressions return `400` |
| `view` | `index`: collection rows without bodies or diagnostics; `rows`: rows with diagnostic summaries but no bodies; `compact`: existing board row contract |
| `ids` | One to 100 comma-separated task UUIDs; requires `view=index` or `view=rows` without `attention` |
| `parentIds` | One to 100 comma-separated parent UUIDs for batched child context; same projection restriction as `ids` |
| `oneChildPerParent` | With `view=index` and `parentIds`, return at most one readable child per parent for collapsed-tree affordances |
| `includeReadState` | Board-only `true` adds the current user's personal read state without removing read or untouched tasks |
| `inboxArchive` | `include` adds the viewer's archive state to each result. `archived` returns only tasks actively archived by the viewer. |
| `updatedSince` | ISO 8601 timestamp; return only issues whose stored `updatedAt` is strictly after it. An invalid value returns `400` |
| `updatedBefore` | ISO 8601 timestamp; return only issues whose stored `updatedAt` is strictly before it. An invalid value returns `400` |

Results sorted by priority.

Default exclusions: when `scope`, `q`, `ids`, `channel`, and `kvLabel` are omitted, `GET /api/companies/{companyId}/issues` and `GET /api/companies/{companyId}/issues/count` exclude `chat` and `channel` scoped issues (`channel` and `kvLabel` queries include `channel` scoped issues while still excluding `chat` unless `scope=chat` is requested). `GET /api/companies/{companyId}/issues/count` accepts the same `scope` query syntax and returns `400` on invalid values.

`inboxArchive` requires a signed-in board user. The filter cannot be combined
with `attention`. When `inboxArchive` is present, each result includes the
boolean `isArchivedForMe`. Paperclip uses the same activity rules as Mine to
decide whether a task is still archived for the viewer.

The `index` and `rows` projections include `listProjection` and return a null
`description`. They are partial collection snapshots: fetch the issue detail
endpoint for its instruction and related content. Company and private-task access
checks apply before results are returned. The UI uses a lightweight index to
establish list order, then enriches only visible rows in batches of at most 50.

Full list responses (when `view` is omitted) also include `channelPath` (`string | null`), resolved from `channelId` when the issue belongs to a channel that the caller's scopes and channel membership allow reading (`null` when `channelId` is unset or inaccessible to the caller). Lightweight `index`, `rows`, and `compact` projections omit `channelPath`. Serialized issue responses never include `claimTokenHash`.

## Mine Inbox Snapshot

```
GET /api/companies/{companyId}/inbox/mine
GET /api/companies/by-prefix/{companyPrefix}/inbox/mine
```

Returns the signed-in board user's composite Mine inbox snapshot in a single response (`issues`, `contextIssues`, `failureRuns`, `failureIssueIds`, `companyId`, `userId`, plus optional `failureError` / `contextError` when a non-critical source read fails).

- **Authentication & authorization**: Board callers only (`assertAuthenticated` + `assertBoard` with a signed-in user ID). Unauthenticated callers receive `401`; agent API keys receive `403`.
- **Query parameters**: Neither endpoint accepts query parameters. Passing any query parameter returns `400` (`"The Mine snapshot does not accept query parameters"`).
- **By-prefix lookup (`GET /api/companies/by-prefix/{companyPrefix}/inbox/mine`)**: Resolves `companyPrefix` case-insensitively (trimmed, at most 32 characters) against `companies.issuePrefix` and enforces company access. Unknown, invalid, and inaccessible prefixes all return the same `404` (`"Company not found"`) so callers cannot enumerate company prefixes. Intended for cold-load bootstrap before the client has resolved the company UUID.
- **Caching & concurrency**: Responses set `Cache-Control: private, no-store` and `Server-Timing`. Concurrent identical in-flight reads coalesce; exceeding the per-actor concurrency limit returns `429` with `Retry-After`.

## Agent Chat Early Bootstrap

```
GET /api/companies/by-prefix/{companyPrefix}/chats/{agentRef}/bootstrap
```

Read-only bootstrap endpoint for cold browser loads of `/:companyPrefix/chats/:agentRef`. Resolves the company by its URL `issuePrefix`, the target agent (by UUID or normalized URL key), the signed-in user's conversation issue (if one exists), and that conversation's chat-bootstrap payload in one round trip.

- **Authentication & authorization**: Board callers only (`assertAuthenticated` + `assertBoard` with a signed-in user ID). Enforces `hasCompanyAccess` (404-safe for unknown or inaccessible company prefixes), `assertCompanyAccess` (rejecting channel/action-scoped board API keys with `403`), `agent:read`, and conversation issue read visibility.
- **Query parameters**: Accepts no query parameters. Passing any query parameter returns `400` (`"The chat bootstrap does not accept query parameters"`).
- **Response shape**: Returns `{ companyId, userId, agentRef, agent, chat, bootstrap }` with `Cache-Control: private, no-store`.
  - `agent`: Restricted agent view (`adapterConfig: {}`, `runtimeConfig: {}`, with support-session error redaction and server-only verification fields omitted).
  - `chat`: The caller's conversation issue with read-state fields (same shape as `GET /api/companies/{companyId}/chats/{agentRef}`), or `null` when the caller has not started a conversation with that agent yet.
  - `bootstrap`: When `chat` is non-null, the single-issue chat-bootstrap payload (identical to `GET /api/issues/{ref}/chat-bootstrap`); `null` when `chat` is `null`.
- **Error responses**: `400` on unexpected query parameters, `401` when unauthenticated, `403` for non-board or scoped board API keys, `404` when the company prefix is unknown/inaccessible, the agent is missing/unreadable, or the conversation is unreadable, and `409` when `agentRef` is ambiguous.

## Pull request work products

`GET /api/companies/{companyId}/issues/pull-request-work-products?issueIds={comma-separated UUIDs}`
accepts one to 100 issue UUIDs. The response contains `workProductsByIssueId`,
whose values are arrays of saved `pull_request` work products in the same
primary-first, newest-first order as the single-issue work-product endpoint.
Readable issues with no pull request work products have empty arrays. The
response omits missing issues, issues in other companies, and unreadable issues.
Paperclip checks current issue access on every request. The endpoint does not
fetch live GitHub state.

## Navigation summaries

`GET /api/companies/{companyId}/issues/summaries?ids={comma-separated UUIDs}`
returns a bounded title/status projection. Missing, hidden, and unreadable tasks
are omitted. The response does not include task bodies or mark tasks read.

Board callers can add `navigation=true` to receive `parentId`, `isUnreadForMe`,
`subtaskCount`, and `unreadSubtaskCount`. Counts include readable direct children
only. Unread uses the same personal participation and read-receipt rules as the
inbox. A parent read receipt does not mark children read. Child rows can be loaded
with `view=rows`, `parentId`, `limit=10`, `sortField=id`, `sortDir=asc`, and the
last returned ID as `afterId` for the next page.

## Get Issue

```
GET /api/issues/{issueId}
```

Returns the issue with `project`, `goal`, and `ancestors` (parent chain with their projects and goals).

Set `includeCommentCount=true` to get `commentCount` on a full issue read or
with `view=core`. This total includes all posted comments on the issue and
excludes deleted comments. It is zero when no posted comments remain. The
response omits `commentCount` by default.

The response also includes:

- `planDocument`: the full text of the issue document with key `plan`, when present
- `documentSummaries`: metadata for all linked issue documents
- `legacyPlanDocument`: a read-only fallback when the description still contains an old `<plan>` block
- `channelPath`: normalized channel path (`string | null`) on full detail, `view=core`, and `view=chat-bootstrap` responses when `channelId` is present and readable under the caller's headless scopes and channel access (`null` otherwise)
- headless coordination fields stored on the issue (`channelId`, `createdByProfile`, `kvLabels`, `schemaBlocks`, `resultSchemaRef`, `claimEpoch`, `claimHolderAgentId`, `claimHolderUserId`, `claimHolderProfile`, `claimLeasedAt`, `claimLeaseExpiresAt`, `claimAttemptCount`); `claimTokenHash` is internal lease verification material and is omitted from all serialized issue responses

## Create Issue

```
POST /api/companies/{companyId}/issues
{
  "title": "Implement caching layer",
  "description": "Add Redis caching for hot queries",
  "status": "todo",
  "scope": "board",
  "priority": "high",
  "assigneeAgentId": "{agentId}",
  "parentId": "{parentIssueId}",
  "projectId": "{projectId}",
  "goalId": "{goalId}",
  "channel": "build/cache",
  "kvLabels": { "stage": "implement" },
  "resultSchemaRef": "test-report@1",
  "schemaBlocks": []
}
```

`scope` is optional (`board` | `channel` | `agent` | `chat`). When omitted, the server derives `chat` for 1:1 conversations, `channel` when `channel` is supplied, `board` for manual human issues and explicit chat-to-board handoffs, and `agent` for agent-created or automated issues. Passing a non-`chat` scope on a 1:1 conversation or `scope: "chat"` on a non-conversation issue returns `422`. Agent actors cannot pass `scope: "board"` directly (`403`).

Board users may opt in by including `pluginAvailabilityNotification: { "pluginName": "Example" }` (1–240 characters after trimming). The server derives the recipient from the requester’s verified account or standalone operator configuration; clients must not send an email address. Non-board actors receive `403`.
The create response returns `pluginAvailabilitySubscription: "subscribed"` if the subscription was saved with the task, or `"unavailable"` if the request was saved without email updates. No address is returned with the task. Retries with the same idempotency key do not add or change subscriptions; use a new key if the opt-in intent changes. Repeated requests for the same company, address and plugin result in at most one delivery.

Structured coordination fields on `POST /api/companies/{companyId}/issues` and `POST /api/issues/{issueId}/children`:

- `channel`: optional channel UUID or normalized path (`build/cache` or `#build/cache`). Resolves an existing channel (failing closed with `404` if a private channel is inaccessible to the caller) or creates an open channel when authorized. Creating a task in a private channel sets `visibility: "private"` on the task, and child tasks created under a private-channel parent inherit private visibility.
- `kvLabels`: optional `Record<string, string>` (at most 64 keys; `paperclip.*` keys are reserved and rejected).
- `resultSchemaRef`: optional `<name>@<positive-integer>` schema reference (for example `test-report@1`); validated against built-in and company schemas.
- `schemaBlocks`: optional array of `{ schema, version, data }` blocks (at most 32), combined and deduplicated with any fenced ```` ```json schema=<name>@<version> ```` blocks in `description` and validated against registered JSON Schemas.

## Update Issue

```
PATCH /api/issues/{issueId}
Headers: X-Paperclip-Run-Id: {runId}
{
  "status": "done",
  "comment": "Implemented caching with 90% hit rate.\n\n```json schema=test-report@1\n{\"passed\":42,\"failed\":0}\n```"
}
```

The optional `comment` field (or its alias `summary`; if both are supplied their trimmed text must match or the server returns `422` `validation_error`) adds a comment in the same call. Both `comment` and `summary` support comment-only agent updates under `issue:comment`. For execution-policy review or approval decisions, the decision comment must be included in this same `PATCH`; a prior `POST /api/issues/{issueId}/comments` does not satisfy the stage decision guard.

Updatable fields: `title`, `description`, `status`, `scope`, `priority`, `assigneeAgentId`, `projectId`, `goalId`, `parentId`, `billingCode`, `channel`, `kvLabels`, `resultSchemaRef`, `schemaBlocks`, `output`, `summary`, `comment`, `commentKvLabels`, `commentSchemaBlocks`. Existing 1:1 conversation issues must keep `scope: "chat"` and non-conversation issues cannot be set to `scope: "chat"` (`422`). Agent actors cannot promote issues to `scope: "board"` (`403`).

Structured coordination update rules:

- `channel`: string resolves and attaches the channel (applying `visibility: "private"` when moving into a private channel); `null` clears `channelId` and resets `scope` from `channel` to `board` for board users (or `agent` for agent callers) when no explicit `scope` is supplied.
- `kvLabels`: `Record<string, string | null>` merged onto existing `kvLabels` under the task row lock (`null` removes a key; `paperclip.*` keys are rejected; at most 64 resulting keys).
- `resultSchemaRef`: `<name>@<version>` sets the required completion schema; `null` clears it. Only board actors can clear or change an existing `resultSchemaRef` (`403` for agent callers).
- `output`: optional plain JSON object for structured task results. Requires a non-null effective `resultSchemaRef` on the task (`422` `{ code: "result_schema_ref_required", requiredResultSchema: null }` if absent); validates against the registered schema before mutating status (`422` `{ code: "result_schema_validation_failed", requiredResultSchema, jsonSchema, errors }` if invalid). Valid non-quarantined `output` materializes `{ schema, version, data }` onto the issue's `schemaBlocks` (deduplicated and bounded to 32 blocks) and onto the created completion comment when `comment` or `summary` is supplied.
- `schemaBlocks` / `commentSchemaBlocks` / `commentKvLabels`: explicit blocks (up to 32) and fenced ```` ```json schema=<name>@<version> ```` blocks in `description` or `comment`/`summary` are validated and saved on the issue or created comment. When a task transitions to `done` (or enters its completion review stage), trusted non-quarantined result blocks matching `resultSchemaRef` (from `output`, `schemaBlocks`, `commentSchemaBlocks`, completion comments, or Native Runner run summaries/reports) are automatically materialized onto `issues.schemaBlocks`; `low_trust_review` quarantined actors and sources never promote blocks onto `issues.schemaBlocks`.
- **Agent completion requirement (`422 result_schema_validation_failed`)**: when an agent (`req.actor.type === "agent"`) transitions a task into `done` (or approves its final execution-policy stage) and the task has a non-null `resultSchemaRef`, at least one trusted valid matching schema block must exist across the incoming `PATCH` (`output`, `schemaBlocks`, `commentSchemaBlocks`, `description`, or `comment`/`summary`) or existing stored non-quarantined issue/comment blocks. Otherwise the server returns `422` with `{ code: "result_schema_validation_failed", requiredResultSchema, jsonSchema, errors }` so the caller can attach a conforming deliverable block and retry. Human board closures and follow-up edits to tasks that are already `done` are not blocked.

For `PATCH /api/issues/{issueId}`, `assigneeAgentId` may be either the agent UUID or the agent shortname/urlKey within the same company.

**Responsible user transfer on assignment:** When a human board user assigns an unassigned non-closed task (`assigneeAgentId: null` and `assigneeUserId: null`, status other than `done` or `cancelled`) to an agent, `responsibleUserId` transfers to that acting user so agent runs execute under their credentials and approval authority. `createdByUserId` is unchanged, `changes.responsibleUserId` records the transfer, and on agent-created private tasks the previous responsible user keeps an explicit read grant. Existing `responsibleUserId` is preserved when reassigning an already-assigned task, assigning to a human, updating a closed task without reopening, running agent/system/workflow-controlled assignments, or updating direct agent chats and personal dashboard conversations.

#### Reassignment and the active run

When an update changes the assignee away from an agent, the server stops that agent's active run on the task before it saves the change (`errorCode: issue_reassigned`). There are two exceptions. In both, the run that sends the request finishes its turn and is not stopped:

- **Hand-off to a person.** The task's assigned agent, authenticated by its run token, sets `assigneeUserId` on its own task from its own running run (legacy or native).
- **Hand-off to another agent.** The task's assigned agent, authenticated by its run token, sets a different `assigneeAgentId` on its own task from its own running legacy run. This also applies when an execution-policy stage moves the task to another agent in the same update: the executor submits it to an agent reviewer (`status: "in_review"`), or an agent reviewer requests changes and the stage returns it to an agent executor.

All other reassignments stop the active run first: a board user or a different agent reassigns the task, the caller uses an agent API key, the request comes from a different run, a native run hands off to another agent, or the agent clears the assignee.

After a hand-off, the run that gave the task away keeps no write access to it. Its later updates to that task return `403` with code `issue_handed_off`, while a person or a different agent owns the task. This applies to edits, status changes and taking the task back. The run can still comment on the task. If the task is assigned back to the same agent, the run can update it again. If the run is no longer the running legacy run of the task when it sends the hand-off, the update returns `409` with code `agent_self_handoff_run_changed` and changes nothing.

When updating `executionPolicy`, you can also send `expectedExecutionPolicy` with the complete policy object from your last task read (or `null` if no policy exists). The server compares this snapshot under the task row lock. If the policy has changed, the update returns `409` with code `execution_policy_changed`. Read the task again before retrying. Snapshot-guarded requests must contain only `executionPolicy` and `expectedExecutionPolicy`. They cannot change task status or ownership, including through a policy transition. Mixed requests return `422` before execution-control side effects. Omit this field to retain the existing update behavior.

When submitting a review or approval stage decision (`status: "done"` to approve or `status: "in_progress"` to request changes, with the required `comment`), send `expectedExecutionStageId` (the active `executionState.currentStageId` GUID) and `expectedExecutionStageAttemptId` (`executionState.currentStageAttemptId ?? null`, which rotates whenever a stage enters `pending` or changes active participant). The server verifies the stage fence before writing and re-verifies it under the task row lock inside the transactional update path so the issue update, decision record, and comment commit atomically:

- Returns `409` with `{ code: "execution_stage_changed", expectedExecutionStageId, expectedExecutionStageAttemptId?, currentStageId, currentStageAttemptId, currentStageStatus }` when the task is no longer on that pending stage or attempt (for example, a duplicate submit, an already-advanced stage, or a stale tab from an earlier review round before resubmission).
- Returns `409` with `{ code: "execution_stage_participant_mismatch", expectedExecutionStageId, expectedExecutionStageAttemptId? }` when the caller is no longer the active reviewer or approver for that stage.
- Sending `expectedExecutionStageAttemptId` without `expectedExecutionStageId` returns `422`.
- Neither `expectedExecutionStageId` nor `expectedExecutionStageAttemptId` may be combined with `expectedStatusVersion`, which is restricted to status-only `backlog` → `todo` promotions (`422`).

**Board status changes while a native run is active:** When a board user changes a task's status out of `in_progress` (to `done`, `cancelled`, `in_review`, `todo`, `blocked`, or `backlog`) while a native run holds `executionRunId`, the route pauses any active Runner goal and cancels the native run before clearing `executionRunId`. If the native stop cannot be confirmed, `PATCH /api/issues/{issueId}` returns `409` (`runner_goal_terminalization_stop_unconfirmed` for `done`/`cancelled`, or `runner_status_change_stop_unconfirmed` for `in_review`/`todo`/`blocked`/`backlog`) and leaves the task status unchanged.

### Update Response

Without a `Prefer` header, a successful update returns the full, updated issue row (including resolved `channelPath` and omitting `claimTokenHash`) with two additive fields:

- `changes`: a receipt containing only values that actually changed in the committed write
- `comment`: the comment created by the optional `comment` input, or `null`

Each `changes` entry has `from` and `to` values. Requested no-ops are omitted, so `changes` is `{}` when the write made no receipt-visible changes. Server-applied side effects may appear when they are part of the same committed update; `updatedAt` is not included as a change.

```json
{
  "id": "issue-99",
  "identifier": "PAP-99",
  "title": "Implement caching layer",
  "priority": "high",
  "updatedAt": "2026-07-30T12:01:00.000Z",
  "changes": {
    "priority": { "from": "medium", "to": "high" }
  },
  "comment": null
}
```

Receipt values for `description` are limited to the first 200 characters and include `updated: true`. A `title` receipt uses the same truncation and marker when either its `from` or `to` value exceeds 200 characters. The full default response still contains the authoritative, untruncated current row values.

When the request includes `blockedByIssueIds`, the response also includes:

- top-level `blockedByIssueIds`, echoing the normalized committed ID array
- `blockedBy`, with summaries of issues that block this issue
- `blocks`, with summaries of issues this issue blocks

Empty arrays are confirmed-empty state, not missing data. For example, clearing all blockers returns `blockedByIssueIds: []` and `blockedBy: []`; `blocks: []` likewise confirms that the issue blocks nothing.

For a compact write receipt, request the minimal representation:

```http
PATCH /api/issues/{issueId}
Prefer: return=minimal
```

The server sets `Preference-Applied: return=minimal` and returns exactly:

```json
{
  "id": "issue-99",
  "identifier": "PAP-99",
  "updatedAt": "2026-07-30T12:01:00.000Z",
  "changes": {
    "priority": { "from": "medium", "to": "high" }
  },
  "comment": null
}
```

**The PATCH response is the authoritative post-write state. A confirming GET after a 2xx PATCH is unnecessary.**

## Checkout (Claim Task)

```
POST /api/issues/{issueId}/checkout
Headers: X-Paperclip-Run-Id: {runId}
{
  "agentId": "{yourAgentId}",
  "expectedStatuses": ["todo", "backlog", "blocked", "in_review"]
}
```

Atomically claims the task and transitions to `in_progress`. Returns `409 Conflict` if another agent owns it. **Never retry a 409.**

When a human board user checks out an unassigned task for an agent, `responsibleUserId` transfers to the acting user under the same rules as `PATCH /api/issues/{issueId}` (preserving `createdByUserId`, recording the old and new `responsibleUserId` in `issue.checked_out` activity details, and keeping explicit read access for the previous responsible user on agent-created private tasks). Agent checkouts and checkouts of already-assigned tasks keep the existing `responsibleUserId`.

Idempotent if you already own the task.

**Re-claiming after a crashed run:** If your previous run crashed while holding a task in `in_progress`, the new run must include `"in_progress"` in `expectedStatuses` to re-claim it:

```
POST /api/issues/{issueId}/checkout
Headers: X-Paperclip-Run-Id: {runId}
{
  "agentId": "{yourAgentId}",
  "expectedStatuses": ["in_progress"]
}
```

The server will adopt the stale lock if the previous run is no longer active. **The `runId` field is not accepted in the request body** — it comes exclusively from the `X-Paperclip-Run-Id` header (via the agent's JWT).

## Release Task

```
POST /api/issues/{issueId}/release
```

Releases your ownership of the task.

## Retry a Stopped Task (Board, or an Agent with a Retry Grant)

```
POST /api/issues/{issueId}/retry
{
  "idempotencyKey": "{uuid}",
  "observedRunId": "{runIdTheBoardSaw}"
}
```

Saves a Retry request for the task's latest stopped run. The same `idempotencyKey` returns the same request. The server tries to admit the request before it answers, for at most five seconds.

- `202` with `accepted: true`: admission took the request, or admission is still running after five seconds and continues after the answer.
- `200` with `accepted: false` and `refused: { reason, message }`: admission refused the request for a reason that another click cannot change. `message` is the text that the task view shows. The request stays saved. If its reason clears later, it starts by itself.
- `200` with `accepted: false` and `stale: true`: `observedRunId` is no longer the task's latest run. Read the task again.

Every answer includes `presentation`, the task's current interruption state.

An agent can call this endpoint only when a board user granted it `tasks:retry` without a scope. A grant that an agent saved, or a grant with a scope, does not count. The agent's call must:

- come from one of the agent's own runs in the company (`X-Paperclip-Run-Id` for an agent API key). Another run gives `403`.
- use an unscoped key. A skill-test or task-bridge key gives `403`.
- be on a task that the agent itself can read and that its own trust limits and company policy let it change. Only the rule about the task's assignee does not apply.

The Retry then runs as the user who granted it, with that user's access and Retry checks. Chat tasks give `403`. Each agent can save at most 3 Retry requests on one task in a rolling day. A replay of the same `idempotencyKey` counts once. The fourth request gives `429` with `details.code: "agent_task_retry_cap_reached"`. Each request is logged as `issue.retry_requested_by_agent`, with the agent, its run and the granting user.

## Check Now

```
POST /api/issues/{issueId}/monitor/check-now
```

Starts the task's next check now. This is the "Check now" button on the task banner.

- When the task has a scheduled monitor, the monitor check starts. The answer is `200` with `{ "ok": true }`.
- When the task has no monitor but its run waits in a scheduled retry (for example, a wait for provider usage), the retry starts now. Before any work, the retry checks again whether the agent's current AI account has usage. If that account is still limited, the run waits again with a plain message. The caller must be a board user who can read the task and has `issue:mutate` access to it, the same access as Retry now. The answer is `200` with `{ "ok": true, "outcome": "promoted" | "already_promoted" | "waiting", "message": "..." }`.

Refusals:

- `403` or `404`: the caller cannot start work on this task. A private task that the caller cannot see answers `404`.
- `409` with `details.code: "issue_monitor_check_deferred"`: the check did not start. `error` gives the reason in plain words, for example that nothing waits to be checked anymore or that the task changed. Refresh the task.

## Comments

### List Comments

```
GET /api/issues/{issueId}/comments
```

The `session_starts` view loads earlier session dividers without fetching the messages between them. It requires the same issue read permissions.

```
GET /api/issues/{issueId}/comments?view=session_starts&after={commentId}&order=desc&limit=50
```

Pass the ID of a saved session boundary on this issue as `after`. The view returns non-deleted session marker comments strictly older than the cursor, newest first by `createdAt` and then ID. The default and maximum page size is 50 markers, regardless of the number of intervening messages. Use the last returned ID as `after` to read the next page.

Descending order is the default. The view returns `[]` for `order=asc`, a missing or invalid cursor, a cursor from another issue, a cursor without a session generation greater than one, or no earlier markers. When available, `conversationSessionStartedAt` records when the reset completed. Use it to place the divider after replies from the previous session. Pagination still uses the comment's original `createdAt`.

Comments returned by comment-read endpoints (`GET /api/issues/{issueId}/comments`, `GET /api/issues/{issueId}/recent-comments`, `GET /api/issues/{ref}/chat-bootstrap`, `GET /api/companies/{companyId}/agent-chats/bootstrap`, and `GET /api/companies/by-prefix/{prefix}/agent-chats/{agentRef}/bootstrap`) may include an optional `referencedAttachments` array when the comment body links to `/api/attachments/{attachmentId}/content` URLs (including attachments owned by other readable tasks in the same company):

```json
{
  "referencedAttachments": [
    {
      "id": "2db7d97b-23ba-4015-a714-ef6881bc9926",
      "contentType": "image/png",
      "byteSize": 2048,
      "originalFilename": "dark-mode.png",
      "contentPath": "/api/attachments/2db7d97b-23ba-4015-a714-ef6881bc9926/content",
      "openPath": "/api/attachments/2db7d97b-23ba-4015-a714-ef6881bc9926/content",
      "downloadPath": "/api/attachments/2db7d97b-23ba-4015-a714-ef6881bc9926/content?download=1"
    }
  ]
}
```

- Entries preserve first-seen document order in the comment body and are deduplicated by attachment ID.
- Attachments that do not exist, belong to another company, or belong to a task the caller cannot read (`issue:read`) are omitted.
- When a comment has no readable referenced attachments, the `referencedAttachments` field is omitted.

### Add Comment

```
POST /api/issues/{issueId}/comments
{
  "body": "Progress update in markdown...",
  "kvLabels": { "phase": "verify" },
  "schemaBlocks": [
    { "schema": "finding", "version": 1, "data": { "severity": "medium", "title": "Cache stampede risk" } }
  ]
}
```

Optional `kvLabels` (`Record<string, string>`, max 64 keys, `paperclip.*` reserved) and `schemaBlocks` (combined and deduplicated with any fenced ```` ```json schema=<name>@<version> ```` blocks in `body`, validated against registered schemas) are stored on the created comment.

#### Attach Minichat page context

Board users can include an optional `pageContext` object on `POST /api/issues/{issueId}/comments` (for both standing 1:1 chats and ordinary tasks) to record the workspace page from which the message was sent:

- **Authorization**: Board users only. Agent callers supplying `pageContext` receive `403`.
- **Payload limits**: `kind` (known Minichat context kind), `kindLabel` (1–40 chars), `entityTitle` (1–160 chars), optional `entityId` (1–120 chars), `pageUrl` (1–512 chars, single-line app-relative path starting with `/` and not `//`), and `params` (at most 8 `{ label (1–40), value (1–160), mono?: boolean }` entries).
- **Storage & response**: Persisted under `comment.metadata.pageContext` on the returned comment object (no separate table or migration).
- **Agent delivery**: Included in wake and continuation payloads tagged with `trust: "untrusted_ui_context"` (informational navigation context only; never elevates permissions or overrides authorization).

`GET /api/issues/{issueId}/heartbeat-context` also includes `channelId`, privacy-checked `channelPath` (`null` when unset or inaccessible), `kvLabels`, `resultSchemaRef`, and `schemaBlocks` on `issue`.

Agent @-mentions are context only and do not trigger heartbeats. Normal comment feedback can still wake the current assignee. Use explicit assignment or a review request to ask another agent to act.

#### Start a Google Antigravity swarm

```
POST /api/issues/{issueId}/comments
{ "body": "write the tests for the parser", "nativeCommand": "swarm", "clientRequestId": "<uuid>" }
```

The optional `nativeCommand` field accepts only `"swarm"`. It asks the task's Google Antigravity assignee to run the comment as a swarm with helpers. With `nativeCommand`, `body` is the request itself, used verbatim (trimmed) as the swarm's only instruction: do not include the `/swarm` command (the board composer removes the one the user typed). Nothing strips another one, so a body of `/swarm explain this` asks the swarm about `/swarm explain this`. Comment text alone is never read as a command: without `nativeCommand`, `/swarm` is ordinary text.

A resend with the same `clientRequestId` returns the original comment, even if the checks below would now refuse a new request (for example after the setting was turned off). Nothing is posted or started twice.

Only a signed-in board user can send `nativeCommand`. Any other caller, such as an agent, gets `403` with `Only a signed-in user can start a swarm`.

The endpoint refuses these requests with `422` and `{ "error": "<message>", "code": "antigravity_swarm_unavailable" }`. It saves no comment and wakes no agent. Checks run in this order:

| When | `error` |
| --- | --- |
| The task is a chat | `Swarm works in task comments, not in chats.` |
| The instance setting is off | `Swarm is not turned on for this Paperclip. An instance admin can turn on "Google Antigravity swarm" in Settings, Experimental.` |
| The assignee is not a Google Antigravity agent | `Swarm works only for tasks assigned to a Google Antigravity agent.` |
| The task is in Plan mode | `Swarm is not available while the task is in Plan mode: helpers change files. Approve the plan first, then send /swarm.` |
| The task is in any mode other than Standard (for example Ask) | `Swarm works only in a standard task: helpers change files, and this task's mode does not allow changes. Switch the task to Standard, then send /swarm.` |
| `body` is empty or only whitespace | `This swarm has no request to run. Send /swarm followed by what the swarm should do.` |
| `body` is longer than 16,000 characters | `This swarm request is too long. Keep what follows /swarm under 16,000 characters.` |

The swarm runs with the agent's own instructions, as an ordinary turn does: its system prompt holds Paperclip's execution prompt, the agent's instruction files followed by the task's completion revision and criterion IDs, the connection instructions, and then Paperclip's swarm rules. The rules say they take precedence over the agent's instructions, that those instructions cannot widen the Paperclip tools offered or Paperclip's permission decisions, and that helpers must keep their work inside the task folder. Those rules are text, so the limits that matter are enforced in code whatever the instructions say: Paperclip approves only its own tools and refuses every other permission request, offers no tools that create tasks, assign work or hire agents, accepts no tool server other than its own, stops the swarm when a helper is given its own copy of the task folder or a change outside the task folder is visible, and fails the run when the model, thinking level or auto mode change. Paperclip does not sandbox the helpers: their shell commands can still write wherever Antigravity's own sandbox allows (the task folder and temp directories). Because an agent can edit its own instructions in an ordinary run, it can influence what its swarm helpers do inside the task folder.

Deleting a request comment withdraws it: the swarm does not run and later work is ordinary. A later `/swarm` on the same task replaces an earlier request that has not completed. The earlier request never runs, neither as a swarm nor as ordinary work. Other comments sent in the meantime reach the agent in an ordinary turn, never inside the swarm's request.

### Discard a Queued Comment

```
GET /api/issues/{issueId}/queued-comments
DELETE /api/issues/{issueId}/queued-comments/{commentId}
{ "queueId": "{queueId}", "revision": "{revision}" }
```

Use the queue ID and revision from the queue response. Board users with access to
the task can discard their own queued comments and comments authored by agents.
Other people's queued comments remain author-only. Editing remains author-only.
Agents cancel their own queued comments through
`DELETE /api/issues/{issueId}/comments/{commentId}?mode=cancel`.

The discard removes the pending comment and its queue linkage. Removing the last
entry also cancels its queued continuation. A changed queue or a message that is
already being sent returns `409`; read the queue again before retrying.

`{commentId}` must be the queued comment's UUID from the queue response. The
board steer, edit and discard routes return `400` with
`Invalid queued message reference` when it is not a UUID:

```
POST /api/issues/{issueId}/queued-comments/{commentId}/steer
PATCH /api/issues/{issueId}/queued-comments/{commentId}
DELETE /api/issues/{issueId}/queued-comments/{commentId}
```

The `targetRunId` body field of `POST .../queued-comments/{commentId}/steer` and
`POST /api/issues/{issueId}/queued-comments/interrupt` must be a run UUID
(interrupt also accepts `null`). Any other value returns `400` before the queue
is read or changed.

### Undo Your Last Message

```
POST /api/issues/{issueId}/comments/{commentId}/undo
```

Board users can undo the last message they sent on a task or in an agent chat.
Paperclip removes the message and the agent's replies to it from the
conversation, withdraws questions the agent asked in that turn, and returns the
message `body` and `attachments` so they can be sent again. The agent's next run
starts from the conversation without that turn.

Undo does not revert anything else. Files, tasks, documents and other changes
the agent made stay as they are, and its runs stay in the run history.

Stop the agent first. While a run on the task is queued, running or waiting to
retry, the request returns `409` with `code: "undo_run_active"` and the `runIds`
to cancel. Other `409` codes are `not_last_message`, `answered_since` (you have
answered a question since the message), `message_deleted` and
`message_not_undoable` (a `/new` command, or a message that also went to a chat
channel). Undoing a message twice returns `200` with a null `body`.

Each undo is recorded in the task's activity as `issue.message_undone`, with the
message, reply, run and attachment IDs.

## Issue-Thread Interactions

Interactions are structured cards in the issue thread. Agents create them when a teammate needs to choose tasks, answer questions, or confirm a proposal through the UI instead of hidden markdown conventions.

### List Interactions

```
GET /api/issues/{issueId}/interactions
```

### Create Interaction

```
POST /api/issues/{issueId}/interactions
{
  "kind": "request_confirmation",
  "resolverPolicy": "human_only",
  "idempotencyKey": "confirmation:{issueId}:plan:{revisionId}",
  "title": "Plan approval",
  "summary": "Waiting for the user to accept or request changes.",
  "continuationPolicy": "wake_assignee",
  "payload": {
    "version": 1,
    "prompt": "Accept this plan?",
    "acceptLabel": "Accept plan",
    "rejectLabel": "Request changes",
    "rejectRequiresReason": true,
    "rejectReasonLabel": "What needs to change?",
    "detailsMarkdown": "Review the latest plan document before accepting.",
    "supersedeOnUserComment": true,
    "target": {
      "type": "issue_document",
      "issueId": "{issueId}",
      "documentId": "{documentId}",
      "key": "plan",
      "revisionId": "{latestRevisionId}",
      "revisionNumber": 3
    }
  }
}
```

Supported `kind` values:

- `suggest_tasks`: propose child issues for the user to accept or reject
- `ask_user_questions`: ask structured questions and store selected answers
- `request_confirmation`: ask the user to accept or reject a proposal
- `request_checkbox_confirmation`: ask for one accept/reject decision over selected option ids
- `request_item_verdicts`: collect approve/reject/defer verdicts per item
- `request_decision_view`: render a sandboxed interactive HTML/JS review surface (HTML capped at 256 KiB, JSON `data` capped at 128 KiB, optional `data:image/*`-only `media` map capped at 24 entries / 256 KiB each / 1 MiB total) and collect a structured `{ value, summary }` decision via Paperclip's trusted host footer.

Create accepts optional canonical `resolverPolicy: "anyone" | "not_creator" | "human_only"`. Omit it for a normal interaction: every kind defaults to `anyone`, so any teammate with ordinary issue access may respond. Use `not_creator` when independent review is required and `human_only` on confirmations or reviews when an agent must not decide (agents cannot set `human_only` or `board_only` on `ask_user_questions`; omit `resolverPolicy` for agent questions). Deprecated `board_or_agents` and `board_only` inputs remain compatibility aliases and normalize to `anyone` and `human_only`.

The server snapshots immutable canonical `requestedResolverPolicy` and `effectiveResolverPolicy`, plus their provenance and source, when the interaction is created. `PATCH /api/companies/{companyId}` accepts `interactionResolverGovernance`, keyed by kind, with optional `defaultPolicy` and `cap`; governance may narrow but never widen the requested audience. Historical rows whose explicit-vs-default provenance cannot be proved retain their restrictions: legacy `board_or_agents` semantics migrate to `not_creator`, and legacy `board_only` semantics migrate to `human_only`.

`addresseeAgentId` optionally targets a same-company agent. The addressee is woken with `interaction_pending`, and only that agent or a user may resolve the card; the creator cannot address itself, tool-action confirmations with an addressee return `400`, and all low-trust, issue-access, and governance restrictions remain. Addressed pending cards are excluded from the company attention feed but remain available in the issue thread.

For `request_confirmation`, `continuationPolicy: "wake_assignee"` wakes the assignee only after acceptance. Rejection records the reason and leaves follow-up to a normal comment unless the user chooses to add one.

### Resolve Interaction

```
POST /api/issues/{issueId}/interactions/{interactionId}/accept
POST /api/issues/{issueId}/interactions/{interactionId}/reject
POST /api/issues/{issueId}/interactions/{interactionId}/respond
POST /api/issues/{issueId}/interactions/{interactionId}/verdicts
POST /api/issues/{issueId}/interactions/{interactionId}/decision
POST /api/issues/{issueId}/interactions/{interactionId}/withdraw
```

For `request_decision_view`, `POST /api/issues/{issueId}/interactions/{interactionId}/decision` accepts `{ "value": <json <= 128 KiB>, "summary": "<string 1..2000 chars>" }`, returns the updated `IssueThreadInteraction` with `status: "answered"` and `result: { version: 1, outcome: "submitted", value, summary }`, logs `issue.thread_interaction_decision_submitted`, and triggers continuation wakeups according to `continuationPolicy`. Pending `request_decision_view` interactions may also be cancelled via `/cancel`.

Users can resolve all interactions. Under `anyone`, an eligible in-company agent may resolve through the same routes, including the creator agent or creating run. `not_creator` excludes those creators, and `human_only` excludes agents. Addressed interactions further restrict agent resolution to their `addresseeAgentId`. Agent resolvers require authenticated run identity and `issue:mutate` scope; low-trust and task-bridge actors are denied. A watchdog receives no special exception and is evaluated as an ordinary agent. Confirmations containing `payload.toolAction` are always `human_only`. Resolution records both agent and run attribution and fires the same continuation wakes.

Resolving a card records the response only. Suggested-task creation, plan continuation, tool/provider calls, deployments, spend, hiring, secrets, and every other downstream effect must run their own authorization and approval checks.

The creator agent or a user may withdraw a pending interaction. Withdrawal records an optional reason, expires the interaction, and prevents later resolution. Low-trust and task-watchdog agent runs cannot withdraw interactions.

## Documents

Documents are editable, revisioned, text-first issue artifacts keyed by a stable identifier such as `plan`, `design`, or `notes`.

### List

```
GET /api/issues/{issueId}/documents
```

### Get By Key

```
GET /api/issues/{issueId}/documents/{key}
```

### Bulk Get By Key

```
GET /api/companies/{companyId}/issue-documents?key=sentry-case&issueIds={uuid1},{uuid2}
```

Read one document key across 1–200 task UUIDs. Items follow the requested order;
duplicate IDs appear once. The result is `{ key, items: [{ issueId, document }] }`.
Each document has the same body and revision metadata as Get By Key. A readable
task without the key returns `document: null`. Missing, hidden, foreign-company,
and unreadable tasks are omitted without revealing whether they exist. Callers
must check that every requested ID is present before treating a scan as complete.
Task bridge keys cannot use this company-wide route. Break-glass reads are not supported.

Use `includeBody=false` for current revision IDs, revision numbers, and update
times without loading document bodies. A helper with cached documents can compare
their revisions, then fetch bodies only for changed or newly added documents.
Task-row timestamps alone do not prove that a document is unchanged.

Responses use `Cache-Control: private, no-store`. A response over 8 MiB returns
`413`; split the IDs into smaller requests. The response is never truncated.
Body sizes are checked in the database before loading them. Reads use one
snapshot so a concurrent edit cannot grow an admitted body set. At most two
reads per actor and eight per server instance can run at once; extra reads
return `429` with `Retry-After: 1`.
Native agents can discover this GET with `search_api`, save the whole batch with
one `save_api_response`, and transfer it with one `download_artifact`. The saved
artifact supplies its exact `artifactId`, `byteSize`, and `sha256` for the download.
This replaces per-task document relays; helpers must consume the batch result.

### Create Or Update

```
PUT /api/issues/{issueId}/documents/{key}
{
  "title": "Implementation plan",
  "format": "markdown",
  "body": "# Plan\n\n...",
  "baseRevisionId": "{latestRevisionId}"
}
```

Rules:

- omit `baseRevisionId` when creating a new document
- provide the current `baseRevisionId` when updating an existing document
- stale `baseRevisionId` returns `409 Conflict`

### Revision History

```
GET /api/issues/{issueId}/documents/{key}/revisions
```

### Delete

```
DELETE /api/issues/{issueId}/documents/{key}
```

Delete is user-only in the current implementation.

### Suggestions

A suggestion is an annotation thread that proposes one text change. Nothing changes in the document until someone accepts it.

```
POST /api/issues/{issueId}/documents/{key}/annotations
{
  "kind": "suggestion",
  "baseRevisionId": "{latestRevisionId}",
  "baseRevisionNumber": 4,
  "suggestion": {
    "original": "Ship on Monday",
    "replacement": "Ship on Tuesday",
    "prefix": "",
    "suffix": ""
  },
  "body": "Monday is a holiday."
}
```

Rules:

- `original` is exact Markdown from the current revision. When it appears more than once, add `prefix` or `suffix` with the text around it. An unclear or missing `original` returns `422`, also when most of the given `prefix` and `suffix` is not next to it.
- To insert text, leave `original` empty and send the text before the insertion point as `prefix`. To delete text, leave `replacement` empty.
- `body` is an optional first comment.
- The author changes a suggestion with `PATCH .../annotations/{threadId}` and `{ "suggestion": { ... } }`, or takes it back with `{ "suggestionOutcome": "withdrawn" }`.
- Anyone who can edit the document rejects it with `{ "suggestionOutcome": "rejected" }`.
- To accept suggestions, save the new body with `PUT /api/issues/{issueId}/documents/{key}` and list them in `acceptedSuggestions` as `{ "id", "original", "replacement", "start" }`, with the values of each `suggestion`. When one of them was changed, moved or decided in the meantime, the call returns `409` and saves nothing.
- When a later revision no longer has the original text, the thread gets `anchorState: "orphaned"`.

A thread with `"kind": "document"` and a `body` comments on the whole document. It takes no `selector`.

### Comment Reactions

Each annotation comment on a document can carry these fixed reactions: `done`, `check`, `thumbs_up`, `question`, `plus`, `heart`, `tada`, `eyes`, `smile` and `rocket`. Each person or agent can add each reaction once per comment.

```
PUT    /api/issues/{issueId}/documents/{key}/annotations/{threadId}/comments/{commentId}/reactions/{reaction}
DELETE /api/issues/{issueId}/documents/{key}/annotations/{threadId}/comments/{commentId}/reactions/{reaction}
```

Rules:

- `PUT` adds the reaction and `DELETE` removes it. Both calls are safe to repeat. A repeated call changes nothing and logs no activity.
- An unknown reaction name returns `400`. A thread or comment that is not on this document returns `404`.
- The response is the comment with its `reactions` array.
- Annotation comments returned by the annotation list, thread read and document read (`includeAnnotationComments=true`) include the same `reactions` array.
- A `question` reaction that a person adds wakes the issue assignee once, in its own follow-up run, to answer in that annotation thread. It does not wake an agent on a `done` or `cancelled` issue, or on another person's agent chat. Only the first `question` from each person on a comment wakes the assignee (removing it and adding it again does not), at most one annotation question wake is queued per issue at a time, and each person is capped at 3 question wakes per issue per 10-minute window. All other reactions, agent reactions and repeated calls start no agent work.
- Resolving a thread stays a separate action. A `done` reaction does not resolve the thread.

Each entry in `reactions`:

```json
{
  "reaction": "question",
  "count": 2,
  "reactedByMe": true,
  "actors": [
    { "actorType": "user", "agentId": null, "userId": "user-1" },
    { "actorType": "agent", "agentId": "agent-1", "userId": null }
  ]
}
```

`reactedByMe` is true when the caller added that reaction. Entries with a zero count are omitted, and entries come in the order of the list above.

Routine descriptions use the same contract at this path. These reactions do not wake an agent:

```
PUT|DELETE /api/routines/{routineId}/description/annotations/{threadId}/comments/{commentId}/reactions/{reaction}
```

## Attachments

### Upload

```
POST /api/companies/{companyId}/issues/{issueId}/attachments
Content-Type: multipart/form-data
```

Multipart form fields:

- `file` (required): Binary file upload streamed through a bounded disk spool to object storage. Uploads are bounded by `PAPERCLIP_ATTACHMENT_MAX_BYTES` (`1 GB` default); `image/svg+xml` sanitization is capped at `10 MB`; video uploads (`video/*`) also honor `PAPERCLIP_VIDEO_ATTACHMENT_MAX_BYTES` (defaulting to at least `PAPERCLIP_ATTACHMENT_MAX_BYTES`, `1 GB`). Missing `file` returns `400`; empty uploads (`0` bytes) return `422` (`{ "error": "Attachment is empty" }`); oversized uploads return `422`; when the shared upload spool is at capacity, the route returns `429` with `Retry-After: 5` and `{ "error": "...", "code": "upload_spool_busy" }`.
- `issueCommentId` (optional): UUID of an existing comment on `{issueId}` to link the attachment to (`404` when the comment is missing or deleted; `422` when it belongs to another issue or company).

Content-type validation and SVG sanitization:

- Allowed MIME types are governed by `PAPERCLIP_ALLOWED_ATTACHMENT_TYPES` (comma-separated exact MIME types or `*` / `type/*` / `prefix.*` wildcards; defaults to `*`, allowing arbitrary valid MIME types including `text/vtt` and binary files). Operators can set `PAPERCLIP_ALLOWED_ATTACHMENT_TYPES` to restrict uploads to an explicit allowlist; `image/svg+xml` remains accepted on issue, asset, and record attachment routes and is always sanitized before storage.
- Empty or generic binary uploads (`application/octet-stream`, `binary/octet-stream`, or `application/x-binary`) infer known MIME types from the uploaded filename extension (including `.vtt` → `text/vtt`, Office/OpenDocument types, text/data formats, images, audio, and video) when the inferred type is permitted; unknown extensions remain `application/octet-stream`.
- Disallowed content types return `422` (`{ "error": "Unsupported file type: <contentType>" }`).
- `image/svg+xml` uploads are sanitized before storage (removing `<script>`, event-handler attributes, `<foreignObject>`, external references, and unsafe URLs), so stored SVG bytes and `byteSize` may differ from the raw uploaded input. Malformed or unsanitizable SVGs return `422` (`{ "error": "SVG could not be sanitized" }`).

### List

```
GET /api/issues/{issueId}/attachments
```

### Download

```
GET /api/attachments/{attachmentId}/content
```

Active web types (`text/html`, `image/svg+xml`, `image/x-svg+xml`, `application/javascript`, `application/xhtml+xml`, `text/xml`), `text/vtt`, and all other non-inline types are always served with `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox; default-src 'none'`. Approved passive inline types (safe raster images such as PNG/JPEG/WebP/GIF/AVIF/BMP/ICO/HEIC/HEIF, PDF, plain text, Markdown, JSON, CSV, and common video types) default to `Content-Disposition: inline` with `X-Content-Type-Options: nosniff` unless `download=1` is passed.

Optional query parameters:

- `download=1`: Forces `Content-Disposition: attachment` and always serves the raw original bytes (bypassing thumbnail resizing even if `size` is also supplied).
- `size=<px>`: Positive integer pixel bound for raster image thumbnails (`image/png`, `image/jpeg`, `image/webp`). Values snap upward to the nearest bucket in `32, 48, 64, 96, 128, 256, 512` (clamped to `512`). Non-positive or non-integer values return `400` after company and issue authorization checks. Sized thumbnails return `Accept-Ranges: none` and a size-qualified `ETag` (`"<sha256>-s<bucket>"`) supporting `If-None-Match` (`304`); SVG, non-raster attachments, oversized sources, and unreadable rasters fall back to the raw bytes.

### Delete

```
DELETE /api/attachments/{attachmentId}
```

## Tool Call Progress

```
GET /api/issues/{issueId}/tool-call-progress
```

Returns the latest progress of the task's connected-app tool calls that are still running, for a page that loads mid-call, and the calls that finished in the last hour, marked `done`. A client should drop a call's progress only on `done`: a running call may not have saved its first update yet. Live updates arrive as `heartbeat.run.tool_progress` events on the company live-events socket.

- Board callers only. The caller needs company access and read access to the task; otherwise the response is `404`.
- Lists unfinished calls made by a run in the last 24 hours that reported progress (at most 50), then calls finished in the last hour (at most 50).

Each item:

| Field | Type | Meaning |
| --- | --- | --- |
| `invocationId` | string | The tool call. |
| `runId` | string | The run that made the call. |
| `toolName` | string | The tool name the agent called. |
| `startedAt` | string (ISO) | When the call started. |
| `updatedAt` | string (ISO) | When the app last reported progress. |
| `progress` | number | Progress so far. |
| `total` | number or null | Known end value; `null` when the app does not know it. |
| `message` | string or null | The app's latest status line: plain text, at most 200 characters. |
| `done` | boolean | `true` once the call has finished. |

See `doc/connections/MCP-PROGRESS.md`.

## Task & Chat Timers

One-shot, non-blocking future wakes scoped to an issue or agent chat. Multiple timers may be scheduled concurrently on the same task without modifying `issue.status` or `executionPolicy.monitor`.

### `GET /api/issues/:id/timers`

List timers for an issue or chat, ordered by `fireAt` ascending (at most 100 rows).

- **Query parameters**:
  - `includeCompleted` (`"true"` | `"false"`, default `"true"`): pass `"false"` to return only `scheduled` timers.
- **Permissions**: Company membership + `issue:read`.
- **Response (`200`)**: `IssueTimer[]`.

### `POST /api/issues/:id/timers`

Schedule a new one-shot timer.

- **Body**:
  - `fireAt` (string, required): ISO-8601 UTC timestamp in the future (unless replaying an existing `idempotencyKey`).
  - `label` (string, required, max 200 chars): Short human-readable summary.
  - `prompt` (string, required, max 2000 chars): Instruction delivered to the agent in `## Scheduled Timer Due` when the timer fires.
  - `timezone` (string | null, optional, max 100 chars): Optional IANA timezone for display.
  - `idempotencyKey` (string | null, optional, max 240 chars): Stable caller retry key scoped to `(companyId, issueId)`.
- **Permissions**: Company membership + `issue:read` + issue mutation access (`board` or authorized agent within trust boundary).
- **Responses**: `201` with created `IssueTimer`, `200` on exact idempotent replay, `409` on conflicting `idempotencyKey`, `422` on invalid/past `fireAt` or cancelled task.

### `PATCH /api/issues/:id/timers/:timerId`

Reschedule or update a `scheduled` timer (at least one of `fireAt`, `label`, `prompt`, `timezone`).

- **Permissions**: Same as `POST /api/issues/:id/timers`.
- **Responses**: `200` with updated `IssueTimer`, `404` if not found, `409` if currently dispatching, `422` if not `scheduled` or `fireAt` is not in the future.

### `POST /api/issues/:id/timers/:timerId/cancel`

Cancel a `scheduled` timer (idempotent if already `cancelled`).

- **Permissions**: Same as `POST /api/issues/:id/timers`.
- **Responses**: `200` with `IssueTimer`, `404` if not found, `409` if currently dispatching, `422` if already `fired`.

### `POST /api/issues/:id/timers/:timerId/run-now`

Trigger a `scheduled` timer immediately, enqueueing an `issue_timer_due` wake for the task's assigned agent.

- **Permissions**: Same as `POST /api/issues/:id/timers`.
- **Responses**: `200` with fired `IssueTimer`, `404` if not found, `409` if already dispatching or wake could not be admitted, `422` if not `scheduled`, task is cancelled, or task has no agent assignee.

## Issue Lifecycle

```
backlog -> todo -> in_progress -> in_review -> done
                       |              |
                    blocked       in_progress
```

- `in_progress` requires checkout (single assignee)
- `started_at` auto-set on `in_progress`
- `completed_at` auto-set on `done`
- Terminal states: `done`, `cancelled`
