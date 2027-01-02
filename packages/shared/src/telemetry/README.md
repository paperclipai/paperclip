# Telemetry Data Contract

This document explains how contributors should use Paperclip's public telemetry
contract. It does not duplicate the full list of individual events or
dimensions. It documents extra semantic and privacy rules where the generated
shape is not sufficient.

The canonical source for first-party event names, dimensions, optionality,
allowed primitive value types, and enum descriptions is
`packages/shared/src/telemetry/generated/paperclip-telemetry.ts`.

Shared enum constants live in `packages/shared/src/constants.ts`. Use those
constants when code needs a reusable domain, but treat the generated telemetry
types as the final authority for emitted first-party telemetry shapes.

## Public Sources

Use these files when reviewing or changing telemetry code:

| Contract item                                 | Public source                                                                            |
| --------------------------------------------- | ---------------------------------------------------------------------------------------- |
| First-party event names                       | `PaperclipEventName` in `generated/paperclip-telemetry.ts`                               |
| Per-event dimensions and optionality          | `EventDimensionsMap` in `generated/paperclip-telemetry.ts`                               |
| Enum descriptions for telemetry dimensions    | `PAPERCLIP_ENUM_DESCRIPTIONS` in `generated/paperclip-telemetry.ts`                      |
| Schema version and event envelope helpers     | `SCHEMA_VERSION`, `makeEvent()`, and `makeBatch()` in `generated/paperclip-telemetry.ts` |
| Runtime-safe event names and dimensions       | `TelemetryEventName` and `TelemetryEventDimensions` in `types.ts`                        |
| Allowed primitive dimension values            | `TelemetryDimensionValue` in `types.ts`                                                  |
| Shared reusable enum domains                  | Named exports in `constants.ts`                                                          |
| First-party typed emit helpers                | `events.ts`                                                                              |
| Generic client behavior                       | `client.ts`                                                                              |
| Retention windows and event class assignments | `RETENTION_DAYS` and `EVENT_RETENTION_CLASS` in `retention.ts`                           |

Do not copy generated event lists or dimension tables into this README. They
will drift as the generated contract changes.

## Emission Boundary

Paperclip telemetry uses named events with explicit dimension fields. Treat
open-ended string dimensions as public contract values, not as a place for user
content or private operational data. Do not send PII, secrets, credentials,
private paths, prompts, model output, or other sensitive values through
telemetry dimensions.

Telemetry emitters send raw dimension values. They must not pre-normalize
enum-like values into a reporting form just to match today's known domain.

The receiving layer owns canonicalization. Keeping canonicalization in one place
means emitters can stay simple and accurate: emit what the product observed, use
the generated contract for required and optional fields, and let the receiving
layer decide how legacy spellings, aliases, unknown names, and future values map
to a stable reporting shape.

Do not add client-side lowercasing, alias mapping, or fallback mapping unless
the generated telemetry contract specifically requires that emitted value.

The `adapter_type` dimension on `agent.task_run` and `agent.task_completed` is
not an alias map. For a Paperclip runner agent, the server sends the harness
that `agentHarnessType()` resolves from the agent configuration. The receiving
layer does not get that configuration, so it cannot derive the harness from
`paperclip_runner`. The emitter sends the resolved value raw. It does not fall
back to `other`.

For a Claude Duet agent, `agent.task_run` and `agent.task_completed` use the
fixed value `claude_duet` for `adapter_type`. This identifies the harness.
Keep Claude account details, connector URLs, pairing codes, grant and binding
identifiers, task content, prompts and replies out of telemetry. The existing
telemetry opt-out applies to both events.

For a Paperclip runner agent backed by a hired Microsoft Foundry Hosted Agent
(`provider: "azure_foundry"`), `agentHarnessType()` resolves the closed literal
`azure_foundry` on `agent.task_run` and `agent.task_completed`. Foundry project
endpoints, agent names, conversation identifiers, connection identifiers,
credentials, and prompt or response content are never emitted in telemetry
dimensions.

If a dimension is privacy-protected before emission, emit only the protected
value and its matching public marker as defined by the typed helper or generated
contract. Do not emit private source material in telemetry dimensions.

