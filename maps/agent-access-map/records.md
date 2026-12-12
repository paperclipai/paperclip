# Record databases — agent access

Product map: [Record databases](../feature-map/records.md).

Feature ID: `records`.

Review date: 2026-12-11. Source commit: `96704309a9`.

This is a source-reviewed baseline of representative operations and known gaps.
Each capability needs operation-level review before its entire scope can be
qualified. No live agent execution is claimed. Follow the [map contract](../README.md)
for format, permission checks, evidence and maintenance.

## `databases-and-folders`

Capability ID: `records/databases-and-folders`.

Review: `baseline`.

API: `present` — representative operation IDs:

- `GET /api/companies/{companyId}/record-databases`.
- `POST /api/companies/{companyId}/record-databases`.
- `GET /api/companies/{companyId}/record-databases/{dbRef}`.
- `PATCH /api/companies/{companyId}/record-databases/{dbRef}`.
- `POST /api/companies/{companyId}/record-databases/folders/rename`.

Agent access: `available` — `pc records db list|create|get|update|rename-folder` CLI, `@paperclipai/shared` SDK `board.records.databases`, sandbox callback bridges, and REST / native `call_api` (always active regardless of the `enableRecords` Web UI toggle).

Policy: Always active for authenticated same-company callers even when `enableRecords` Web UI is off; database `accessMode` defaults to `'company_open'` (granting company users and agents `read`, `create`, `update`, `delete`, and `manage_schema`) and supports `'restricted'` per-principal grants in `record_database_permissions`. Slash-paths enforce POSIX prefix exclusivity and reserve root segment `item`.

Evidence: `source-only` — [server routes](../../server/src/routes/records.ts), [databases service](../../server/src/services/records/databases.ts), [UI API client](../../ui/src/api/records.ts), and [CLI database commands](../../cli/src/commands/board/records-db.ts) at the reviewed commit above.

Verification: `not-run` — exercise database creation, folder-prefix subtree listing (`?prefix=aeo/`), and folder rename with actual agent credentials while `enableRecords` is `false`; assert `403` for cross-company or restricted-database actors without `manage_schema`.

Gaps: Qualify live agent execution and restricted-mode `record_database_permissions` overrides against the merged server routes before promoting beyond `baseline`.

## `table-and-board-views`

Capability ID: `records/table-and-board-views`.

Review: `baseline`.

API: `present` — representative operation IDs:

- `GET /api/companies/{companyId}/record-databases/{dbRef}/records`.
- `POST /api/companies/{companyId}/record-databases/{dbRef}/records/query`.
- `POST /api/companies/{companyId}/record-databases/{dbRef}/records`.
- `POST /api/companies/{companyId}/record-databases/{dbRef}/records/upsert`.
- `GET /api/companies/{companyId}/record-databases/{dbRef}/views`.
- `POST /api/companies/{companyId}/record-databases/{dbRef}/views`.

Agent access: `available` — `pc records list|query|create|upsert|update` CLI, `@paperclipai/shared` SDK `board.records`, sandbox callback bridges, and REST / native `call_api` (always active regardless of `enableRecords`).

Policy: Same-company access (independent of `enableRecords`); requires database `read` for listing/querying and `create`/`update` for record mutations or idempotent natural-key/record-key upserts, with optional `expectedGeneration` Compare-And-Swap (`409` on stale generation).

Evidence: `source-only` — [server routes](../../server/src/routes/records.ts), [records CRUD service](../../server/src/services/records/records-crud.ts), [records query service](../../server/src/services/records/records-query.ts), and [CLI record commands](../../cli/src/commands/board/records.ts) at the reviewed commit above.

Verification: `not-run` — run structured filter/sort queries and idempotent `upsert` calls from an authorized company agent with `enableRecords` off; assert cross-company denial, restricted-database `create`/`update` denial, and `409` CAS conflict on mismatched `expectedGeneration`.

Gaps: Operation-level review of saved view CRUD (`PATCH`/`DELETE /views/{viewId}`) and live Runner `search_api` / `call_api` discovery remains pending.

## `schema-and-relations`

Capability ID: `records/schema-and-relations`.

Review: `baseline`.

API: `present` — representative operation IDs:

- `POST /api/companies/{companyId}/record-databases/{dbRef}/columns`.
- `PATCH /api/companies/{companyId}/record-databases/{dbRef}/columns/{colRef}`.
- `POST /api/companies/{companyId}/records/{recordId}/relations`.
- `DELETE /api/companies/{companyId}/records/{recordId}/relations`.

Agent access: `available` — `pc records db add-column|update-column` and `pc records link|unlink` CLI, `@paperclipai/shared` SDK `board.records`, sandbox callback bridges, and REST / native `call_api` (always active regardless of `enableRecords`).

Policy: Column additions, renames, option edits, and archival require `manage_schema` on the database (plus target database visibility when creating a paired bidirectional `relation` column); relation edge mutations require `update` permission and validate that both records belong to the same company and expected target database.

Evidence: `source-only` — [server routes](../../server/src/routes/records.ts), [columns service](../../server/src/services/records/columns.ts), [relations service](../../server/src/services/records/records-relations.ts), and [Drizzle schema](../../packages/db/src/schema/records.ts) at the reviewed commit above.

