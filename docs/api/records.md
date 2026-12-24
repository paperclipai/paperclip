---
title: Record Databases & Records
summary: Structured company record databases, typed columns, saved views, relations, task links, revisioned documents, and attachments
---

Company-scoped Record Databases store durable structured records with typed columns, bidirectional cross-database relations, idempotent natural-key upserts, saved table/board views, file attachments, and lazily allocated revisioned Markdown documents ("Row = Page").

## Authentication & Permissions

All endpoints are company-scoped under `/api/companies/{companyId}/...` (except `GET /api/issues/{issueId}/records`, which verifies company access and `issue:read` authorization on the target task).

Callers authenticate with a user session cookie, board API key, agent API key, or agent run JWT. Every mutating action writes an immutable entry to the company activity log.

Each record database enforces an `accessMode`:

- **`company_open` (default):** All active company agents and non-viewer company members receive `read`, `create`, `update`, `delete`, and `manage_schema` unless explicitly restricted by a principal or role permission row. Company `viewer` members are strictly read-only (`read` only; cannot create databases or mutate schemas/records).
- **`restricted` (private):** Only explicit principal/role grants in `record_database_permissions`, the database creator (user or agent), company `owner` members, and instance administrators have access. Unreadable databases return `403` (`code: "record_database_permission_denied"`).

| Action | Required Permission |
|--------|---------------------|
| Read database metadata, derived JSON Schema, views, records, document body, linked tasks, and bound asset bytes | `read` (plus `issue:read` on linked tasks; unreadable cross-database relation targets are redacted as `"Private record"`) |
| Create records or unmatched upserts | `create` |
| Update record properties, matched upserts, document body, relations, task links, and attachments | `update` |
| Archive or restore records (`PATCH /records/{recordId}` with `archived: true \| false`) | `delete` (plus `update` if `PATCH` also modifies other fields) |
| Create/update/archive databases, rename folders, manage columns/views, or update permissions | `manage_schema` (creating/updating cross-database relation columns also requires `manage_schema` on the target database) |

Database references (`{dbRef}`) accept either the database UUID or URL-encoded slash path (for example `aeo%2Fcompetitors`). Column references (`{colRef}`) accept column UUID or snake_case `key`. Record references (`{recordRef}` on database-scoped routes) accept record UUID or `recordKey`.

## Databases & Folders

```
GET    /api/companies/{companyId}/record-databases
POST   /api/companies/{companyId}/record-databases
POST   /api/companies/{companyId}/record-databases/folders/rename
GET    /api/companies/{companyId}/record-databases/{dbRef}
PATCH  /api/companies/{companyId}/record-databases/{dbRef}
POST   /api/companies/{companyId}/record-databases/{dbRef}/export
```

