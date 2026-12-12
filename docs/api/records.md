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
```

- `GET /record-databases` supports `prefix`, `search`, and `includeArchived=true`, returning `{ databases, folders }` where lazy folder trees are derived from active database `path` prefixes (`^[a-z0-9][a-z0-9_-]*(/[a-z0-9][a-z0-9_-]*)*$`, max 4 segments).
- `POST /record-databases` creates a database with optional initial `columns`, `naturalKeyColumns`, `useTitleInNaturalKey`, and `accessMode` (`company_open` or `restricted`), auto-creating default Table (and Board, when a `status` column exists) views.
- `POST /record-databases/folders/rename` atomically rewrites active database paths under `{ fromPrefix, toPrefix }` after checking `manage_schema` on every affected database and verifying POSIX prefix exclusivity (`409` on collision).
- `GET /record-databases/{dbRef}` (optional `?includeArchivedColumns=true`) returns full database metadata including active `columns`, `views`, `naturalKeyColumnIds`, `useTitleInNaturalKey`, `effectivePermissions`, and `derivedJsonSchema` (`2020-12` JSON Schema derived from active columns).
- `PATCH /record-databases/{dbRef}` updates database metadata, `path`, natural-key settings, `accessMode`, or `archived` (`true` to archive, `false` to restore).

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
GET    /api/companies/{companyId}/records/{recordId}
PATCH  /api/companies/{companyId}/records/{recordId}
```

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
- `POST` / `DELETE /records/{recordId}/issues` and `GET /api/issues/{issueId}/records` manage typed record-to-task links (`subject`, `output`, `reference`, `blocker`, `related`), enforcing `issue:read` on task visibility.
- `POST /records/{recordId}/attachments` accepts `multipart/form-data` with field `file` plus optional `column` and `expectedGeneration`, uploading a new company `assets` row and binding it to a `files` column or inline page attachments (`column` omitted). Existing readable company assets can also be bound to a `files` column by passing their asset UUIDs in `properties.<filesColumnKey>` on `POST` or `PATCH` record calls. Asset content reads (`GET /api/assets/{assetId}/content`) enforce `read` permission on record databases referencing that asset.