Credential-bearing chat setup failures replace provider-controlled error names,
messages, and stacks with a fresh generic error before the HTTP error handler
reports the crash. The existing `error.handler_crash` event still uses its
generated `error_code: string` contract; this path emits only `Error`, never a
provider-supplied error name that may contain a credential. This is a privacy
boundary, not enum canonicalization. Test the value reaching the telemetry
helper as well as the separate crash-reporting and local logging sinks.

## Opt-Out

`resolveTelemetryConfig()` turns telemetry off for a process when
`PAPERCLIP_TELEMETRY_DISABLED=1` or `DO_NOT_TRACK=1` is set, when it detects CI,
or when `telemetry.enabled` is `false` in the config file.

`paperclipai onboard` saves `telemetry.enabled: false` in the config it writes
when either opt-out variable is set. A background service usually does not
inherit those variables, so the saved value keeps the choice in effect. CI
detection applies only at runtime, and onboarding does not save it.

## Server Startup Privacy

The startup helper emits the raw Node.js operating system family once when an
enabled server telemetry client initializes. It omits OS versions, CPU
architecture, hostnames, and other machine details. The usual telemetry opt-out
and CI suppression apply before client initialization. If state storage fails
at startup, the server disables telemetry for that process and continues to run.
The warning contains no storage path or underlying error. Container and WSL servers
report their runtime platform; this does not identify the underlying physical
host's OS. Count distinct installation identifiers by platform to compare
installations, since restart event counts also reflect restart frequency.

Contract syncs may also register existing proposals. Remove each adopted
proposal marker and update its helper and transport tests in the same change.
The connector helpers preserve raw enum values and send only catalog connector
keys and the approved lifecycle and invocation dimensions. Connection names,
credentials, tool arguments, and tool results stay out of those events.

## Interaction Resolver Events

