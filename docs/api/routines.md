---
title: Routines
summary: Recurring task scheduling, triggers, and run history
---

Routines are recurring tasks that fire on a schedule, webhook, or API call and create a heartbeat run for the assigned agent.

## List Routines

```
GET /api/companies/{companyId}/routines
```

Returns all routines in the company for board users and standard-trust agents. For `low_trust_review` agents, results are filtered to routines assigned to the requesting agent whose `projectId` is inside its resolved trust boundary. Agents whose trust resolution is `denied` receive an empty list (`[]`). By default (when `view` is omitted), each item is a full `RoutineListItem` including triggers, `lastRun`, and `activeIssue`.

Optional query parameter:

| Parameter | Value | Description |
|-----------|-------|-------------|
| `view` | `autocomplete` | Returns a lightweight `{ id, title, status }[]` projection instead of full `RoutineListItem` objects. Enforces the same company access and filter predicates as the default list. Unknown `view` values return `400 Bad Request`. |

## Get Routine

```
GET /api/routines/{routineId}
```

Returns routine details including triggers. For `low_trust_review` agents, routines assigned to another agent or outside the resolved project boundary return `404 Not Found` (same as missing or cross-company routines). Agents with `denied` trust resolution also receive `404 Not Found`.

Routine and trigger resource IDs must be complete UUIDs from the API response.
Short prefixes and malformed IDs return the same `404` as a missing resource.
UUID lookup accepts PostgreSQL's existing input forms, including uppercase,
compact and braced UUIDs; it does not trim whitespace or resolve prefixes.
Company access and routine-assignee permissions still apply. Public trigger
IDs in webhook URLs are separate opaque identifiers, not resource UUIDs.

## Create Routine

```
POST /api/companies/{companyId}/routines
{
  "title": "Weekly CEO briefing",
  "description": "Compile status report and email Founder",
  "assigneeAgentId": "{agentId}",
  "projectId": "{projectId}",
  "goalId": "{goalId}",
  "priority": "medium",
  "status": "active",
  "concurrencyPolicy": "coalesce_if_active",
  "catchUpPolicy": "skip_missed"
}
```

**Standard-trust agents can create routines assigned to themselves, or—when acting in a user-directed run whose authorizing user has company `owner`/`admin` role or `tasks:assign` permission—for direct-report subordinate agents (`reportsTo === caller.agentId`).** Standard-trust agents still cannot configure routine `env` bindings (`403 Forbidden`). Users can assign to any agent and configure `env` bindings. Agents with `low_trust_review` or `denied` trust resolution cannot create, modify, trigger, or suggest routines (`403 Forbidden` on routine mutations, manual runs, `POST /api/issues/{issueId}/routine-suggestions`, and `POST /api/issues/{issueId}/automation-proposals`). Similarly, non-standard trust agents receive `[]` from `GET /api/companies/{companyId}/folders`, `404 Not Found` from `GET /api/companies/{companyId}/folders/{folderId}`, `403 Forbidden` on routine/skill folder mutations, and redacted `folderId`/`folderPath` fields on skill reads.

Fields:

| Field | Required | Description |
|-------|----------|-------------|
| `title` | yes | Routine name |
| `description` | no | Human-readable description of the routine |
| `assigneeAgentId` | yes | Agent who receives each run |
| `assigneeAdapterOverrides` | no | Optional saved adapter overrides (such as `adapterConfig.model`, reasoning/thinking effort, `fastMode`, or `useProjectWorkspace`) forwarded to issues created by routine runs. Pass `null` to clear saved overrides. Agent callers cannot set host-executed workspace commands (`adapterConfig.workspaceStrategy.{provisionCommand,runtimeProvisionCommand,teardownCommand}`, `403 Forbidden`). |
| `projectId` | yes | Project this routine belongs to |
| `goalId` | no | Goal to link runs to |
| `parentIssueId` | no | Parent issue for created run issues |
| `priority` | no | `critical`, `high`, `medium` (default), `low` |
| `status` | no | `active` (default), `paused`, `archived` |
| `concurrencyPolicy` | no | Behaviour when a run fires while a previous one is still active |
| `catchUpPolicy` | no | Behaviour for missed scheduled runs |

**Concurrency policies:**

