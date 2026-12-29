# Operator customer-success inspection support

Paperclip exposes `/api/customer-success/v1/run-liveness`, `/read`, `/read-v2`,
and `/read-v3` for read-only operator inspection. Authorization is delegated
strictly to an operator-trusted plugin declaring the
`"inspection.authority.provide"` capability (`server/src/services/inspection-authority-plugin.ts`).
Core owns query parsing, read-only repeatable-read database execution, secret
redaction, company-scope enforcement, and 2 MiB response bounds.

When no operator-trusted `"inspection.authority.provide"` plugin is installed
or enabled, all inspection and run-liveness endpoints fail closed (`403`). When
an installed operator-trusted authority plugin is degraded (in `"error"`,
`"installed"`, or `"upgrade_pending"` state, or with a stopped worker), the
endpoints fail closed with `503`. Per-company opt-outs via
`pluginCompanySettings.enabled = false` or managed `enabledCompanies` scope
restrictions are enforced fail-closed (`403`) on both company-scoped and
stack-wide queries.

The run liveness check (`POST /run-liveness`) delegates authorization to the
authority plugin's `authorizeInspectionLiveness` RPC, refuses cookies and
`Authorization` headers, validates the canonical `{agentId, companyId, runId}`
body, and answers `{version: 1, companyId, agentId, runId, active}` inside a
read-only transaction without creating any actor, session, activity, or key.

Tenant reads (`POST /read`, `/read-v2`, `/read-v3`) delegate permit
verification and replay fencing to the authority plugin's
`authorizeInspectionRead` RPC (and optional response formatting to
`formatInspectionResponse`), refusing cookies and `Authorization` headers.
The HTTP logger suppresses request/response headers and payloads across the
entire `/api/customer-success/*` namespace.

The namespace terminates before actor middleware. It never creates users,
memberships, sessions, run-identity snapshots, activity records or read receipts.
All database readers run inside repeatable-read, read-only transactions. An
explicit catalog avoids existing GET side effects such as skill reconciliation,
instruction recovery/adoption and provider-trace cleanup. There is no arbitrary
GET proxy, write operation or credential-resolution operation.

The catalog in `services/customer-success-inspection.ts` covers companies,
directory/membership/permission metadata, agents/config/instruction revisions and
public identity, tasks/comments/documents/interactions, approvals/decisions,
routines/schedules, projects/workspaces/stored repository assignments, skill
sources/versions, execution events/trace metadata, activity/costs, work products/
assets/attachments, and existing readable connections/installs/grants/catalogs.
`packages/shared/src/customer-success.ts` is the versioned wire contract and is
mirrored byte-for-byte in the private Cloud broker; update both together.

`list`/`get` readers enforce company scope and bounded pagination. Special
operations read instruction files without repair, installed skill snapshots,
existing run logs, workspace files through the current file-resource service,
and company-scoped storage assets. Workspace context uses an owning task and
existing project/workspace checks. Binary envelopes and inclusive byte ranges
pass through Cloud; ranges cap at 1 MiB, JSON at 2 MiB, and lists at 100 rows.
Remote or unsnapshotted resources report unavailable; large content requires
pagination or download ranges. No storage credentials or bypass URLs are issued.

Summary reads keep a fleet-wide refresh cheap:

- `count` takes a catalogued `resource`, `companyId` and optional `parentId`,
  and returns `{total, byStatus}`: counts grouped by the reader's `status`
  column, or `byStatus: null` when it has none. No row content is read out.
- `order` (`list` only) is `newest` or `oldest` by creation time, with the table's
  primary key as tie-breaker so offset pages never repeat or skip rows. Without it, lists keep their original id order.
- `view: "summary"` (`list`/`get` on `runs` only) returns an allowlist of ids,
  status, error code, retry counters and timestamps plus a computed
  `durationMs` and recorded platform `diagnostics` codes, and leaves out the
  large JSON columns (result, usage, context snapshot, runner profile).
  `RUN_SUMMARY_COLUMNS` is the allowlist.
- `runs.search` (served on `/read-v3`) performs a bounded, read-only literal
  substring search (1 to 5 plain patterns, no regex) over `heartbeat_runs`,
  `heartbeat_run_events`, and (for non-native runs or runs without stored
  events) `RunLogStore`. It returns counts, breakdowns by status/driver/diagnostic,
  pattern co-occurrence, and sample run pointers without returning raw customer
  prose. Setting `includeExcerpts: true` requires `companyId` and redacts every
  short excerpt through the run's secret redaction registry.
- Stack-wide `count` (omitting `companyId`) is also served on `/read-v3` so
  Cloud fleet queries can aggregate totals across all companies on a stack in
  one request.

Queries that use `count` (with `companyId`), `order` or `view` are served on
`/read-v2`, and `runs.search` or stack-wide `count` on `/read-v3`
(`inspectionReadPath` picks the path); older endpoints refuse newer queries. A
tenant that predates a path answers 404 there, so Cloud fails closed with
`tenant_inspection_version_unsupported` instead of misreading the query.

Existing config/event/run redactions and path/symlink/secret-file/size restrictions
remain in use. Authentication account/session, secret, private-key/encrypted-key
and raw provider-trace tables/readers are excluded. Identity-enabled trace
suppression stays intact. No new prose/file scanner is added; arbitrary pasted
secrets in otherwise readable content may be present.

Deploy this support first, then Cloud's migration/broker/admin UI. Keep both
inspection and Cloud policy disabled until staging and internal canary checks
pass. Wake only idle sleeps through Cloud's existing controller; normal startup
and background writes after wake are separate from the inspection read. Existing
human login/Slack alerts are unchanged.

Focused verification:

```sh
pnpm exec vitest run \
  server/src/__tests__/customer-success.test.ts \
  server/src/__tests__/customer-success-plugin-authority.test.ts \
  server/src/__tests__/customer-success-run-liveness.test.ts \
  server/src/__tests__/customer-success-run-search.test.ts \
  server/src/services/inspection-authority-plugin.test.ts \
  server/src/__tests__/http-log-header-redaction.test.ts \
  server/src/__tests__/agent-auth-jwt.test.ts
```