`interaction.created` records the interaction kind and whether the create
request used a deprecated resolver-policy alias. It does not record the prompt,
title, options, questions, target identifier, creator identifier, or resolver
identifier. It is sent after the writing transaction commits. On Cloud direct
delivery only, it is attributed to the task's person (the task creator, else
its responsible user) and carries the Cloud-only `task_id` (see "Cloud Direct
Delivery"). Only that path reads the two user ids, with a primary-key lookup in
a savepoint, so a failed read only drops the person and never rolls back the
interaction. Self-hosted installs make no extra read, and their collector
payload is unchanged.

`interaction.resolved` records the low-cardinality interaction outcome defined
in the generated contract. Its `legacy_inherited_restriction` dimension is
`true` only when stored migration provenance preserves a legacy resolver-policy
restriction. It is `false` for canonical new writes. This dimension describes
policy provenance. It does not contain user content or an identifier.

Emit `interaction.resolved` only after the complete decision transaction commits.
Conversational answers include the card outcome, source-message reference, and
activity audit in that transaction. A rollback or matching retry must not emit
a resolution event. This changes emission timing only: message text, comment IDs,
and user IDs remain in the instance database and are not added to telemetry.

Use `trackInteractionCreated()` and `trackInteractionResolved()` from
`events.ts` to emit these events. The generated contract remains the authority
for their exact dimensions and optionality.

## Agent Task Run Events

`agent.task_run` records one terminal state for one agent run: `succeeded`,
`interrupted`, `failed`, `cancelled`, or `timed_out`. Emit it once per run, at
the run's terminal transition. Do not emit it for a run that is still active.
Every path that writes a run into a terminal state — including legacy heartbeat
finalization, native session failure settlement, native restart recovery,
execution-control reconciliation, and operator-contained native owner release —
must emit `agent.task_run` once after commit without blocking run settlement.
When a pre-turn `native_predecessor_retirement_unproven` probe run on a reused
sandbox did no provider work and its bounded fresh-sandbox replacement retry is
pending or scheduled (`resultJson.predecessorRetirementRetry` is `"pending"` or
`"scheduled"`), the probe run still closes its local OpenTelemetry trace and
platform diagnostics once, while suppressing `agent.task_run` so the replacement
run emits the task's terminal `agent.task_run` event. An unscheduled or
exhausted retry emits `agent.task_run` (`platform_error`).

The event's `task_id` dimension is optional and privacy-protected. Never emit
the raw task id. Pass the raw id to `trackAgentTaskRun()` in `events.ts`. The
helper calls `hashPrivateRef()` on `client.ts`, which derives the emitted
value with a salted hash of the per-installation secret.

Use `trackAgentTaskRun()` to emit this event. The generated contract remains
the authority for its exact dimensions and optionality.

Failed, timed-out, and interrupted runs also carry `failure_cause`. The server
picks this code from the run's stored error code and its provider failure
category, in `server/src/services/agent-task-run-telemetry.ts`. The code is a
fixed enum. It never contains error text, provider messages, or SQL. An error
code that the mapping does not know is sent as `unknown`. The provider failure
category decides the code when there is no error code, or when the error code is
one of the provider-category-attributed codes (`adapter_failed`,
`provider_failed`, `provider_session_open_rejected`,
`provider_session_open_timeout`, `native_provider_startup_rejected`,
`paperclip_runner_provider_failed`, or `remote_workspace_restore_failed`); when
`providerFailure.category` is absent on those codes, the error-code table
supplies the fallback cause (for example, `platform_error` for uncategorized
`provider_session_open_timeout` and `remote_workspace_restore_failed`). The
mapping reuses the run failure code sets in
`server/src/services/continuation-cause.ts`, and a test fails when a code in
those sets has no telemetry code.

The `adapter_type` dimension on `agent.task_run` and `agent.task_completed`
reports the harness the agent runs, as `agentHarnessType()` resolves it. A
Paperclip runner agent therefore reports its underlying harness (for example
`claude_local` or `codex_local`), not `paperclip_runner`. The one rename is the
Copilot harness: `agentHarnessType()` returns `acpx:copilot`, and telemetry
sends `copilot_runtime`, the name `agentRuntimeSettingsHarness()` also uses.
Every runner harness is in the generated `adapter_type` enum. A test in
`server/src/__tests__/agent-task-run-telemetry.test.ts` fails when a runner
harness is missing from the contract. Add it to the telemetry-backend schema
first, then copy the regenerated contract here.

`agent.task_completed` records one task completion when an agent moves a task
from a non-`done` status into `done`. The REST issue update route, the native
status decision committer (`commitNativeStatusDecision` via
`emitAgentTaskCompleted`), and agent-accepted `native_completion_review`
interaction approvals (`issue-thread-interactions.ts`) emit this event once per
committed transition into `done`. Native and interaction completion paths start
the emit after the transaction commits without awaiting it, so telemetry lookups
never block or fail run finalization. A rolled-back transaction, a replayed
native decision (`replayed: true`), or a commit on a task that is already `done`
(for example, already closed by the issue route) emits nothing. Native and
interaction completion paths send the same dimensions as the issue route,
including `telemetryAdapterType()` for Paperclip runner harnesses and
`withTelemetryActor()` / `resolveTelemetryPerson()` for Cloud company and person
attribution.

## Product Lifecycle Events

`model.connected`, `task.created`, `task.completed`, `task.blocked`,
`plan.created`, `plan.approved`, and `artifact.created` describe the main
product path. Their dimensions are enums, booleans, and counts only. They never
contain a task title, a document body, a plan step, a connection or account
name, an email, a URL, a repository name, or an endpoint address.

The server emits these events through
`server/src/services/product-telemetry.ts`. Each emit site runs inside the
transaction that writes the change, and the helper sends the event only after
that transaction commits (`afterTransactionCommit` in `@paperclipai/db`). A
rolled-back write sends nothing. This includes a write in a savepoint that
rolls back while the outer transaction commits. The
helper also wraps the track call in `withTelemetryCompany()`, so Cloud direct
delivery gets the company for background writes.

These rules keep one event per real change:

- `task.created` is sent for a newly inserted task only. Chat conversations,
  company imports, and create requests that return an existing task do not send
  it. `created_by_kind` is `routine` for a routine-run task and `onboarding` for
  the first task from the onboarding wizard. Otherwise it is the acting kind.
- `task.completed` and `task.blocked` are sent when a task's status changes
  from another value to `done` or `blocked`. Writing the same status again
  sends nothing. `issueService.update` covers most writers. The two direct
  writers that block a task (the dispatch check for unrunnable workspace
  settings and execution recovery) call the same helper as a system write.
  A new direct status writer must call it too.
- `blocked_reason` is derived at the transition. A blocking task that is not
  done gives `waiting_on_task`. A cancelled blocker counts, because it stays
  unresolved until someone changes the relation. Otherwise, the unblock owner gives `waiting_for_person` or
  `waiting_for_agent`. A system write with neither gives `needs_recovery`. A
  person or agent write with neither gives `unspecified`.
- `plan.created` is sent for the first revision of a task's `plan` document
  only.
- `plan.approved` is sent when a person or agent accepts a confirmation request
  whose target is the task's `plan` document.
- `model.connected` is sent for a new AI provider connection. A reconnect of an
  existing connection does not send it.
- `artifact.created` is sent for a new task work product. A work product
  provider outside `paperclip`, `github`, `vercel`, and `s3` is sent as
  `custom`, so a private service name never leaves the installation.

The actor kind is `agent` when an agent acts, `user` when a person acts, and
`system` when neither does.

On Cloud direct delivery, each of these events also names the responsible
person with `withTelemetryActor()` and `resolveTelemetryPerson()`: the task
creator, else the task's responsible user, else the run owner (the acting
person, the plan author, or the user who owns the model connection). A live
request still wins. The self-hosted collector envelope does not change.