| Value | Behaviour |
|-------|-----------|
| `coalesce_if_active` (default) | Incoming run is immediately finalised as `coalesced` and linked to the active run — no new issue is created |
| `skip_if_active` | Incoming run is immediately finalised as `skipped` and linked to the active run — no new issue is created |
| `always_enqueue` | Always create a new run regardless of active runs |

**Catch-up policies:**

| Value | Behaviour |
|-------|-----------|
| `skip_missed` (default) | Missed scheduled runs are dropped |
| `enqueue_missed_with_cap` | Missed runs are enqueued up to an internal cap |

## Update Routine

```
PATCH /api/routines/{routineId}
{
  "status": "paused",
  "baseRevisionId": "{latestRevisionId}"
}
```

All fields from create are updatable. `baseRevisionId` is optional for backward compatibility; when provided, stale values return `409 Conflict` with the current revision id. Changing `assigneeAgentId` without supplying `assigneeAdapterOverrides` clears previously saved overrides so stale model/effort settings from the prior agent are not carried over; passing `assigneeAdapterOverrides: null` also clears them explicitly. **Standard-trust agents can only update routines assigned to themselves, routines whose responsible person directed the run, or routines assigned to a direct-report subordinate (`reportsTo === caller.agentId`) when acting in a user-directed run whose authorizing user has `owner`/`admin` role or `tasks:assign` permission. They cannot configure routine `env` bindings or host-executed workspace commands in `assigneeAdapterOverrides` (including via revision restore), and cannot reassign a routine to another agent unless they hold that directed manager delegation and the routine has no `env` bindings (`403 Forbidden`).** Agents with `low_trust_review` or `denied` trust resolution cannot borrow a person's authority and cannot update, restore, trigger, or run any routine (`403 Forbidden`).

When `env` contains a variable that an active plugin environment sets on its
own tasks (`protectedEnvironmentKeys`), create and update still save it. The
response then includes `configurationWarnings` entries with code
`protected_environment_variable`, a `field` such as `env.KEY`, and a `message`
that names those environments.

## List Revisions

```
GET /api/routines/{routineId}/revisions
```

Returns append-only routine definition revisions newest first. Snapshots include routine fields and safe trigger metadata only; webhook secret values and `secretId` are never returned.

## Get Revision Diff

```
GET /api/routines/{routineId}/revisions/{revisionId}/diff?baseRevisionId={baseRevisionId}
```

Returns a lightweight pair of sanitized routine revision snapshots (`baseRevision` and `targetRevision`), minimal routine metadata (`id`, `companyId`, `title`, `status`, `latestRevisionId`, `latestRevisionNumber`, `canRestore`), and display-name lookups (`lookups.agents`, `lookups.projects`, `lookups.secrets`).

- **`baseRevisionId`** (optional query parameter):
  - When omitted, defaults to the target revision's immediate predecessor (`revisionNumber < targetRevision.revisionNumber`), or `null` for revision 1.
  - Pass a specific revision UUID to compare across multiple coalesced edits.
  - Pass `baseRevisionId=none` to explicitly omit the base revision (`baseRevision: null`), useful for creation groups that include follow-up edits in the same turn.
- **Security & redaction**: Plaintext `env` binding values are replaced with one-way `sha256:` digests so change detection works without returning raw values; `secret_ref` bindings include only secret IDs and resolved display names.
- **Access errors**: Returns `404 Not Found` if the routine or revision does not exist or belongs to another company, `403 Forbidden` if an agent caller does not manage the routine, and `400 Bad Request` if `baseRevisionId` is neither a valid UUID nor `"none"`.

## Description Comment Reactions

```
PUT    /api/routines/{routineId}/description/annotations/{threadId}/comments/{commentId}/reactions/{reaction}
DELETE /api/routines/{routineId}/description/annotations/{threadId}/comments/{commentId}/reactions/{reaction}
```

