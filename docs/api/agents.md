---
title: Agents
summary: Agent lifecycle, configuration, keys, and heartbeat invocation
---

Manage AI agents (employees) within a company.

## List Agents

```
GET /api/companies/{companyId}/agents
```

Returns all agents in the company.

This route does not accept query filters. Unsupported query parameters return `400`.

## Get Agent

```
GET /api/agents/{agentId}
```

Returns agent details including chain of command.

## Get Agent Activity Summary

```
GET /api/agents/{id}/activity-summary?since={isoTimestamp}&cap={1..500}
```

Returns a bounded count of visible activity entries for the agent created at or after `since`, using the same company, issue, project, skill, and personal-conversation visibility rules as `GET /api/companies/{companyId}/activity`.

**Query parameters:**

- `since` (required): ISO 8601 timestamp with timezone offset (for example `2026-04-03T12:00:00.000Z`).
- `cap` (optional): Integer between `1` and `500` (default `200`). Invalid values return `400`.
- `companyId` (optional): UUID used when `{id}` is an agent URL key/shortname instead of a UUID.

**Access requirements:**

- Requires authentication (`401` when unauthenticated).
- Returns `404` when the agent does not exist or is outside the caller's company access.
- Requires both `agent:read` on the agent and `company_scope:read` on the agent's company (`403` when denied).

**Response:**

```json
{
  "count": 200,
  "capped": true
}
```

`capped` is `true` when more than `cap` visible events matched (`count` is clamped to `cap`).

## Read execution environment identity