## Connector Events

`connection.created`, `connection.updated`, and `connection.invoked` describe
tool connectors. `connection.app_linked` and `connection.app_requested`
describe apps reached through the Composio, Arcade, and Executor aggregator
gateways. The server emits all of them through
`server/src/services/connector-telemetry.ts`.

- `connector_key` is a slug from the shared connector catalog. Every other
  connection, including custom MCP servers and plugin connectors, sends the
  literal `custom`.
- `server_domain` is sent only when `connector_key` is `custom`. It is the
  registrable domain of the remote server (the ICANN public suffix plus one
  label, from `tldts`), so `mcp.example.com/sse?token=...` sends `example.com`.
  The path, query, port, credentials, and subdomains are never sent. IP
  addresses, loopback, single-label hosts, non-ICANN or special-use suffixes
  (such as `.local`, `.internal`, `.home.arpa`, `.onion`), non-HTTP schemes,
  and unparsable addresses send `private`. Local stdio servers send `stdio`. A
  remote connection with no address yet omits the field.
- `app` is a slug from the shared aggregator app catalog
  (`aggregator-app-catalog.ts`), resolved from the provider's toolkit name.
  Every other toolkit, including Executor custom integrations, sends `other`.
  The provider's own app name or account name is never sent.
- `connection.app_linked` is sent when a person's cached app observation
  changes to `connected` from any other status or from no observation. A
  re-sync that finds the app still connected sends nothing.
- `connection.app_requested` is sent once per request to add an app: from
  the app setup screens (`origin: user`), or from the tool gateway when an
  agent calls `COMPOSIO_MANAGE_CONNECTIONS` with `add`, or when an Arcade tool
  call answers with an authorization step (`origin: agent`). `outcome` is
  read from each app's own result: `needs_auth` when the provider returns a
  sign-in step for that app, `succeeded` when the app is connected, and
  `failed` otherwise. A sign-in link for another app in the same request
  never counts.

## Telemetry Transport and Plugin Subscribers

Core sends first-party open-source telemetry (`server.started` on startup plus
registered product events) to the configured collector endpoint with private
references hashed by `hashPrivateRef()`. Collector envelopes never include
request headers, `company_id`, `user_id`, or `run_id`.

Hosted and custom deployments can subscribe to server telemetry through plugins
declaring the `telemetry.events.subscribe` capability rather than a built-in
vendor transport (the legacy `server/src/services/posthog-direct/` sender has
been retired from Core):

- **Generic `TelemetryTransport` seam:** This package still exposes the
  `TelemetryTransport` seam on `TelemetryClient`. When a client is constructed
  with a transport, each flushed batch goes to `transport.send()` instead of
  the collector, and `captureEventContext()` can attach per-event context
  without modifying the collector envelope format.