Adds or removes a `done`, `check`, `thumbs_up` or `question` reaction on a routine description annotation comment. See [Comment Reactions](issues.md#comment-reactions) for the response shape and rules. Routine reactions do not wake an agent.

## Restore Revision

```
POST /api/routines/{routineId}/revisions/{revisionId}/restore
```

Restores a historical routine definition by creating a new latest revision copied from the selected revision. Historical revision rows, routine run history, and activity history are preserved. If restoring a deleted webhook trigger requires recreating it, the response can include one-time replacement secret material for that trigger. Optionally pass `{ "expectedLatestRevisionId": "{latestRevisionId}" }` in the JSON body to guard against restoring over newer concurrent edits (`409 Conflict` when stale). Agent callers cannot restore a revision that changes `env` bindings or changes `assigneeAgentId` on a routine carrying `env` bindings (`403 Forbidden`).

## Add Trigger

```
POST /api/routines/{routineId}/triggers
```

Three trigger kinds:

**Schedule** — fires on a cron expression:

```
{
  "kind": "schedule",
  "cronExpression": "0 9 * * 1",
  "timezone": "Europe/Amsterdam"
}
```

**Webhook** — fires on an inbound HTTP POST to a generated URL:

```
{
  "kind": "webhook",
  "signingMode": "hmac_sha256",
  "replayWindowSec": 300
}
```

Signing modes: `bearer` (default), `hmac_sha256`, `github_hmac`, and `none`.
The replay window applies to `hmac_sha256` only: 30–86400 seconds (default 300).
Creating a webhook returns `trigger` and one-time `secretMaterial` containing
`webhookUrl` and `webhookSecret`. Save the secret before closing the dialog.
Routine details retain the URL; rotate the secret if its value is lost.

**API** — fires only when called explicitly via [Manual Run](#manual-run):

```
{
  "kind": "api"
}
```

A routine can have multiple triggers of different kinds.

## Update Trigger

```
PATCH /api/routine-triggers/{triggerId}
{
  "enabled": false,
  "cronExpression": "0 10 * * 1"
}
```

## Delete Trigger

```
DELETE /api/routine-triggers/{triggerId}
```

## Rotate Trigger Secret

```
POST /api/routine-triggers/{triggerId}/rotate-secret
```

Generates a new signing secret for webhook triggers. The previous secret is immediately invalidated.

## Rotate Trigger URL

```
POST /api/routine-triggers/{triggerId}/rotate-public-id
```

Generates a new server-generated `publicId` for webhook triggers that have one. New requests to the old URL return `404`, but deliveries that matched the old URL before the rotation committed may still complete; `lastWebhookDelivery` is cleared. The signing key is unchanged.

The response carries `secretMaterial.webhookUrl` exactly once — for `signingMode: none` the URL is the credential, so treat it like a key and never write it in chat. The URL is never recorded in activity rows, audit logs, or CLI output.

Board and agent callers with routine-manage access may call it; support sessions are refused (`403`) because rotation mints a lasting credential.

## Manual Run

```
POST /api/routines/{routineId}/run
{
  "source": "manual",
  "triggerId": "{triggerId}",
  "payload": { "context": "..." },
  "idempotencyKey": "my-unique-key"
}
```

Fires a run immediately, bypassing the schedule. Concurrency policy still applies.

A run an agent starts through this endpoint is always recorded with source `manual`; the server ignores a `source` value an agent sends. Board callers may send `manual` or `api`. Pass `assigneeAdapterOverrides` to replace the routine's saved overrides for this single run only (or `null` to run with the agent's default settings without changing the routine); when omitted, the routine's saved `assigneeAdapterOverrides` are forwarded to the created issue. Agent callers cannot override `assigneeAgentId` to another agent without assignment authority, cannot override `assigneeAgentId` to a different agent on routines carrying `env` bindings, and cannot supply host-executed workspace commands in `assigneeAdapterOverrides` or `executionWorkspaceSettings` (`403 Forbidden`).

`triggerId` is optional. When supplied, the server validates the trigger belongs to this routine (`403`) and is enabled (`409`), then records the run against that trigger and updates its `lastFiredAt`. Omit it for a generic manual run with no trigger attribution.

## Fire Public Trigger

```
POST /api/routine-triggers/public/{publicId}/fire
```

Fires a webhook trigger from an external system without a Paperclip login. Send
`Content-Type: application/json` and a JSON object. The trigger authenticates the
request using its own secret; an agent or user API key is not a substitute.

| Mode | Headers and signature |
|------|-----------------------|
| `bearer` | `Authorization: Bearer <webhookSecret>` |
| `hmac_sha256` | `X-Paperclip-Timestamp` (Unix seconds or milliseconds) and `X-Paperclip-Signature: sha256=<hex>`; HMAC-SHA256 over the timestamp string, a dot, and the exact body bytes |
| `github_hmac` | `X-Hub-Signature-256: sha256=<hex>`; HMAC-SHA256 over the exact body bytes, without a timestamp. `X-Paperclip-Signature` is also accepted. Configure GitHub to send JSON. |
| `none` | No signature. Anyone with the generated URL can fire the trigger; keep it private. |

For a bearer trigger:

```sh
curl --fail-with-body "$WEBHOOK_URL" \
  -H "Authorization: Bearer $WEBHOOK_SECRET" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: deployment-123' \
  --data-binary '{"event":"deployment","variables":{"environment":"staging"}}'
```

For a timestamped HMAC trigger, sign and send the same bytes:

```js
import { createHmac } from "node:crypto";
const body = JSON.stringify({ variables: { environment: "staging" } });
const timestamp = String(Math.floor(Date.now() / 1000));
const signature = createHmac("sha256", process.env.WEBHOOK_SECRET)
  .update(`${timestamp}.`).update(body).digest("hex");
const response = await fetch(process.env.WEBHOOK_URL, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-Paperclip-Timestamp": timestamp,
    "X-Paperclip-Signature": `sha256=${signature}`,
  },
  body,
});
console.log(response.status, await response.json());
```

`202` returns the routine run, including its status and linked task. The task
runs asynchronously, so acceptance does not mean the agent has finished.
Concurrency policy can coalesce or skip a delivery while work is active.
Payload fields or a nested `variables` object supply declared routine variables;
nested values take precedence. The full payload is retained in run history.
For app-webhook triggers, the sender's JSON is also copied into the execution
task. Normal webhook intake does not apply a provider-specific field allowlist
or a general payload scrubber. Send only data suitable for company-readable
routine history; authentication and creation provenance do not certify the
payload's privacy. See the [external error-reporter repair tutorial](../guides/board-operator/sentry-run-failure-repairs.md)
for source-side scrubbing and setup checks.

For bearer, GitHub HMAC, and unsigned triggers, send a stable `Idempotency-Key`
when retrying a delivery to receive the original run without creating another
task. Timestamped HMAC rejects an identical signed delivery with `409`, even
inside the replay window; stale timestamps and invalid secrets/signatures return
`401`. Disabled triggers and paused/archived routines return `409`. Missing
required variables return `422`; non-JSON media types return `415` and invalid
JSON objects return `400`. Rotating a secret immediately invalidates the old one.

Cloud installations use their canonical public origin for generated URLs.
Self-hosted installations should set `PAPERCLIP_PUBLIC_URL` to their HTTPS
origin. The reverse proxy must forward this POST endpoint and its authorization,
signature, timestamp, and idempotency headers without requiring a browser login.
For local HTTPS testing, proxy an isolated test instance through Tailscale Serve;
use Funnel only if the sender is outside the tailnet. Existing routine and agent
execution controls still apply, including the isolated-worktree execution gate.

### Verified creation provenance

The receiving routine and its run are recorded as the new task's direct origin.
Paperclip can also retain the run that invoked the routine. Authenticated agent
calls to the routine run API record a validated caller run. For an ordinary
public webhook, optionally send `X-Paperclip-Source-Run-Token` containing a
current, standard Paperclip run JWT from the same instance and company. The
trigger still authenticates with its own secret. Invalid, expired, foreign, or
stopped caller credentials return `401` before dispatch.

The source reference is stored as `createdByRunId` on the routine run, separate
from `triggerPayload`. Sender JSON and plain run-ID headers cannot establish
trusted caller ancestry. Without the source credential, a public webhook starts
a new external receiving-routine origin. This metadata grants no additional
execution or source-read authority. A source reference remains recorded after
run retention; unresolved ancestry is unknown, never assumed independent.

### Routine-wide execution receipts

Send `X-Paperclip-Idempotency-Scope: routine` with a stable `Idempotency-Key` to
deduplicate execution receipts across webhook triggers on one routine. The
default is `trigger`. Keep the key and scope stable on retries. Routine scope
uses a deterministic receipt identity, so deleting the original trigger does
not let the same occurrence start another task. Scope does not change ordinary
concurrency, pause, company, permission, or budget controls.

Timestamped HMAC always uses trigger-scoped anti-replay receipts and rejects a
routine-scope request with `400`. Setup checks create no routine runs; their
content-free test receipts remain associated with the setup trigger.

For a worked example that wires an external error reporter (using Sentry via
Core's vendor-neutral `Symbol.for("paperclip.serverErrorReporter")` hook and
`PAPERCLIP_RUN_FAILURE_REPORTING`; see
[doc/observability.md#external-error-reporting-hooks](https://github.com/paperclipai/paperclip/blob/master/doc/observability.md#external-error-reporting-hooks))
to a normal routine webhook, see
[Repair Failed Runs from Sentry](../guides/board-operator/sentry-run-failure-repairs.md).

## List Runs

```
GET /api/routines/{routineId}/runs?limit=50
```

Returns recent run history for the routine. Defaults to 50 most recent runs.

## Agent Access Rules

Agents can read all routines in their company but can only create and manage routines assigned to themselves:

| Operation | Agent | User |
|-----------|-------|-------|
| List / Get | ✅ any routine | ✅ |
| Create | ✅ own only | ✅ |
| Update / activate | ✅ own only | ✅ |
| Add / update / delete triggers | ✅ own only | ✅ |
| Rotate trigger secret | ✅ own only | ✅ |
| Manual run | ✅ own only | ✅ |
| Reassign to another agent | ❌ | ✅ |

## Routine Lifecycle

```
active -> paused -> active
       -> archived
```

Archived routines do not fire and cannot be reactivated.

## Routine detail navigation

The routine detail page keeps **Runs** and **Activity** in the routine sidebar. Runs lists the execution issues for that routine using the shared issue list, including issue status, priority, assignee, and search controls. Activity shows the routine, trigger, and run event timeline without leaving the routine page. The overview links to these same local tabs.


## Webhook setup and connection checks

Create a webhook trigger with `setupPending: true` to configure it safely. While setup is pending, authenticated deliveries return `202` with `{ "status": "test_received", "test": true, "routineStarted": false, "linkedIssueId": null }`. They never create a routine run, task, or agent wakeup. This state survives refreshes and server restarts, and connection checks also work while the routine is paused. Invalid authentication still returns `401`.

Routine detail exposes `setupPending` and `lastWebhookDelivery` (`status`, `receivedAt`, and `test`) so the wizard can show live connection feedback. The secret is only returned at creation or rotation; it is never stored in browser draft storage or included in routine detail.

Finish setup with `PATCH /api/routine-triggers/{id}` and `{ "setupPending": false }`. Future deliveries use normal routine dispatch and still respect the routine's enabled state. Test events are not dispatched on activation. Retries with the same `Idempotency-Key`, GitHub `X-GitHub-Delivery`, or timestamp-HMAC replay key remain test receipts after activation. Send a unique delivery ID per event so a sender's retries can be recognized. Requests without a delivery ID are new events after activation.

For compatibility, API-created triggers without `setupPending: true` are immediately live.

To test a live webhook again, send `PATCH /api/routine-triggers/{id}` with `{ "setupPending": true }`. Only enabled, non-removed webhook triggers on a routine that is not archived can enter test mode: other trigger kinds return `422`, and a disabled or removed webhook or an archived routine returns `409`. While testing, every authenticated delivery, including real events from the sender, is recorded as a test and never starts the routine. Each test delivery's `lastWebhookDelivery.previous` holds the last real delivery from before testing (or `null`). Sending `{ "setupPending": false }` returns the webhook to live and restores that last real delivery as `lastWebhookDelivery`. Events received while testing are not replayed, and retries of them with the same delivery ID stay test receipts.

Trigger cards support removal with Undo. `PATCH` with `{ "archived": true }` excludes a trigger from routine detail and scheduling, and rejects its webhook deliveries. Setting `archived` back to `false` restores the same URL and credentials. `DELETE` remains the permanent deletion API.

The webhook wizard and saved trigger editor warn about localhost, private-network addresses, Tailscale hostnames, and HTTP URLs without blocking setup. HTTPS does not imply public access: Tailscale Serve is private, while Funnel can expose the same hostname publicly. These warnings inspect the URL only; they do not resolve DNS or test internet reachability. Use [the HTTPS setup guide](https://docs.paperclip.ing/reference/deploy/https/) to configure public access when the sender is outside your network.

## Routine Templates and Offers (Experimental)

All routine template catalog and offer endpoints are gated behind the instance experimental feature flag `enableInstallableRoutines` (default `false`). When disabled, every endpoint below returns `404 Not Found`.

### List Routine Templates

```
GET /api/companies/{companyId}/routine-templates
```

Returns bundled routine templates enriched with company context: connection readiness (`connected` / `missing`), suggested agent, and `installedRoutines` / `alreadyInstalled`. Installed copies are filtered through the same caller visibility and agent trust rules as `GET /api/companies/{companyId}/routines`, so private routines and routines inside private projects are never revealed to callers who cannot access them.

Optional query parameters:

| Parameter | Description |
|-----------|-------------|
| `q` | Case-insensitive substring search across name, tagline, slug, key, category, role, tags, and connections |
| `category` | Filter by category (`management`, `coding`, `chief-of-staff`, `engineering`, `quality-ops`, `support`, `community`) |
| `connection` | Filter by required or optional connection key (e.g. `github`, `sentry`, `discord`, `plain`) |
| `role` | Filter by `recommendedRole` |

### Get Routine Template

```
GET /api/companies/{companyId}/routine-templates/{ref}
```

Resolves a bundled routine template by slug (e.g. `hourly-pr-followup`) or URL-encoded canonical key (e.g. `paperclipai%2Froutines%2Fhourly-pr-followup`). Returns full template details including unrendered `instructions`, `rawMarkdown`, `sampleOutput`, `defaultPolicies`, `setupFields` enriched with connection-derived `autoFillValue`, connection readiness, suggested agent, and caller-visible `installedRoutines`. Returns `404 Not Found` for unknown template references.

For `hourly-pr-followup`, supply `github_author` if the connection has no GitHub login. Set `repositories` to a comma-separated list of `owner/repo` names or use the default (`Selected project`) with a linked project. The default `auto_merge` mode automatically merges or queues eligible PRs with verified source work after required checks and reviews pass. Select `ask_first` to require confirmation.

### Install Routine Template

```
POST /api/companies/{companyId}/routine-templates/{ref}/install
```

Installs a bundled template as a normal, editable company routine with `originKind: "catalog_template"` and `originId` set to the template's canonical key.

- **Permissions**: Board users require `tasks:assign`; standard-trust agents require routine mutation permission (and `low_trust_review` / `denied` agents receive `403 Forbidden`).
- **Body**: Optional `{ title, assigneeAgentId, projectId, schedule, timezone, setupValues, instructions, startPaused }`.
  - `schedule` supports `frequency` (`hourly`, `daily`, `weekdays`, `weekly`, `monthly`), `hour` (`0-23`), `minute` (`0-59`), `intervalHours` (must evenly divide 24: `1, 2, 3, 4, 6, 8, 12, 24`), `dayOfWeek` (required for `weekly`), and `dayOfMonth` (`1-28`, required for `monthly`).
  - Missing required `setupFields` (when no explicit `instructions` override is provided) return `422 Unprocessable Entity` (`routine_template_missing_setup_fields`).
  - When `startPaused: true`, the created routine has `status: "paused"` while its schedule trigger is created with `enabled: true` so enabling the routine later immediately activates scheduled runs.
- **Response (`201 Created`)**: `{ routine: { id, title, status, originKind, originId }, triggerId, cadenceLabel, timezone, startPaused }`.

### Recommend Routine Template on an Issue (Offer)

```
POST /api/issues/{issueId}/routine-template-offers
```

Creates a pending `recommend_routine_template` issue-thread interaction card on a readable, non-cancelled issue. Unlike task-scoped confirmation cards, pending routine template offers remain open when the issue finishes (`done`).

- **Permissions**: Readable issue access; agents require routine mutation permission. Returns `404` for unreadable or cross-company issues and `409` (`routine_template_offer_issue_cancelled`) for cancelled issues.
- **Body**: `{ templateRef, reason, title?, assigneeAgentId?, projectId?, schedule?, timezone?, setupValues?, customizedInstructions?, idempotencyKey? }`.
  - When `customizedInstructions` is omitted, the offer payload stores both rendered `instructions` (for the initial `setupValues`) and unrendered `instructionTemplate` so clients can re-render previews live as setup fields change. When `customizedInstructions` is supplied, `instructionTemplate` is `null` and `customized` is `true`.
- **Idempotency**: Reuses an existing `recommend_routine_template` interaction with the same `idempotencyKey` on the issue (returns `409 interaction_idempotency_conflict` if the key belongs to another interaction kind) or an existing pending offer for the same `templateKey` on the issue. Returns `201 Created` when newly created and `200 OK` when reusing an existing offer.

### Accept Routine Template Offer

```
POST /api/issues/{issueId}/routine-template-offers/{interactionId}/accept
```

Board-only (`tasks:assign` required; agents receive `403 Forbidden`). Accepts a pending offer with optional inline customization overrides (`installRoutineTemplateSchema` body).

- **Atomicity & idempotency**: Row locking, routine + schedule trigger installation, and writing `result.routineId` on the interaction happen in a single database transaction. Validation failures roll back cleanly leaving the offer `pending`. Concurrent or repeated accepts return `200 OK` with the already-installed routine without creating duplicates; retrying a legacy stranded claim adopts any existing non-archived routine rather than installing a second copy.
- **Response (`200 OK`)**: `{ interaction, routine, triggerId, cadenceLabel, timezone, startPaused }`.

### Decline Routine Template Offer

```
POST /api/issues/{issueId}/routine-template-offers/{interactionId}/decline
```

Board-only (agents receive `403 Forbidden`). Body: `{ reason? }`. Transitions a pending offer to `rejected` with `{ version: 1, outcome: "declined", decision: "declined", reason? }` and returns `200 OK` with the updated interaction.

### Undo Declined Routine Template Offer

```
POST /api/issues/{issueId}/routine-template-offers/{interactionId}/undo-decline
```

Board-only (agents receive `403 Forbidden`). Reopens a `rejected` offer back to `pending` (clearing `result` and resolution metadata) and returns `200 OK` with the updated interaction. Returns `409` (`interaction_cannot_undo_decline`) if the offer is already accepted or otherwise not declined.

## Private Visibility & Access Members

Routines have a `visibility` field (`"open"` by default, or `"private"`). Private routines are hidden from company members who do not have access (returning `404 Not Found` on detail, run, revision, trigger, and access-member endpoints, and omitted from list responses).

### Inherited vs. Explicit Access

When a routine is `private`, read access is granted strictly to:

- **Inherited principals**: the routine's `responsibleUserId`, `createdByUserId`, `assigneeAgentId`, `createdByAgentId`, and active members of `ownerTeamId` (when set).
- **Explicit access members**: people (`user`), agents (`agent`), and teams (`team`) added to `routine_access_members` via the access-member endpoints below.

Private routine reads do not have an admin bypass: a company or instance admin without inherited or explicit access still receives `404 Not Found`.

Changing `visibility` via `PATCH /api/routines/{routineId}` — or changing `ownerTeamId`, `responsibleUserId`, or `assigneeAgentId` on a private routine — requires a board caller who can both access the routine and manage routine privacy (routine `responsibleUserId`, `createdByUserId`, company `owner`/`admin`, instance admin, or a `lead` of `ownerTeamId`). Changing `ownerTeamId` to a team also enforces team grant policy.

### List Routine Access Members

```
GET /api/routines/{routineId}/access-members
```

- **Permissions**: Any caller who can read the routine (board user or agent). Returns `404 Not Found` if the routine does not exist or is unreadable.
- **Response (`200 OK`)**: Array of enriched explicit access-member entries:

```json
[
  {
    "id": "uuid",
    "companyId": "uuid",
    "routineId": "uuid",
    "subjectType": "user",
    "subjectId": "user-id",
    "displayName": "Ada Lovelace",
    "avatarUrl": "https://...",
    "memberCount": null,
    "isLowTrustPod": false,
    "createdAt": "2026-12-28T15:00:00.000Z"
  }
]
```

### Add Routine Access Member

```
POST /api/routines/{routineId}/access-members
{
  "subjectType": "user" | "agent" | "team",
  "subjectId": "<user-id | agent-uuid | team-uuid>"
}
```

- **Permissions**: Board-only; caller must be able to manage routine privacy (`403 Forbidden` otherwise). Team grants also validate team grant policy.
- **Validation**: `subjectId` must reference an active member, agent, or non-archived team in the routine's company (`422 Unprocessable Entity` otherwise). Duplicate grants are idempotent.
- **Response (`201 Created`)**: The enriched access-member object.

### Remove Routine Access Member

```
DELETE /api/routines/{routineId}/access-members/{memberId}
```

- **Permissions**: Board-only; caller must be able to manage routine privacy (`403 Forbidden` otherwise).
- **Behavior**: Removes the explicit membership row by `memberId`. Does not remove inherited access from `responsibleUserId`, `createdByUserId`, `ownerTeamId`, `assigneeAgentId`, or `createdByAgentId`.
- **Response (`200 OK`)**: The deleted `routine_access_members` row (`{ id, companyId, routineId, subjectType, subjectId, createdAt }`).
