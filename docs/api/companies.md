---
title: Companies
summary: Company CRUD endpoints
---

Manage companies within your Paperclip instance.

## List Companies

```
GET /api/companies
```

Requires a user. Returns companies where the user has active membership.
Instance administrators and the local trusted user can list all companies.

For navigation and company selectors, use `GET /api/companies?scope=accessible`.
This returns only companies the caller can enter through company-scoped routes,
including for instance administrators. Instance administrator status alone does
not grant access to a company's contents. The local trusted user can still
enter all companies. The web app uses this scope for its company list, so it
does not select companies the user cannot open.
The Instance Access screen uses the unscoped directory so administrators can
manage membership for all companies. A supplied `scope` must be a single
`accessible` value; empty, unknown, or repeated values return `400`.

## Get Company

```
GET /api/companies/{companyId}
```

Returns company details including name, description, budget, and status.

## Create Company

```
POST /api/companies
{
  "name": "My AI Company",
  "description": "An autonomous marketing agency"
}
```

## Update Company

```
PATCH /api/companies/{companyId}
{
  "name": "Updated Name",
  "description": "Updated description",
  "budgetMonthlyCents": 100000,
  "logoAssetId": "b9f5e911-6de5-4cd0-8dc6-a55a13bc02f6"
}
```

A `status` change to or from `archived` requires the company `owner` or `admin`
role, like [Archive Company](#archive-company). The request returns `403` without
that role. It returns `409` if someone archives the company during the request.

## Upload Company Logo

Upload an image for a company icon and store it as that company’s logo.

```
POST /api/companies/{companyId}/logo
Content-Type: multipart/form-data
```

Valid image content types:

- `image/png`
- `image/jpeg`
- `image/jpg`
- `image/webp`
- `image/gif`
- `image/svg+xml`

Company logo uploads use the normal Paperclip attachment size limit.

Then set the company logo by PATCHing the returned `assetId` into `logoAssetId`.

## Read Asset Content

```
GET /api/assets/{assetId}/content
GET /api/assets/{assetId}/content?size={px}
```

Streams or revalidates a company-scoped asset (such as a company logo, avatar, inline draft image, or record attachment). Requires an authenticated board user or agent with company access and read permission on any linked task, draft, or record database; missing or unauthorized assets return `404`.

- **Optional thumbnail resizing (`size`)**: Pass `?size=<px>` (a positive integer) to request a downscaled raster thumbnail for cacheable branding and avatar assets (`assets/companies/...`, `agent-avatars/...`, `assets/profiles/<userId>/...`) stored as `image/png`, `image/jpeg`, or `image/webp`. Non-positive or non-integer `size` values return `400` after authorization. Requested sizes snap upward to the nearest allowlisted bucket (`32`, `48`, `64`, `96`, `128`, `256`, `512`) and resize inside `bucket x bucket` without upscaling. Non-branding assets, SVGs, GIFs, and animated images ignore `size` and pass through unchanged; malformed raster bytes or exhausted resize budgets fall back to serving the original bytes (with raw ETag on streaming fallback).
- **Conditional revalidation**: For company logo and avatar paths (`assets/companies/...`, `agent-avatars/...`, `assets/profiles/<userId>/...`) with a 64-character hex `sha256` digest, full raw responses emit `ETag: "<sha256>"` and `Cache-Control: private, no-cache`, while resized thumbnail responses emit a size-qualified `ETag: "<sha256>-s<bucket>"` and `Accept-Ranges: none`. Subsequent requests carrying a matching `If-None-Match` header (`*`, `"<etag>"`, `W/"<etag>"`, or a comma-separated tag list) return `304 Not Modified` after authorization succeeds and before reading object storage. Sensitive and non-branding paths (`issues`, `assets/agents`, `records`, `runner-api`, `projects`, `general`, and other attachment namespaces) always emit `Cache-Control: private, no-store` and bypass `304` and server-memory caching.
- **Byte ranges**: Single-range requests (`Range: bytes=<start>-<end>`) on raw (non-resized) responses return `206 Partial Content` with `Cache-Control: private, no-store` (`416` for malformed or unsatisfiable ranges). Resized `?size=` responses advertise `Accept-Ranges: none` and ignore `Range` headers so a sized URL never mixes raw and resized bytes.

## Get Sidebar Badges

```
GET /api/companies/{companyId}/sidebar-badges
```

Requires an authenticated board user or agent with company access. Returns actionable badge counts for workspace and settings navigation.

Optional query parameter:

- `scope` — `all` (default) or `joins`. Any other value returns `400`.
  - `all`: computes `inbox`, `approvals`, `failedRuns`, `joinRequests`, and `unreadIssueIds` for the caller, honoring inbox dismissals, snoozes, and task privacy grants.
  - `joins`: computes only pending join-request counts (`joinRequests`, with `inbox` equal to `joinRequests` and `approvals: 0`, `failedRuns: 0`, `unreadIssueIds: []`), skipping unread task, approval, and heartbeat-run queries. Callers without `joins:approve` permission receive all zeroes.

| Field | Type | Description |
|-------|------|-------------|
| `inbox` | number | Total actionable badge count for the requested scope |
| `approvals` | number | Actionable pending or revision-requested approvals (`0` when `scope=joins`) |
| `failedRuns` | number | Visible latest failed or timed-out runs (`0` when `scope=joins`) |
| `joinRequests` | number | Visible pending join requests when the caller holds `joins:approve`, otherwise `0` |
| `unreadIssueIds` | string[] | Visible unread Mine task IDs (`[]` when `scope=joins`) |

## Archive Company

```
POST /api/companies/{companyId}/archive
```

Archives a company. Archived companies are hidden from default listings.

Requires the company `owner` or `admin` role (`403` for other roles). The local
board and instance administrators can also archive a company they can access. A
board API key has the role of its user. Agents cannot archive a company. To
restore a company, `PATCH` its `status` to `active`. The same roles apply.

## Delete Company

```
DELETE /api/companies/{companyId}
```

Permanently deletes a company and its data. This cannot be undone.

Requires the company `owner` role (`403` for other roles). The local board and
instance administrators can also delete a company they can access. Agents cannot
delete a company. If the server sets `PAPERCLIP_ENABLE_COMPANY_DELETION=false`,
the request returns `403` with the code `company_deletion_disabled`.

## Company Emergency STOP

```
POST /api/companies/{companyId}/emergency-stop
{
  "reason": "Operator pilot cutover verification"
}
```

Requires a non-viewer board user with company access (`403` for viewers). For an archived company it requires the `owner` or `admin` role, because the stop changes the status to `paused`. It returns `409` if someone archives the company during the request. Atomically pauses the company with `pauseReason: "emergency_stop"`, persists `stopReason` and `stoppedAt` across restarts, blocks all new starts and retries, cancels queued/retry/running heartbeat runs and pending wakeups, requests browser-session shutdown via the browser worker, and initiates termination of active and retained provider environment leases. Returns the live `CompanyStopStatus` payload.

## Company Emergency Resume

```
POST /api/companies/{companyId}/emergency-resume
{
  "reason": "Verification complete"
}
```

Requires a non-viewer board user with company access (`403` for viewers). Resumes a company that is paused specifically with `pauseReason: "emergency_stop"`, clearing `pauseReason`, `pausedAt`, `stopReason`, and `stoppedAt`, and re-enabling run dispatch. Returns `422` if the company is archived or paused for another reason (such as a budget hard stop).

## Get Company Stop-Verification Status

```
GET /api/companies/{companyId}/stop-status
```

Requires a board user with company access. Returns live database, controller lease, browser session, and provider sandbox counts so operators can verify that zero work remains running:

| Field | Type | Description |
|-------|------|-------------|
| `companyId` | string | Company UUID |
| `companyStatus` | string | `active`, `paused`, or `archived` |
| `emergencyStopped` | boolean | `true` when `status === "paused"` and `pauseReason === "emergency_stop"` |
| `pauseReason` | string \| null | Current pause reason |
| `stopReason` | string \| null | Operator-supplied Emergency STOP audit reason |
| `stoppedAt` | string \| null | ISO timestamp when Emergency STOP was persisted |
| `admissionBlocked` | boolean | `true` when the company is not `active` |
| `queuedRuns` | number | Count of `queued` heartbeat runs |
| `scheduledRetryRuns` | number | Count of `scheduled_retry` heartbeat runs |
| `activeRuns` | number | Count of `running` heartbeat runs |
| `activeBrowserSessions` | number | Count of non-terminal `browser_use_sessions` (including `stopping`) |
| `activeControllerLeases` | number | Count of unexpired non-terminal native runner controller leases |
| `liveProviderSandboxes` | number | Count of active, retained, pending-cleanup, or failed-cleanup environment leases |
| `terminationReceipts` | number | Count of released/destroyed environment leases with termination receipts |
| `unconfirmedLeaseCount` | number | Exact total count of company-scoped environment leases still awaiting confirmed teardown or with failed cleanup |
| `unconfirmedLeases` | array | Bounded details for up to the 25 most recently updated unconfirmed leases (`updated_at DESC, id DESC`); use `unconfirmedLeaseCount` for the exact total |
| `verifiedStopped` | boolean | `true` only when admission is blocked and every active run, retry, browser session, controller lease, and unconfirmed sandbox count is zero |
| `checkedAt` | string | ISO timestamp when the proof snapshot was read |

## Get Agent Trace Export Status

```
GET /api/companies/{companyId}/observability/status
```

Returns whether agent trace export is set up for the company. Every member of the company and every agent in it can read this. It never returns the destination or any credential. Reading or changing the full settings at `/api/companies/{companyId}/observability` stays with board users who can manage connections.

| Field | Type | Description |
|-------|------|-------------|
| `configured` | boolean | Whether a destination is saved |
| `enabled` | boolean | Whether export is on |
| `provider` | string \| null | Destination provider, for example `otlp` |
| `credentialsConfigured` | boolean | Whether credentials are saved for the destination |
| `updatedAt` | string \| null | When the settings last changed |
| `lastTest` | object \| null | Latest connection test: `status` and `finishedAt` |

## Get Tool Timing Report

```
GET /api/companies/{companyId}/telemetry/tool-timings?sinceHours=24
```

Board only. Aggregates native `tool.execute` run performance spans from the company's run log over the last `sinceHours` hours (default `24`, at most `336`). Operations use Paperclip's closed tool vocabulary: first-party tools by name, built-in app connector tools as `connector_tool`, tools from assigned MCP servers as `assigned_mcp_tool`, and anything else as `other`. Rows are sorted by `totalMs`, highest first.

| Field | Type | Description |
|-------|------|-------------|
| `sinceHours` | number | Window length in hours |
| `since` / `generatedAt` | string | Window start and report time |
| `totals` | object | `calls`, `failed`, and `totalMs` across all operations |
| `operations[]` | array | Per operation: `operation`, `calls`, `failed`, `errorRate`, `p50Ms`, `p95Ms`, `avgMs`, `minMs`, `maxMs`, `totalMs` |

`scripts/tool-timing-report.mjs --company <id> [--api <url>]` prints this report as a table.

## Company Fields

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Unique identifier |
| `name` | string | Company name |
| `description` | string | Company description |
| `status` | string | `active`, `paused`, `archived` |
| `pauseReason` | string \| null | Pause reason (`manual`, `budget`, `emergency_stop`, etc.) |
| `stopReason` | string \| null | Optional Emergency STOP audit reason |
| `stoppedAt` | string \| null | ISO timestamp when Emergency STOP was triggered |
| `aiBillingPolicy` | string | `allow_paid` (default) or `subscription_only` |
| `logoAssetId` | string | Optional asset id for the stored logo image |
| `logoUrl` | string | Optional Paperclip asset content path for the stored logo image |
| `budgetMonthlyCents` | number | Monthly budget limit |
| `createdAt` | string | ISO timestamp |
| `updatedAt` | string | ISO timestamp |

## Hiring within reporting lines

A company owner can turn on **Limit hiring to each agent’s reporting line**
in Company Settings. It is off by default. The setting limits where agents
with hiring permission can place new agents or move their reports. An agent
still needs `agents:create` to hire. The stock **Can create new agents**
setting is one way to grant that permission.

**Require board approval for new hires** is a separate setting.

To enable the restriction through the API, send this body to
`PATCH /api/companies/{companyId}`.

```json
{
  "reportingLineHiringPolicy": {
    "enabled": true,
    "maxDepth": 10,
    "maxDirectReports": 30
  }
}
```

If omitted, the limits default to 10 levels and 30 direct reports.
Depth counts the links from the top of the org chart, which is at depth zero.
Direct reports count until they are terminated or rejected, including pending
hires and paused agents. The limits apply to new hires and reporting-line moves
made by agents. They leave existing reporting lines in place.

To restore company-wide hiring for agents with hiring permission, send
`{"reportingLineHiringPolicy":{"enabled":false}}`.