- **Core plugin event forwarding (`server/src/telemetry.ts`):** When an active,
  authorized `telemetry.events.subscribe` plugin subscriber is registered and
  telemetry is enabled, Core's `getTelemetryClient()` wrapper fans out
  registered first-party product events (and non-`plugin.*` dynamic events) to
  the plugin sink alongside onboarding/product server events. Core attaches
  `distinctId` (signed-in `userId` or `workspace:<stackId>`), optional
  `companyId`, optional `groups.workspace` (`stackId`), `$insert_id`, and
  captured context properties (`company_id`, `user_id`, `task_id`, `run_id`,
  `$session_id`, `$window_id`).
- **Private reference hashing boundary:** While an active telemetry plugin
  subscriber is registered, `getTelemetryClient().privateRefsHashed` is `false`
  so `agent.task_run` and `agent.task_completed` pass raw `task_id` to
  authorized plugin subscribers; Core re-hashes `task_id` via
  `hashPrivateRef()` before enqueueing to the open-source collector so the
  collector never receives raw task ids. Private source refs (for example a
  private repository name on `company.imported`) are customer content, not
  identifiers, so they stay hashed on every path and `source_ref_hashed` stays
  `true`.
- **Background and request context scoping:** Background work (heartbeat runs,
  routine runs, connection invocations, and interactions) has no live HTTP
  request. Emit sites wrap calls in `withTelemetryCompany(companyId, fn)` or
  `withTelemetryActor({ companyId, person, taskId, runId }, fn)` with
  `resolveTelemetryPerson()` from `server/src/telemetry-company-scope.ts`
  (reading ids from rows already loaded; the telemetry layer does no database
  reads for actor attribution). A signed-in user on a live request
  (`server/src/telemetry-request-context.ts`) always wins over background
  scope. Browser session/window tracing headers are read only while a telemetry
  plugin subscriber is active, and only correlate browser sessions — they never
  set identity or grant access. The open-source collector never reads this
  scope.
- **Deployment-plugin responsibilities:** Core emits only `server.started` on
  startup and forwards structured `TelemetryPluginEvent` payloads to authorized
  subscribers (enforcing per-company enablement and fail-closed isolation). Any
  vendor-specific transport, workspace group identification (`$groupidentify`),
  startup workspace announcements, or additional deployment metadata (such as
  `stack_url` or environment labels) belongs in the deployment-managed plugin
  or its downstream control plane, not in Core.

### Other Data Paths

This document covers Paperclip Telemetry only. The generated Telemetry
contract covers neither the Observability path nor the run-log path. Two other
data paths document their own contract in their own file:

- [Observability](../../../../doc/observability.md) — the operator-enabled
  OpenTelemetry trace path and Sentry error monitoring.
- [Run-Log Events](../../../../doc/run-log-events.md) — events written to the
  local `heartbeat_run_events` table.

## Dimension Values

Telemetry dimension values must be primitives. Use only the value types allowed
by `TelemetryDimensionValue`:

- `string`
- `number`
- `boolean`

Do not emit `null`, `undefined`, arrays, or objects as dimension values. Optional
dimensions should be omitted when absent.

When a dimension is enum-like, use the shared constant from `constants.ts` when
one exists. If no shared constant exists, use the generated telemetry type as the
domain. In all cases, the generated telemetry type remains the source of truth
for the emitted value.

## Required, Optional, And Sentinel Values

Required and optional dimensions are defined by `EventDimensionsMap`.

Required dimensions must be present for every event of that name. Optional
dimensions should be emitted only when the value is known and useful.

Sentinel values are only for required fields that have no observed raw value at
the emitting layer. Do not use a sentinel to hide a concrete value that is new,
custom, or not yet represented by a shared constant. Emit the concrete raw value
and let the receiving layer canonicalize it.

## Adding Or Changing Telemetry

Client code is responsible for emitting approved telemetry events at the right
place in the product. Stable event names, dimensions, and enum domains must come
from the generated telemetry contract before normal emitters use them.

