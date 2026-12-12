---
navigation: {"section":"Automation and structured work","sectionOrder":60,"order":45}
---

# Record databases

Company-scoped structured record databases store persistent domain nouns inside lazy slash-path folders, pairing live typed columns and automatic bidirectional relations with linked tasks and revisioned Markdown document pages.

Feature ID: `records`.

Implementation: [databases index](../../ui/src/pages/RecordDatabases.tsx), [database detail](../../ui/src/pages/RecordDatabaseDetail.tsx), [path router and detail page](../../ui/src/pages/RecordPathRoute.tsx), [records API client](../../ui/src/api/records.ts), [schema compiler](../../packages/shared/src/records-schema.ts), [Drizzle schema](../../packages/db/src/schema/records.ts), [CLI commands](../../cli/src/commands/board/records.ts).

Agent access: [companion](../agent-access-map/records.md).

## Sub-features

- `databases-and-folders`: `records/databases-and-folders` — organize company record databases inside lazy slash-path folders, create databases with natural keys and standing agent instructions, and rename or move folder prefixes.
- `table-and-board-views`: `records/table-and-board-views` — browse, search, filter, sort, and inline-edit records across saved Table and Kanban Board views.
- `schema-and-relations`: `records/schema-and-relations` — evolve live typed columns with stable IDs and automatic two-way bidirectional relations across databases.
- `record-documents-and-tasks`: `records/record-documents-and-tasks` — inspect and edit full record details, link Paperclip tasks, and author revisioned Markdown document bodies ("Row = Page").
- `permissions-and-sharing`: `records/permissions-and-sharing` — make record databases private (`restricted`), share them with Paperclip teammates and agents (`Can view`, `Can edit`, `Can manage`), and redact cross-database relations pointing into unreadable private databases.
- `files-and-media`: `records/files-and-media` — upload images, videos, and file attachments backed by Paperclip `assets` onto `files` columns and inline Record Markdown pages, preview or stream media, and display Kanban board `Files & media` covers.

## How to get to it (user POV)

### `databases-index`

Enable Record Databases in instance experimental settings, open `/<companyPrefix>/records` to browse agent-created databases and the derived folder rail, or open `/<companyPrefix>/records/<folderPrefix>` (such as `/PAP/records/aeo`) to scope the view to a folder subtree, edit database metadata, or rename folders.

### `database-workspace`

Open `/<companyPrefix>/records/<databasePath>` (such as `/PAP/records/aeo/search-queries` or `/PAP/records/aeo/blog-posts`) to switch between saved Table and Board views, configure view layout and property visibility, apply search/filter/sort rules, drag cards across status lanes, and edit cells inline.

### `record-page`

Select any row or Kanban card to open the side-peek `RecordDetailDrawer` (`?record=<recordId>`), or open `/<companyPrefix>/records/item/:recordId` for the full-page `RecordDetail` view with compact property rows, bidirectional relation pickers, linked tasks, and Markdown page notes.

## Driving it