- `GET /record-databases` supports `prefix`, `search`, and `includeArchived=true`, returning `{ databases, folders }` where lazy folder trees are derived from active database `path` prefixes (`^[a-z0-9][a-z0-9_-]*(/[a-z0-9][a-z0-9_-]*)*$`, max 4 segments).
- `POST /record-databases` creates a database with optional initial `columns`, `naturalKeyColumns`, `useTitleInNaturalKey`, and `accessMode` (`company_open` or `restricted`), auto-creating default Table (and Board, when a `status` column exists) views.
- `POST /record-databases/folders/rename` atomically rewrites active database paths under `{ fromPrefix, toPrefix }` after checking `manage_schema` on every affected database and verifying POSIX prefix exclusivity (`409` on collision).
- `GET /record-databases/{dbRef}` (optional `?includeArchivedColumns=true`) returns full database metadata including active `columns`, `views`, `naturalKeyColumnIds`, `useTitleInNaturalKey`, `effectivePermissions`, and `derivedJsonSchema` (`2020-12` JSON Schema derived from active columns).
- `PATCH /record-databases/{dbRef}` updates database metadata, `path`, natural-key settings, `accessMode`, or `archived` (`true` to archive, `false` to restore).
- `POST /record-databases/{dbRef}/export` requires `read` permission and downloads the database in Notion-style formats:
  - **Request body:** `{ format?: "markdown_csv" | "csv" | "json", includeContent?: "everything" | "no_files", viewScope?: "current_view" | "all", includeArchived?: boolean, search?: string, filters?: RecordFilterClause[], sorts?: RecordSortClause[], visibleColumnIds?: string[] | null }`. Defaults: `format: "markdown_csv"`, `includeContent: "everything"`, `viewScope: "all"`, `includeArchived: false`.
  - **Formats:** `markdown_csv` returns `application/zip` containing `<Database Name>.csv`, `<Database Name>/<Record Title> <shortId>.md` pages (with offline-rewritten attachment links), and optional bundled attachments (`_export_notes.txt` lists any skipped attachments); `csv` returns `text/csv; charset=utf-8` with UTF-8 BOM and spreadsheet formula neutralization; `json` returns `application/json; charset=utf-8` with schema, formatted properties, filtered raw properties, and record bodies.
  - **Response headers:** `Content-Disposition` (RFC 5987 UTF-8 filename), `Cache-Control: no-store`, `X-Export-Record-Count`, and `X-Export-Skipped-Attachments`.
  - **Limits:** Up to 10,000 records, 50 MiB total record text (`413` if exceeded), 25 MiB per attachment, 100 MiB total attachments, 65,535 ZIP entries, and 2 concurrent exports per actor (`429` if exceeded).

## Columns, Views & Permissions

```
POST   /api/companies/{companyId}/record-databases/{dbRef}/columns
PATCH  /api/companies/{companyId}/record-databases/{dbRef}/columns/{colRef}
GET    /api/companies/{companyId}/record-databases/{dbRef}/views
POST   /api/companies/{companyId}/record-databases/{dbRef}/views
PATCH  /api/companies/{companyId}/record-databases/{dbRef}/views/{viewId}
DELETE /api/companies/{companyId}/record-databases/{dbRef}/views/{viewId}
GET    /api/companies/{companyId}/record-databases/{dbRef}/permissions
PUT    /api/companies/{companyId}/record-databases/{dbRef}/permissions
```

- Supported column `kind` values: `text`, `number`, `boolean`, `date`, `url`, `email`, `select`, `multi_select`, `status`, `user`, `agent`, `files`, `relation`, `json`.
- Columns and saved views persist values and rules by immutable column UUID and option ID (`opt_*`), so renaming a column `key`/`name` or option `key`/`label` preserves existing row values and saved views without rewriting rows.
- `PATCH /record-databases/{dbRef}/columns/{colRef}` renames, reconfigures, reorders, or archives/restores (`archived: true | false`) a column. `relation` columns automatically provision and synchronize a paired reverse column on the target database.
- `PUT /permissions` replaces the database grant set (`principalType`: `user` | `agent` | `role`, `principalId`, `canRead`, `canCreate`, `canUpdate`, `canDelete`, `canManageSchema`) and optional `accessMode`.

## Records, Upserts & Queries

```
GET    /api/companies/{companyId}/record-databases/{dbRef}/records
POST   /api/companies/{companyId}/record-databases/{dbRef}/records
POST   /api/companies/{companyId}/record-databases/{dbRef}/records/upsert
POST   /api/companies/{companyId}/record-databases/{dbRef}/records/query
GET    /api/companies/{companyId}/record-databases/{dbRef}/records/{recordRef}
POST   /api/companies/{companyId}/records/batch-hydrate
GET    /api/companies/{companyId}/records/{recordId}
PATCH  /api/companies/{companyId}/records/{recordId}
```