For product work that needs to propose a new first-party event before schema
registration, use the proposal marker workflow in `doc/TELEMETRY_WORKFLOW.md`.
Those proposed calls stay on `client.track()`, carry an `@ts-expect-error`
marker on the event-name argument, and are swallowed at runtime until the
generated schema registers the event name.

For stable event work:

1. Start from `generated/paperclip-telemetry.ts`. The generated types are what
   reviewers use to verify event names, dimensions, optionality, value types,
   enum descriptions, and schema version.
2. Choose stable event and dimension names. Do not include user content, local
   machine details, secrets, credentials, private paths, or values that are not
   part of the public event contract.
3. Use only `string`, `number`, or `boolean` dimension values.
4. Reuse a shared constant from `constants.ts` for enum-like dimensions when one
   exists. If the generated telemetry domain has values beyond a shared constant,
   keep the emitter aligned with the generated telemetry type.
5. Keep emitters raw. Do not normalize, alias-map, or lowercase enum-like values
   in the client unless the generated contract explicitly calls for that emitted
   value.
6. Add or update a typed helper in `events.ts` when the event is first-party and
   should have a stable helper API.
7. Update tests for helper behavior, including raw pass-through for enum-like
   values when that is the intended boundary.
8. Keep the telemetry transport contract assertions in `client.test.ts`, which
   owns the emitted-envelope, retry, and payload-size boundaries.
9. Update this README only when the contributor workflow, source-of-truth
   pointers, or durable invariants change. Do not add an event catalog here.

Before opening a pull request, verify that the emitted code, typed helpers, and
generated telemetry contract agree. If they disagree, fix the contract or code
rather than documenting around the mismatch in this README.

For new first-party events that are not in the generated contract yet, follow
the public proposal and promotion workflow in
[`doc/TELEMETRY_WORKFLOW.md`](../../../../doc/TELEMETRY_WORKFLOW.md).

## Retention

Retention windows are documented in `retention.ts`. Each event is assigned a
retention class; the class determines the window in days. This is a
housekeeping and query-cost concern managed by data-infra, not a schema
concern — updating a retention window does not require a schema version bump.

Current classes:

| Class                    | Window  | Description                                                  |
| ------------------------ | ------- | ------------------------------------------------------------ |
| `operational_enum_count` | 90 days | Enum/boolean/count/bucket events. No token material, no PII. |

When a new event carries only enums, booleans, counts, or coarse buckets and
no token material or PII, assign it to `operational_enum_count` in
`EVENT_RETENTION_CLASS`. If no existing class fits, define a new class in
`RETENTION_DAYS` and document it here.

## Skills Surface Events

`skill.catalog_viewed`, `skill.catalog_installed`, `skill.created`, `skill.updated`,
`skill.forked`, `skill.deleted`, `skill.searched`, `skill.agent_synced`,
`skill.studio_action`, `skill.source_action`, and `skill.used` measure usage of
the Paperclip Skills Store, company skills library, Skills Studio, skill sources,
and agent runtime skill access. The server emits all of them through
`server/src/services/skill-telemetry.ts`.

Privacy rules for skills telemetry:

- `catalog_skill_slug` is emitted **only** for verified first-party Paperclip
  skills: entries whose `sourceType` is `catalog` with a `catalogId` present in
  `@paperclipai/skills-catalog`, or server-protected bundled runtime skills
  (`metadata.sourceKind === "paperclip_bundled"` under `paperclipai/paperclip/`).
  All user-authored, forked, local, GitHub, URL, skills.sh, and MCP skill names
  omit `catalog_skill_slug` so customer skill names never leave the installation.
- `skill.searched` records only booleans (`has_query`, `has_category_filter`),
  the search surface, and the integer `result_count`. Search query strings never
  leave the process.
- `skill.studio_action` and `skill.source_action` record only enums and counts.
  Test input prompts, templates, comment bodies, file paths, repository URLs,
  branches, and commits never leave the process.
- The legacy import endpoint retains `skill.imported` with its existing
  `source_type`. For source-managed GitHub skills and project workspace scans,
  `skill_ref` is omitted so private repository or local skill names never leave
  the installation.
- All 11 new skills events are assigned to `operational_enum_count` (90 days) in
  `retention.ts`.