Users with organization access can list environments with
`GET /api/companies/{companyId}/environments` or read one with
`GET /api/environments/{environmentId}`. These routes read instance environments.
A plugin environment includes `pluginDriver`, with `pluginKey` and `driverKey`,
so clients can match the agent's `defaultEnvironmentId` to the driver even when
configuration is redacted. This field does not contain driver configuration,
environment variables, or credentials. An agent with no default inherits the
instance default, except for provider-API placement agents
(`adapterType: "paperclip_runner"` with `adapterConfig.provider` set to
`"azure_foundry"` or `"cursor_cloud"`), which execute against remote provider
APIs rather than an agent Computer and do not inherit an environment.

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
  "budgetMonthlyCents": 10000,
  "visibility": "private",
  "accessMembers": [
    { "subjectType": "team", "subjectId": "{teamId}" },
    { "subjectType": "user", "subjectId": "{userId}" }
  ]
}
```

`POST /api/companies/{companyId}/agents`, `POST /api/companies/{companyId}/agent-hires`, and `PATCH /api/agents/{agentId}` accept optional `visibility` (`"open"` | `"private"`) and `accessMembers` (`Array<{ subjectType: "user" | "agent" | "team", subjectId: string }>`).

Requests that modify profile fields (`name`, `role`, `title`, `capabilities`) always enforce profile-change consent, even when combined with other fields in the same request.

Provider-API placement agents (`adapterType: "paperclip_runner"` with `adapterConfig.provider` set to `"azure_foundry"` or `"cursor_cloud"`) always persist `defaultEnvironmentId: null` on create and `PATCH /api/agents/{agentId}`, clearing any requested or previously stored `defaultEnvironmentId`.

## Private Agent Access Members

Private agents (`visibility: "private"`) are visible only to their privacy owner, explicit access members, members of `ownerTeamId`, and members of granted teams. When an agent is created or updated as `"private"`, Paperclip automatically retains the following members so callers cannot lock themselves out:

- The target agent itself (`subjectType: "agent"`)
- The agent's `privacyOwnerUserId` (`subjectType: "user"`)
- The calling board user or calling agent (`subjectType: "user"` or `"agent"`)
- Every responsible/authorizing user for a calling agent (`subjectType: "user"`)

### List Access Members

```
GET /api/agents/{agentId}/access-members
```

Returns the enriched access member list for a readable agent.

### Add Access Member

```
POST /api/agents/{agentId}/access-members
{
  "subjectType": "user" | "agent" | "team",
  "subjectId": "{id}"
}
```

Adds a company user, agent, or active team to the agent's access list. Requires the agent's privacy owner, an authorized manager agent, a team lead of `ownerTeamId`, or a company/instance administrator.

### Replace Visibility and Access Members Atomically

```
PUT /api/agents/{agentId}/access-members
{
  "visibility": "private",
  "accessMembers": [
    { "subjectType": "team", "subjectId": "{teamId}" }
  ]
}
```

Atomically updates `visibility` (when provided) and replaces `accessMembers` in one transaction while preserving the automatically retained self-lockout members when `visibility` is `"private"`.

### Remove Access Member

```
DELETE /api/agents/{agentId}/access-members/{memberId}
```

Removes an access member. Returns `422` when attempting to remove the privacy owner, or when `visibility` is `"private"` and attempting to remove the target agent itself, the calling user or agent, or any responsible user of the calling agent.

## Check Dot setup

```
GET /api/companies/{companyId}/agents/{agentId}/dot-binding
```

While Dot awaits verification, `binding.setupVerification` tells a signed-in operator how to continue. Only `available` permits offering a verification prompt to the pairing operator. Check the same binding ID, generation and value again before copying, and retry any expired test event first. `operator_required` means a different operator paired this Dot. `reconnect` means the pairing operator needs a new authorization, even if `connected` is true or a test event expired. The field is omitted without a qualifying operator, on a changed binding or during an active assignment. An absent value gives no guidance about ownership. The field grants no task access.

When the event subscription has expired, `binding.subscriptionRenewalOperatorId` identifies the signed-in pairing operator if the connection is authorized and idle. Check the same company, agent, operator, binding ID and generation with a fresh read before exposing renewal instructions. The field is omitted in other states. This response grants no permission to use the event subscription.

## Disconnect a Dot Agent

```
DELETE /api/companies/{companyId}/agents/{agentId}/dot-binding?expectedBindingId={bindingId}
```

Requires a signed-in company operator. Pass the optional `expectedBindingId` UUID from the binding returned by `GET /api/companies/{companyId}/agents/{agentId}/dot-binding`. If that binding has changed or been removed, the request returns `409` and preserves the current connection. Fetch the current binding before trying again.

Omit `expectedBindingId` to disconnect the agent's current Dot binding. The route returns `204` on success. Paperclip fences active assignments. External stop remains unconfirmed.

## Update Agent Permissions

```
PATCH /api/agents/{agentId}/permissions
{
  "canCreateAgents": true,
  "canCreateSkills": true,
  "canAssignTasks": true,
  "canManageRecordDatabases": false
}
```

Board callers require company agent-management access. Agent callers must be a company CEO targeting a different agent, must hold `agent_config:update` on that agent, must hold hiring authority when changing `canCreateAgents`, and must hold both `canCreateSkills: true` and an active `skills:create` grant when transitioning `canCreateSkills` from `false` to `true` (otherwise returns `403`).

Permission updates and their corresponding principal grant changes run atomically in a single transaction while holding the agent row lock:

- `canCreateAgents` (required boolean): controls whether the agent can hire or create agents. Setting it to `false` also revokes any explicit `agents:create` grant.
- `canCreateSkills` (optional boolean, default `true`): controls whether the agent can create company skills. Setting it to `false` revokes the `skills:create` grant; transitioning from `false` to `true` restores `skills:create`. Omitting `canCreateSkills` preserves the existing saved value.
- `canAssignTasks` (optional boolean): controls whether the agent can assign tasks. Effective task assignment is `true` for CEOs, agents with `canCreateAgents: true`, or when `canAssignTasks: true`. When effective task assignment is `false`, both `tasks:assign` and `tasks:assign_scope` grants are revoked and `GET /api/agents/{agentId}` reports `access.canAssignTasks: false` (`taskAssignSource: "none"`).
- `canManageRecordDatabases` (optional boolean, default `false`): only human board users can grant or change `canManageRecordDatabases` (agent callers, including CEOs, receive `403` across agent create, hire, import, and permissions update endpoints). Demoting an agent from standard trust to `low_trust_review` unconditionally resets `canManageRecordDatabases` to `false`. When enabled for a low-trust agent, it allows creating new `restricted` Record Databases (never `company_open`, never owned by teams containing standard-trust agents, and never inside explicitly configured `company_open` or standard-trust-accessible namespaces; unconfigured folders without an explicit namespace policy remain allowed for private `restricted` databases) and editing schemas on `restricted` databases where the agent holds `manage_schema` and no standard-trust agents have access.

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
- Cursor Cloud agents, Microsoft Foundry (`azure_foundry`) agents, and instances in Kubernetes execution mode, are not
  checked: their runs do not use the agent's environment.

`GET /api/adapters?companyId={companyId}&environmentId={environmentId}`
reports the list on the `paperclip_runner` entry as `supportedAdapters`, and
adapters outside it as having no supported runners.

The same entry reports `warmAdapters`: the harnesses this environment can keep
warm between runs, with the names that `supportedAdapters` uses. A new run of any
other harness uses one turn at a time, whatever lifecycle the agent has saved.

- `claude_local` and `codex_local` are in the list when the driver supports warm
  tasks. The driver adds others with `warmAdapters` in its own declaration.
- An empty list means that the driver supports no warm tasks, so every harness
  uses one turn at a time.
- The field is absent when the environment does not run Paperclip Runner tasks
  through a plugin. The agent's saved lifecycle then applies as usual.

### OpenAI Dot workspace access

OpenAI Dot (`adapterType: "paperclip_runner"`, `adapterConfig.provider: "openai_dot"`)
supports `adapterConfig.dotWorkspaceAccess: true` only on local non-sandbox
environments. Create, hire, update, and configuration rollback check
`dotWorkspaceAccess` against the agent's target environment (the agent's
`defaultEnvironmentId`, or the instance default when it has none, as well as
managed-only and Kubernetes execution policies):

- Enabling `dotWorkspaceAccess: true` on a managed-only instance, a
  Kubernetes-forced instance, or a non-local environment (`sandbox`, `ssh`,
  or `plugin`) fails with `422` and `details.code` set to `dot_workspace`.
- Local non-sandbox Dot agents keep `dotWorkspaceAccess: true` support.

### Microsoft Foundry experimental gate

Creating an agent with `adapterType: "paperclip_runner"` and
`adapterConfig.provider: "azure_foundry"` (or switching an existing agent to
`provider: "azure_foundry"`) requires `enableAzureFoundry: true` in instance
experimental settings (`enableAzureFoundry` defaults to `false`). When disabled,
create, hire, import, and provider-switch requests fail with `422` and
`details.code` set to `paperclip_runner_azure_foundry_disabled`. Existing
`azure_foundry` agents can still be edited without changing their provider.

### Single-agent starter inference limit

An AI provider plugin whose manifest declares both
`aiProvider.managedHarness.hideFromProviderPicker: true` and
`aiProvider.managedHarness.onboardingAutoAssign: true` is limited to one
non-terminated agent per company:

- Binding a second non-terminated agent in the same company to a connection
  from that starter plugin through `POST /api/companies/{companyId}/agents`,
  `POST /api/companies/{companyId}/agent-hires`, `PATCH /api/agents/{agentId}`,
  configuration rollback, or pending-approval hire activation fails with `422`
  and `details.code` set to `ai_connection_single_agent_limit`.
- Re-saving the same agent that already holds the starter connection, or
  binding an agent after the previous starter agent is terminated, is allowed.
- Adding a single-agent starter connection to an AI connection pool or binding
  an agent to a pool that contains one also fails with `422` and
  `details.code` set to `ai_connection_single_agent_limit`.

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

## Let an agent configure host commands on any agent

```
PATCH /api/agents/{agentId}/permissions
{
  "canCreateAgents": false,
  "canAssignTasks": true,
  "canConfigureAgentHostCommands": true
}
```

`canConfigureAgentHostCommands` is optional. `true` saves the agent's `agents:configure_host_commands` grant without a scope and `false` removes it. Only an instance admin can send it. Any other caller, including an agent, gets `403`. The agent's `access` object reports `canConfigureAgentHostCommands: true` only while the grant works.

By default an agent gets `403` from `PATCH /api/agents/{agentId}` when it sets host-command settings: the local adapter keys `command`, `agentCommand`, `acpAgentCommand`, `hermesCommand`, `args`, `extraArgs`, `cwd`, `env` and `filesystemSandboxCommand`, and the `workspaceStrategy` commands in `adapterConfig`. An agent may set them on any agent in its own company only when all of these are true:

- The agent has an `agents:configure_host_commands` grant in its own company, saved without a scope. No role or default grant set includes it.
- The user who saved the grant is still an instance admin. On Paperclip Cloud this is the workspace owner's current instance-admin access, read from Cloud.
- The agent uses a standard key. `skill_test` and `task_bridge` keys get `403`.
- If the run or key has a responsible user, that user is an instance admin.

An agent also needs the grant when `PATCH /api/agents/{agentId}` would move an agent onto the Paperclip host from a `sandbox`, `plugin` or `ssh` environment, a provider API such as Cursor Cloud, Claude Managed or AgentCore, an adapter that starts no host process, or an external bridge (Dot, Grok Bot or Muse; Dot with workspace access follows its environment), whether the change is to `defaultEnvironmentId` or to the adapter. An agent with no environment uses the instance default environment, and with neither, or with a `local` one, it runs on the host. The server checks the agent as it will be saved. This check does not apply when the instance forces a sandbox (Cloud, `enableManagedSandboxOnly` or Kubernetes execution), because no agent then runs on the host. This applies to the agent itself and to any other agent. Without the grant it gets `403`. Other changes need only `agents:configure`.

On `PATCH /api/agents/{agentId}` the grant also counts in place of `agents:configure`, so the agent can update any agent in its company. Other routes that need `agents:configure` still need it.

The grant also lets the agent save a company skill file with `PATCH /api/companies/{companyId}/skills/{skillId}/files` when the company skill policy denies the edit by default. It counts like `skills:create` there. An explicit deny rule in the skill policy still wins. Other skill routes do not use it.

The grant does not let an agent change `homeMode`, external pairing keys, the budget, the status (pause, resume, terminate), permissions or an external instructions bundle, and it does not let an agent configure a `process` adapter. Create, hire and rollback routes do not use it. Only this switch saves `agents:configure_host_commands`: company imports and invite defaults drop it, and `PATCH /api/companies/{companyId}/members/{memberId}/permissions`, `PATCH /api/agents/{agentId}/permission-grants` and the plugin grants API refuse it with `400`. Saving a principal's other grants through those writers keeps a saved `agents:configure_host_commands` grant and the admin who saved it.

## Let an agent press Retry on tasks

```
PATCH /api/agents/{agentId}/permissions
{
  "canCreateAgents": false,
  "canAssignTasks": true,
  "canRetryTasks": true
}
```

`canRetryTasks` is optional. `true` saves the agent's `tasks:retry` grant without a scope, clearing any saved scope, with you as the user who granted it, and `false` removes it. Only an instance admin can send it. Any other caller, including an agent, gets `403`. Leaving it out does not change the grant. The agent's `access` object reports `canRetryTasks: true` only while the grant works: it has no scope and the user who saved it is still an active member of the company. The agent's Retry runs as that user; see `POST /api/issues/{issueId}/retry`.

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

Permanently deactivates the agent. **Irreversible.**

## Create API Key

```
POST /api/agents/{agentId}/keys
```

Returns a long-lived API key for the agent. Store it securely — the full value is only shown once.

## Pre-warm Agent

```
POST /api/agents/{agentId}/prewarm
```

Asynchronously warms the caller's agent-scoped runtime snapshot (`WarmTurnPrepareCache`) and wakes or probes a retained reusable plugin environment lease before the user submits their first message or task. Pre-warming is read-only: it does not create issues, heartbeat runs, billing rows, connection intents, or live AI credentials.

**Access requirements:**

- Requires authentication (`401` when unauthenticated).
- Requires a board actor (`403` for agent actors) with company access (`404` for unknown or foreign-company agents) and `agent:wake` permission on the target agent (`403` when denied).

**Request body (JSON, optional fields):**

```json
{
  "source": "composer",
  "mode": "full",
  "previousAgentId": "00000000-0000-4000-8000-000000000001",
  "projectId": "00000000-0000-4000-8000-000000000002",
  "issueId": "00000000-0000-4000-8000-000000000003",
  "mentionedSkillKeys": ["company/deploy-checklist"]
}
```

- `source` (`"composer" | "onboarding"`, optional, default `"composer"`): Selects the matching default new-issue snapshot scope (`manual` vs `onboarding_first_task`).
- `mode` (`"memory_only" | "full"`, optional, default `"full"`): `"memory_only"` warms only the in-memory runtime snapshot and mentioned skill assets with zero plugin/standby environment allocation; `"full"` also resumes a matching retained lease (when `issueId` is supplied) or pre-acquires a user+agent-scoped standby plugin lease for a brand-new task when opted in via `PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED=true` (default `false`). Upgrading `"memory_only"` to `"full"` within the 60-second debounce window starts `"full"` immediately, while sending `"memory_only"` after `"full"` for the same scope is debounced.
- `previousAgentId` (UUID, optional): Cancels any in-flight pre-warm for the previously selected agent for the same `(companyId, userId)` immediately, even when the new target agent is skipped as non-invokable.
- `projectId` (UUID or `null`, optional): Scopes the pre-warmed runtime snapshot and plugin task describe cache to the specified project. Returns `404` if the project does not exist in the agent's company.
- `issueId` (UUID or `null`, optional): When targeting an existing chat or task, allows `"full"` pre-warming to wake a retained reusable plugin lease belonging to that exact issue. When omitted or `null` (brand-new task pre-warm), unrelated retained leases from prior issues are never woken; a claimable standby lease is acquired when opted in via `PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED=true`, and otherwise the plugin driver is probed. Returns `404` if the issue does not exist in the agent's company or is not readable by the caller.
- `mentionedSkillKeys` (string array, optional, max 20 keys, max 160 chars each): Pre-materializes the referenced company skill bundles into the server skill asset cache (strictly read-only on DB issue/run state). Changing `projectId` or the sorted set of `mentionedSkillKeys` cancels any stale in-flight pre-warm for the same agent and triggers a new pre-warm for the updated scope.
- Unknown properties or invalid values return `400`.

**Response (`202 Accepted`):**

- `{ "status": "started", "agentId": "...", "reason": "restarting_after_cancel"?, "cancelledPreviousAgentId": "..." | null, "evictedAgentId": "..." | null }` — Pre-warming started asynchronously (or coalesced to restart once a cancelled run for the same agent settles).
- `{ "status": "debounced", "agentId": "...", "reason": "debounced" | "in_flight", "cancelledPreviousAgentId": "..." | null }` — A pre-warm for the same `(companyId, userId, agentId)` ran within the 60-second debounce window (not reset by cancellation) or is currently in flight.
- `{ "status": "skipped", "agentId": "...", "reason": "agent_not_invokable" | "concurrency_limit" | "rate_limited", "cancelledPreviousAgentId": "..." | null }` — Target agent is `paused`, `terminated`, or `pending_approval`, or the caller exceeded the concurrency cap (2 per user) or sliding-window start limit (10 per 60 seconds; default standby idle TTL 90 seconds, configurable via `PAPERCLIP_PREWARM_STANDBY_TTL_MS`).

## Pre-warm Standby Stats

```
GET /api/companies/{companyId}/prewarm-stats
```

Returns process-local standby plugin lease counters, live active count, hit rate, claimed/wasted standby seconds, and active standby guardrail configuration for the requested company. Counters accumulate per server process since startup and reset on process restart (use OpenTelemetry spans `prewarm.standby.acquired`, `prewarm.standby.claimed`, and `prewarm.standby.released` for durable cross-process history).

**Access requirements:**

- Requires authentication (`401` when unauthenticated).
- Requires a board actor (`403` for agent actors) with access to `{companyId}` (`403` when denied).
- `processActiveStandbyCount` is included only for instance admins; company-scoped board users see only their own company's counts.

**Response (`200 OK`):**

```json
{
  "companyId": "00000000-0000-4000-8000-000000000001",
  "activeStandbyCount": 1,
  "standbyAcquired": 12,
  "standbyClaimed": 9,
  "standbyExpired": 2,
  "standbyCancelled": 1,
  "standbyEvicted": 0,
  "standbyPersistFailed": 0,
  "standbyReplaced": 0,
  "standbyShutdown": 0,
  "hitRate": 0.75,
  "claimedStandbySeconds": 38.4,
  "wastedStandbySeconds": 182.0,
  "totalStandbySeconds": 220.4,
  "config": {
    "standbyEnabled": false,
    "standbyTtlMs": 90000,
    "maxPerUser": 2,
    "maxTotal": 128
  }
}
```

## Invoke Heartbeat / Wake Agent

```
POST /api/agents/{agentId}/wakeup
POST /api/agents/{agentId}/heartbeat/invoke
```

Manually triggers a wakeup or heartbeat for the agent.

- Both endpoints return `202` with the created run when a run is admitted, or `202` with a skipped response when the wake is skipped.
- `paperclip_runner` agents require task scope (`issueId`, `taskId`, or `taskKey`). A taskless wake (including a payload containing only `commentId` or an empty body) does not create a run; it records a skipped wakeup receipt with reason `heartbeat.task_required`.
- When a taskless wake is skipped for that reason, `POST /api/agents/{agentId}/wakeup` returns `202` with `{ status: "skipped", reason: "task_required", message, issueId: null, executionRunId: null, executionAgentId: null, executionAgentName: null }`. The legacy `POST /api/agents/{agentId}/heartbeat/invoke` endpoint returns `202` with `{ status: "skipped" }`.

## Personal Muse pairing

`GET /api/companies/{companyId}/agents/{agentId}/muse-binding` reads connection
status. The standard POST to that path issues a single-use v10 setup prompt.
Only a signed-in owner on a server explicitly configured for a
[self-hosted v11 installation](../../doc/muse-personal-agent.md#self-hosted-board-installation)
can use the optional fresh setup review. The board verifies the release and
submits the current review with explicit confirmation. The response contains
the private prompt. Do not persist it or retry automatically.

## Offer a queued task to Muse

```
GET /api/companies/{companyId}/agents/{agentId}/muse-binding/pickup?issueId={issueId}&runId={runId}
POST /api/companies/{companyId}/agents/{agentId}/muse-binding/pickup
```

Requires a signed-in board or tenant session for the company owner who connected Muse. Support sessions and API keys cannot use these routes. The owner needs configuration, wake and task access. This recovery option is limited to a verified v11 agent with overdue detector checks and one unclaimed assignment wake for the selected Todo.

The GET returns `{ selection: null }` when the task is ineligible. Otherwise it returns `taskTitle`, `taskIdentifier` and a `selection` containing the task, run, binding, generation, revision and update timestamps. After explicit confirmation, POST the fields of that selection together with `confirm: true` in one object.

A `submitted` receipt identifies the existing `runId`. Runner must still offer the task and Muse must accept separately. The same confirmed selection can retrieve the receipt while access remains valid. On a conflict or an interrupted response, check the original run before requesting another offer. This action cannot restore detector health or clear a Stop review.

## Review interrupted Muse reads

```
GET /api/companies/{companyId}/agents/{agentId}/muse-binding
POST /api/companies/{companyId}/agents/{agentId}/muse-binding/reconcile-reads
```

Only an active company owner with permission to configure and wake the agent can review interrupted reads. Use a signed-in board or tenant session. Support sessions, API keys and worker credentials cannot confirm a review.

The GET response includes `readReview` only when the stopped worker reported quiescence and an operator separately attested to that same Stop. The assignment must be fenced on a failed, cancelled or timed out run. All remaining operations must be verified pending `read_document` or `read_current_wake_comments` requests. The limit is 32 reads per review.

Check `binding.stop.boundary`, the original run and the counts in `readReview.documentReads` and `readReview.wakeCommentReads`. Cancel unwanted queued work before continuing. Send these four fields together only after explicit confirmation.

| POST field | Value |
| --- | --- |
| `boundary` | The complete `binding.stop.boundary` from the GET response |
| `expectedRevision` | `binding.stop.bindingRevision`, which can belong to an earlier connection |
| `reviewId` | The opaque `readReview.reviewId` from the same response |
| `confirm` | `true` |

HTTP 204 means Paperclip logged the decision and closed this hold. Eligible queued work can start. Results remain unknown unless Runner supplies them. Paperclip never resends the reads. HTTP 403 means the session or permissions do not allow the action. On HTTP 409 or an interrupted response, repeat the GET and inspect the current state. Do not retry the POST automatically.

## List Runs

```
GET /api/companies/{companyId}/heartbeat-runs?agentId={agentId}&summary=true
```

Returns recent runs, newest first. Omit `agentId` for company-wide results. When you send `agentId`, it must be exactly one agent UUID, with no surrounding whitespace. A shortname, a truncated or empty ID, or a repeated `agentId` parameter returns `400` with `Agent ID filter must be an agent UUID`. A readable run dispatched by a routine includes `triggeredByRoutine: true`, even when its `invocationSource` is `assignment`. The list omits this flag for other runs and for redacted rows.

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

Returns selectable models (`{ id, label, access? }`) for an adapter type.

- For `codex_local`, models are merged with OpenAI discovery when available.
- For `opencode_local`, models are discovered from `opencode models` and returned in `provider/model` format.
- `opencode_local` does not return static fallback models; if discovery is unavailable, this list can be empty.
- For `paperclip_runner` and `opencode_local`, pass `?provider=boundless` or `?provider=openrouter` to fetch the public Boundless or OpenRouter catalog. Pass `&refresh=1` (or `true` / `yes`) to bypass the in-memory catalog cache.
- Boundless catalog entries include optional `access` metadata (for example `"apply"` on models that require approval) when provided by the upstream catalog, and omit `access` otherwise.

## Config Revisions

```
GET /api/agents/{agentId}/config-revisions
POST /api/agents/{agentId}/config-revisions/{revisionId}/rollback
```

View and roll back agent configuration changes.

### Read, preview, or download an instruction file

```
GET /api/agents/{id}/instructions-bundle/file?path={relativePath}
GET /api/agents/{id}/instructions-bundle/file?path={relativePath}&raw=true
GET /api/agents/{id}/instructions-bundle/file?path={relativePath}&download=true
```

Returns JSON file metadata and UTF-8 content by default (or empty `content` with
`binary: true` for binary files and files larger than 1 MiB).

For **managed** bundles (`instructionsBundleMode: "managed"`):

- `raw=true` streams raw file bytes inline (`Content-Disposition: inline`,
  RFC 5987 encoded for non-ASCII filenames) with `X-Content-Type-Options: nosniff`
  and `Cache-Control: private, no-store` by default (or `private, max-age=60`
  when versioned with `v={contentHash}`) for supported media types:
  `.png`, `.jpg`/`.jpeg`, `.gif`, `.webp`, `.avif`, `.bmp`, `.ico`, `.svg`
  (additionally served with `Content-Security-Policy: default-src 'none'; sandbox`),
  `.mp4`, `.webm`, `.mp3`, `.wav`, `.ogg`, and `.pdf`.
- Any other file extension requested with `raw=true` falls back to
  `application/octet-stream` with `Content-Disposition: attachment`.
- `download=true` takes precedence over `raw=true` and always serves
  `application/octet-stream` with `Content-Disposition: attachment`.
- For **external** bundles, `raw=true` and `download=true` are not streamed and
  the endpoint returns the standard JSON file detail.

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

## Agent Skills Sync

```
POST /api/agents/{id}/skills/sync
```

Updates the desired skills pinned to an agent (`mode`: `"replace"` or `"add"`).

For `paperclip_runner` agents, Paperclip validates the requested selection against verified provider hard limits **before** persisting any changes:

| Provider | Hard limit |
| --- | --- |
| `aws_agentcore` | Max 49 pinned skills (50 total skill sources including instructions) |
| `claude_managed` | Max 499 pinned skills and 32 MiB combined instructions + skills |
| `cursor_cloud` | Max 1,024 files, 1 MiB combined instructions + skills, UTF-8 text files only |

If a request exceeds the configured provider's hard limit, the endpoint rejects the save with HTTP `422` and leaves the agent's saved skill selection unchanged (skills are never silently dropped):

```json
{
  "error": "Too many pinned skills for AWS AgentCore (50 selected; maximum is 49). Unpin skills you don't need always-on — agents can still discover library skills on demand.",
  "code": "agent_skill_limit_exceeded",
  "provider": "aws_agentcore",
  "limit": 49,
  "current": 50
}
```

## Team Catalog Installation

Company-scoped team catalog endpoints enforce centralized authorization, source-policy, board hire-approval, and company skill-policy checks:

```
GET  /api/companies/{companyId}/teams/catalog/installed
POST /api/companies/{companyId}/teams/catalog/{catalogId}/preview
POST /api/companies/{companyId}/teams/catalog/{catalogId}/install
```

Authorization and error responses:

- `GET .../installed` and `POST .../preview` require company access and `company_scope:read`. Restricted agent keys (`low_trust_review`, `skill_test`, `task_bridge`) receive `403`.
- `POST .../install` requires company access and `agents:create`. Viewers, agents without hiring permission, and restricted agent keys receive `403`.
- Agents cannot set relaxed `sourcePolicy` flags (`allowExternalSources`, `allowUnpinnedOptionalSources`, `allowLocalPathSources`) on `preview` or `install` (`403`).
- When a company enables `requireBoardApprovalForNewAgents` and the install would create or update agents, `POST .../install` returns `403` (`code: "board_hire_approval_required"`).
- Every catalog, external, or bundled package skill written by the install (including inline package skills imported alongside agents when `include.skills` is `false`) is evaluated against the company skill policy (`403`, `code: "skill_policy_denied"`).