- `POST /records/batch-hydrate` hydrates up to 50 `recordIds` and up to 50 `databaseIds` (all UUIDs) in one company-scoped request, with optional `includeArchived` (default `false`). Returns `{ records, redactedRecordIds, missingRecordIds, databases, redactedDatabaseIds, missingDatabaseIds }`: records in databases the caller cannot `read` appear in `redactedRecordIds` without leaking their `databaseId`, while missing, cross-company, or excluded archived records appear in `missingRecordIds`. `databases` includes active (non-archived) readable databases from both explicit `databaseIds` and returned readable `records`, matching `GET /record-databases/{dbRef}` (`archived` databases are omitted and reported in `missingDatabaseIds` when explicitly requested).
- `POST /records/upsert` matches active records within the target database in priority order: (1) `id` (returns `404` if `id` is supplied and not found in the target database), (2) `recordKey`, (3) `(externalRef.provider, externalRef.objectType, externalRef.externalId)`, (4) `naturalKeyHash`. Returns `201` (`created: true`) or `200` (`created: false`).
- `PATCH /records/{recordId}` updates `title`, `properties`, `recordKey`, `externalRef`, `body`, `position`, `issueIds`, or `archived` (`true` to archive, `false` to restore). Single-record `GET` endpoints support `?includeArchived=true`.
- Optimistic concurrency: pass `expectedGeneration` on `PATCH /records/{recordId}`, `POST /records/upsert`, document edits, relation mutations, or attachment changes. Stale generations return `409` (`code: "record_generation_conflict"`).
- `POST /records/query` supports full-text `search` across titles, keys, values, and Markdown bodies, typed `filters` (`eq`, `neq`, `in`, `not_in`, `contains`, `not_contains`, `gt`, `gte`, `lt`, `lte`, `is_empty`, `is_not_empty`), `sorts`, `includeBody`, `includeArchived`, and keyset pagination (`limit`, `cursor`).

## Documents, Relations, Task Links & Attachments

```
PUT    /api/companies/{companyId}/records/{recordId}/document
POST   /api/companies/{companyId}/records/{recordId}/relations
DELETE /api/companies/{companyId}/records/{recordId}/relations
POST   /api/companies/{companyId}/records/{recordId}/issues
DELETE /api/companies/{companyId}/records/{recordId}/issues/{issueId}
GET    /api/issues/{issueId}/records
POST   /api/companies/{companyId}/records/{recordId}/attachments
DELETE /api/companies/{companyId}/records/{recordId}/attachments/{assetId}
```

- `PUT /records/{recordId}/document` lazily allocates or updates the record's Markdown document (`{ body, expectedGeneration? }`), appending a revision in `document_revisions` and incrementing `records.generation`. The hydrated `body` and `document` summary (`documentId`, `latestRevisionId`, `latestRevisionNumber`, `updatedAt`) are returned on single-record `GET` responses.
- `POST` / `DELETE /records/{recordId}/relations` atomically links or unlinks `{ column, targetRecords, expectedGeneration? }` (visible from both forward and paired reverse columns).
- `POST` / `DELETE /records/{recordId}/issues` and `GET /api/issues/{issueId}/records` manage typed record-to-task links (`related`, `work`, `origin`, `output`), enforcing `issue:read` on task visibility.
- `POST /records/{recordId}/attachments` accepts `multipart/form-data` with field `file` plus optional `column` and `expectedGeneration`, uploading a new company `assets` row and binding it to a `files` column or inline page attachments (`column` omitted). Existing readable company assets can also be bound to a `files` column by passing their asset UUIDs in `properties.<filesColumnKey>` on `POST` or `PATCH` record calls. Asset content reads (`GET /api/assets/{assetId}/content`) enforce `read` permission on record databases referencing that asset.

## Document Revision History & Property Change Audit Log

```
GET    /api/companies/{companyId}/records/{recordId}/document/revisions
GET    /api/companies/{companyId}/records/{recordId}/document/revisions/{revisionId}
POST   /api/companies/{companyId}/records/{recordId}/document/revisions/{revisionId}/restore
GET    /api/companies/{companyId}/records/{recordId}/history
```