Preconditions: follow the [baseline](./README.md#before-driving-a-journey). Enable `enableRecords` in instance experimental settings and work inside an isolated company with disposable databases and tasks.

### `databases-index`

Automated: [RecordDatabases UI suite](../../ui/src/components/records/__tests__/RecordDatabases.test.tsx) covers experimental gating, derived folder trees, folder filtering, and proportional collection render bounds; [records-schema compiler tests](../../packages/shared/src/records-schema.test.ts) cover slash-path collision rules and lazy folder derivation.

Manual: Create databases under nested slash-paths (`aeo/search-queries`, `aeo/blog-posts`, `hiring/candidates`), verify the folder rail derives folders automatically without pre-created folder rows, rename `aeo` to `growth`, and confirm nested database paths move atomically.

### `database-workspace`

Automated: [records-schema and SDK tests](../../packages/shared/src/records-schema.test.ts) and [CLI board records tests](../../cli/src/__tests__/records-board-cli.test.ts) cover typed property normalization, dual key/ID ergonomics, derived JSON Schema, and query/upsert contracts.

Manual: Add typed columns including a two-way `relation` column to another database, verify the paired reverse column appears on the target database, filter and sort the Table view, switch to the Kanban Board view grouped by `status`, and move a card across status lanes.

### `record-page`

Automated: [RecordDatabases UI suite](../../ui/src/components/records/__tests__/RecordDatabases.test.tsx) and [records-schema and SDK tests](../../packages/shared/src/records-schema.test.ts) cover record detail payloads, relation hydration, task link calls, and optimistic-concurrency `expectedGeneration` updates.

Manual: Open a record in the slide-over drawer and full-page `/records/item/:recordId` route, link a related record and verify the reverse relation renders on the target record, attach a Paperclip task, and save a Markdown document revision.

## Gotchas

- The Record Databases Web UI (`/<companyPrefix>/records*`) is gated by `enableRecords` in experimental instance settings (routes redirect to company home when disabled), while backend REST routes, `pc records` CLI, `@paperclipai/shared` SDK, sandbox bridges, and Native Runner `search_api` / `call_api` remain active even when `enableRecords` is off.
- Folder prefixes are derived lazily from database slash-paths and enforce POSIX-style prefix exclusivity (`aeo` cannot be both a leaf database and a parent folder of `aeo/competitors`), and root segment `item` is reserved for `/records/item/:recordId`.
- Column values persist against immutable column and option UUIDs while exposing mutable keys to humans and agents, and concurrent mutations enforce monotonic `expectedGeneration` Compare-And-Swap (`409` conflict on stale writes).

### Storybook verification

#### `databases-and-folders`

Capability ID: `records/databases-and-folders`.

Scope: ui
Storybook: Mount RecordDatabases and RecordPathRoute across all databases, nested lazy folder trees (aeo/ and hiring/), scoped folder subtrees, atomic folder prefix rename, and empty state.
Production: GET/POST/PATCH /api/companies/{companyId}/record-databases and POST /api/companies/{companyId}/record-databases/folders/rename must enforce company access, per-database permissions, POSIX path exclusivity, and atomic subtree renames (with Web UI routes gated by enableRecords).
Sources: Source: [RecordDatabases.tsx](../../ui/src/pages/RecordDatabases.tsx), [RecordPathRoute.tsx](../../ui/src/pages/RecordPathRoute.tsx), [RecordDatabaseDialogs.tsx](../../ui/src/components/records/RecordDatabaseDialogs.tsx), [RecordPrimitives.tsx](../../ui/src/components/records/RecordPrimitives.tsx), [records-schema.ts](../../packages/shared/src/records-schema.ts). Tests: [RecordDatabases.test.tsx](../../ui/src/components/records/__tests__/RecordDatabases.test.tsx), [records-schema.test.ts](../../packages/shared/src/records-schema.test.ts)

#### `table-and-board-views`

Capability ID: `records/table-and-board-views`.

Scope: ui
Storybook: Mount RecordDatabaseDetail in Table view (typed cells, inline editing, active filter chips, column sorting) and Kanban Board view grouped by status lanes (Idea, Drafting, In Review, Published, No Status) with view settings, property visibility, and drag-and-drop card moves.
Production: POST /api/companies/{companyId}/record-databases/{dbRef}/records/query, GET/POST/PATCH/DELETE /views, and PATCH /api/companies/{companyId}/records/{recordId} must apply server-side typed predicates, cursor pagination, and generation CAS.
Sources: Source: [RecordDatabaseDetail.tsx](../../ui/src/pages/RecordDatabaseDetail.tsx), [RecordTableView.tsx](../../ui/src/components/records/RecordTableView.tsx), [RecordBoardView.tsx](../../ui/src/components/records/RecordBoardView.tsx), [RecordViewSettingsPopover.tsx](../../ui/src/components/records/RecordViewSettingsPopover.tsx), [RecordDatabaseDialogs.tsx](../../ui/src/components/records/RecordDatabaseDialogs.tsx), [RecordPrimitives.tsx](../../ui/src/components/records/RecordPrimitives.tsx), [RecordPropertyCell.tsx](../../ui/src/components/records/RecordPropertyCell.tsx). Tests: [RecordDatabases.test.tsx](../../ui/src/components/records/__tests__/RecordDatabases.test.tsx)

#### `schema-and-relations`

Capability ID: `records/schema-and-relations`.

Scope: ui
Storybook: Mount RecordTableView and RecordRelationPicker displaying typed live columns and linking or unlinking hydrated bidirectional target records across paired databases.
Production: POST/PATCH /api/companies/{companyId}/record-databases/{dbRef}/columns and POST/DELETE /api/companies/{companyId}/records/{recordId}/relations must atomically provision or archive paired relation columns and store canonical single-edge links without drift.
Sources: Source: [RecordPropertyCell.tsx](../../ui/src/components/records/RecordPropertyCell.tsx), [records-schema.ts](../../packages/shared/src/records-schema.ts), [records.ts](../../packages/db/src/schema/records.ts). Tests: [records-schema.test.ts](../../packages/shared/src/records-schema.test.ts), [records-board-cli.test.ts](../../cli/src/__tests__/records-board-cli.test.ts)

#### `record-documents-and-tasks`

Capability ID: `records/record-documents-and-tasks`.

Scope: ui
Storybook: Mount slide-over RecordDetailDrawer over a Table view and full-page RecordDetail (/records/item/:recordId) displaying two-column properties, bidirectional relation pills, linked tasks, and revisioned Markdown document preview and edit states.
Production: GET/PATCH /api/companies/{companyId}/records/{recordId}, PUT /document, and POST/DELETE /issues must lazily allocate revisioned documents, enforce expectedGeneration CAS, and maintain company-scoped issue links.
Sources: Source: [RecordPathRoute.tsx](../../ui/src/pages/RecordPathRoute.tsx), [RecordDetailContent.tsx](../../ui/src/components/records/RecordDetailContent.tsx), [RecordDocumentSection.tsx](../../ui/src/components/records/RecordDocumentSection.tsx). Tests: [RecordDatabases.test.tsx](../../ui/src/components/records/__tests__/RecordDatabases.test.tsx), [records-schema.test.ts](../../packages/shared/src/records-schema.test.ts)

#### `permissions-and-sharing`

Capability ID: `records/permissions-and-sharing`.

Scope: ui
Storybook: Mount DatabaseShareDialog, OpenDatabaseConfirmDialog, private database lock indicators, teammate and agent sharing controls, shared-agent residual memory caution, view-only reader enforcement, and redacted cross-database private relation chips.
Production: GET/PUT /api/companies/{companyId}/record-databases/{dbRef}/permissions must enforce company_open vs restricted accessMode, per-principal read/create/update/delete/manage_schema grants, and cross-database relation target redaction.
Sources: Source: [DatabaseShareDialog.tsx](../../ui/src/components/records/DatabaseShareDialog.tsx), [RecordDatabases.tsx](../../ui/src/pages/RecordDatabases.tsx), [RecordDatabaseDetail.tsx](../../ui/src/pages/RecordDatabaseDetail.tsx), [common.ts](../../server/src/services/records/common.ts), [records-hydrate.ts](../../server/src/services/records/records-hydrate.ts). Tests: [DatabaseShareDialog.test.tsx](../../ui/src/components/records/__tests__/DatabaseShareDialog.test.tsx), [records.test.ts](../../server/src/__tests__/records.test.ts)

#### `files-and-media`

Capability ID: `records/files-and-media`.

Scope: ui
Storybook: Mount Table view files & media thumbnails/chips, Kanban Board view with Card preview: Files & media (image and video covers), RecordMediaPreviewDialog lightbox/video player, RecordFilesCell file uploads and removals, and RecordDocumentSection inline Markdown images, playable videos, and file attachments.
Production: POST /api/companies/{companyId}/records/{recordId}/attachments, DELETE /api/companies/{companyId}/records/{recordId}/attachments/{assetId}, and GET /api/assets/{assetId}/content must persist record_attachments rows backed by shared assets, support HTTP Range video streaming, and enforce restricted-database read permissions.
Sources: Source: [RecordFilesCell.tsx](../../ui/src/components/records/RecordFilesCell.tsx), [RecordBoardView.tsx](../../ui/src/components/records/RecordBoardView.tsx), [RecordDocumentSection.tsx](../../ui/src/components/records/RecordDocumentSection.tsx), [records-attachments.ts](../../server/src/services/records/records-attachments.ts), [asset-content-access.ts](../../server/src/services/asset-content-access.ts). Tests: [DatabaseShareDialog.test.tsx](../../ui/src/components/records/__tests__/DatabaseShareDialog.test.tsx), [records.test.ts](../../server/src/__tests__/records.test.ts)