Verification: `not-run` — add a bidirectional `relation` column as an authorized agent, inspect `derivedJsonSchema` on both databases, link records from forward and reverse sides, and assert denial when linking across companies or without `manage_schema`.

Gaps: Live verification of paired reverse-column archival and restricted cross-database relation permissions has not been executed yet.

## `record-documents-and-tasks`

Capability ID: `records/record-documents-and-tasks`.

Review: `baseline`.

API: `present` — representative operation IDs:

- `GET /api/companies/{companyId}/records/{recordId}`.
- `PATCH /api/companies/{companyId}/records/{recordId}`.
- `PUT /api/companies/{companyId}/records/{recordId}/document`.
- `POST /api/companies/{companyId}/records/{recordId}/issues`.
- `DELETE /api/companies/{companyId}/records/{recordId}/issues/{issueId}`.
- `GET /api/issues/{issueId}/records`.

Agent access: `available` — `pc records get|update|link|unlink|for-task` CLI (`--body` / `--body-file` / `--task`), `@paperclipai/shared` SDK `board.records`, sandbox callback bridges, and REST / native `call_api` (always active regardless of `enableRecords`).

Policy: Always active for authenticated same-company callers across both record and linked `issue`; requires database `read` for inspection and `update` for Markdown document revisions and task link mutations; document writes lazily allocate a `documents` row and increment record `generation` under `expectedGeneration` CAS.

Evidence: `source-only` — [server routes](../../server/src/routes/records.ts), [documents and task-links service](../../server/src/services/records/records-hydrate.ts), [UI API client](../../ui/src/api/records.ts), and [CLI record commands](../../cli/src/commands/board/records.ts) at the reviewed commit above.

Verification: `not-run` — fetch a record detail, write a Markdown document revision, and link/unlink a company task with an authorized agent run; assert denial for tasks from another company and `409` generation conflict on stale `PUT /document`.

Gaps: Live end-to-end agent verification of lazy document revision history and task-side `GET /api/issues/{issueId}/records` visibility remains pending.

## `permissions-and-sharing`

Capability ID: `records/permissions-and-sharing`.

Review: `baseline`.

API: `present` — representative operation IDs:

- `GET /api/companies/{companyId}/record-databases/{dbRef}/permissions`.
- `PUT /api/companies/{companyId}/record-databases/{dbRef}/permissions`.

Agent access: `available` — `pc records db permissions` CLI, `@paperclipai/shared` SDK `board.records.databases.getPermissions` / `setPermissions`, sandbox callback bridges, and REST / native `call_api` (always active regardless of `enableRecords`).

Policy: Always active for authenticated same-company callers; `GET /permissions` requires database `read`, while `PUT /permissions` requires `manage_schema` (always retained by database owners, company owners, and instance admins on `restricted` databases). Cross-database relation hydration redacts targets belonging to unreadable `restricted` databases, and linking records across databases requires `read` permission on the target database.

Evidence: `source-only` — [server routes](../../server/src/routes/records.ts), [permissions service](../../server/src/services/records/common.ts), [hydration service](../../server/src/services/records/records-hydrate.ts), and [UI sharing dialog](../../ui/src/components/records/DatabaseShareDialog.tsx) at the reviewed commit above.

Verification: `not-run` — switch a database to `restricted`, grant `user` and `agent` principals `Can view` vs `Can edit` permissions, verify hidden discovery and `403` direct reads for ungranted actors, and verify redacted cross-database relation items.

Gaps: Live agent-run verification of restricted database grants and cross-database relation redaction against deployed Cloud workspaces remains pending.

## `files-and-media`

Capability ID: `records/files-and-media`.

Review: `baseline`.

API: `present` — representative operation IDs:

- `POST /api/companies/{companyId}/records/{recordId}/attachments`.
- `DELETE /api/companies/{companyId}/records/{recordId}/attachments/{assetId}`.
- `GET /api/assets/{assetId}/content`.

Agent access: `available` — `pc records upload` / `pc records remove-attachment` CLI (`--column`), `@paperclipai/shared` SDK `board.records.uploadAttachment` / `removeAttachment`, zero-copy linking via `properties: { <filesColumn>: [assetId] }`, sandbox callback bridges, and REST / native `call_api` (always active regardless of `enableRecords`).

Policy: Multipart uploads require same-company access and database `update` permission (independent of `enableRecords`); `GET /api/assets/{assetId}/content` enforces `canActorReadAssetContent` against `record_attachments` and `record_databases` (`company_open` vs `restricted`), returning `404` for unauthorized principals and preventing cross-database exfiltration of restricted assets.

Evidence: `source-only` — [server routes](../../server/src/routes/records.ts), [attachments service](../../server/src/services/records/records-attachments.ts), [asset content access](../../server/src/services/asset-content-access.ts), and [CLI upload command](../../cli/src/commands/board/records.ts) at the reviewed commit above.

Verification: `not-run` — upload image, video, and PDF files from an authorized agent to both a `files` column and an inline record document page, stream bytes from `GET /api/assets/{assetId}/content`, and assert `404` for ungranted principals on `restricted` databases.

Gaps: Live agent-run verification of multipart record attachment uploads and S3/R2 storage streaming against deployed Cloud workspaces remains pending.