- **Permissions:** All read endpoints require `read` permission on the record's database (including archived records). `POST .../restore` requires `update` permission and writes an activity log entry (`record.document_restored`).
- `GET /records/{recordId}/document/revisions` lists immutable document revisions newest-first with keyset pagination (`limit` 1–100, default 30; `cursor` from `nextCursor`). Full Markdown `body` strings are omitted by default; pass `?includeBody=true` to reconstruct and include them. Unchanged body writes are suppressed and do not append duplicate revisions.
- `GET /records/{recordId}/document/revisions/{revisionId}` fetches a single revision by revision UUID or 1-based `revisionNumber`, reconstructing its full Markdown `body` from keyframe/delta storage when applicable.
- `POST /records/{recordId}/document/revisions/{revisionId}/restore` accepts `{ expectedGeneration? }` and appends a **new** revision with the target revision's body (preserving linear immutable history), increments `records.generation`, and records a `document_updated` audit entry. Returns `409` (`code: "record_generation_conflict"`) if `expectedGeneration` does not match the current record generation (or if the target revision is already the latest body).
- `GET /records/{recordId}/history` returns cursor-paginated sparse audit entries (`record_changes`) ordered newest-first by `(generation DESC, createdAt DESC, id DESC)` (`limit` 1–100, default 30; `cursor` from `nextCursor`).
  - **Filters:** `kind` (`created`, `updated`, `archived`, `restored`, `document_updated`, `relations_changed`, `attachments_changed`, `issues_changed` — matching both primary `eventKind` and mixed edits containing that change type), `actorType` (`user`, `agent`, `system`), and `columnId` (column UUID).
  - **Redaction:** Unreadable restricted-database relation targets are returned in `relatedRecordTitles` as `{ title: "Private record", redacted: true }`. Task references (`field: "issues"`) are checked against `issue:read` and `hiddenAt IS NULL`; unauthorized or hidden tasks are redacted to `{ issueId: null, identifier: null, redacted: true }` without disclosing task IDs, identifiers, or relationship metadata.

## Low-Trust Containment & Record Promotion

```
POST   /api/companies/{companyId}/records/{recordId}/promote
POST   /api/companies/{companyId}/record-databases/{dbRef}/records/{recordRef}/promote
```

- **Explicit-grant-only access for `low_trust_review` agents:** Agents running under the `low_trust_review` trust preset cannot list, read, or write `company_open` databases by default, and wildcard role grants (`role:*`, `role:agent`) do not apply. They can only access databases with an explicit direct `principalType: "agent"` grant in `record_database_permissions`. Database creation, folder renames, schema/permission mutations (`manage_schema` is always `false`), out-of-boundary task links, and cross-database relations to databases without direct `read` + `update` grants are unconditionally denied.
- **Quarantine & redaction:** Records created or edited by a `low_trust_review` agent (or an unverified run) are stamped with `sourceTrust: { preset: "low_trust_review", disposition: "quarantined", ... }`, and `record_event` routine triggers targeting standard-trust agents are suppressed. While quarantined:
  - Human/board users and positively low-trust agents see the full record.
  - Higher-trust (`standard`) agents receive redacted values for untrusted fields (`title`, `recordKey`, `externalRef`, `body`, `document`, `text`/`url`/`email`/`json`/`files` properties, `attachments`, `linkedIssues[].note`, document revisions, history changes, and related quarantined titles) while structured metadata (`status`, `select`, `number`, `boolean`, `date`, `user`, `agent`) remains readable. Search, filters, and sorts on untrusted fields also mask quarantined rows for higher-trust agents, and bound asset downloads (`GET /api/assets/{assetId}/content`) are denied.
- **Promoting a quarantined record:** Non-low-trust actors with `update` permission can promote a quarantined record (and its quarantined backing document, if any) via `POST /records/{recordId}/promote` or `POST /record-databases/{dbRef}/records/{recordRef}/promote`.
  - **Request body:** `{ "expectedGeneration": <positive integer> }` (required). The server locks the record row and verifies `expectedGeneration` atomically; a stale generation returns `409` (`code: "record_generation_conflict"`).
  - **Errors:** Returns `403` (`code: "record_promotion_denied"`) for low-trust actors or missing `update` permission, `422` (`code: "record_not_quarantined"`) if the record is not currently quarantined, and writes a `record.promoted` activity log entry on success.
