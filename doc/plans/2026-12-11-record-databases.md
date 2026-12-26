# Record Databases — Structured Company State for Agents & Humans

**Status:** Implemented (`2026-12-11`)
**Scope:** Foundational **Databases & Records** layer (data model, live schema evolution, bidirectional relations, `files` & media attachments backed by `assets`, "Row = Document" bodies, task links, private databases & sharing permissions, always-on REST API / `pc records` CLI / SDK / sandbox bridges / Native Runner catalog, isolated browse-and-edit experimental screens inside Paperclip's Web UI behind `enableRecords`, and Storybook suites).
**Explicitly Deferred:** Declarative process controllers, reconciliation loops, judgment conditions/waivers, main sidebar navigation & cross-app component embedding, and migration of `external_objects` into Record Databases.

---

## 1. Problem & Core Thesis

Today in Paperclip, **tasks (`issues`) are the execution engine**, and almost all durable work output either lands in external systems (GitHub, Slack) or gets buried inside task comments and one-off task documents.

When an SEO agent finishes *"Research top 5 competitors"*, or a community agent triages 40 Discord messages, or a marketing lead plans a feature launch campaign, the company needs **persistent, structured domain state** that outlives individual tasks:

| Noun (**Record**) | Verb (**Task / `issue`**) |
| :--- | :--- |
| A `Competitor` (*LangGraph*) | *"Refresh Q4 feature comparison for LangGraph"* |
| A `SearchQuery` (*open source AI agent orchestration*) | *"Research search volume and SERP intent"* |
| A `BlogPost` (*How to run an autonomous company*) | *"Write first draft"*, *"Capture 2 UI screenshots"*, *"Fact-check claims"* |
| A `FeatureRequest` (*Aggregated from 5 Discord threads*) | *"Evaluate feasibility and scope MVP"* |
| A `Candidate` (*Senior Systems Engineer applicant*) | *"Review portfolio and draft screen notes"* |

**Tasks are imperatives; Records are persistent nouns.**

1. **Records are NOT `issues`:** Overloading `issues` with passive domain nouns collides with Paperclip's single-assignee / single-checkout execution invariants (`assignee_agent_id`, `checkout_run_id`, `claim_epoch`, watchdogs, tree holds) whenever zero tasks or multiple concurrent tasks act on the same noun, and pollutes task dependency trees (`parent_id`, `issue_relations`) with domain relationships.
2. **Every Record is a Structured Row + Optional Document Page ("Row = Page"):** Backing every record with a lazy-allocated row in `documents` gives every record Notion-style dual nature—typed tabular columns for filtering, sorting, Kanban boards, and idempotent agent upserts, plus a full revisioned Markdown body (`document_revisions` + `document_annotation_threads`) whenever prose, notes, or drafts live on that record.

---

## 2. Ubiquitous Language & Prompt Disambiguation

To feel immediately intuitive to non-technical business users while preventing coding agents from confusing workspace tables with PostgreSQL / SQL infrastructure (`pnpm db:*`, `pc db-backup`):

| Layer | Container Term | Item Term | Rationale |
| :--- | :--- | :--- | :--- |
| **Human Web UI** | **Databases** | **Records** | "Databases" naturally hold multiple views (*Table view*, *Board view*, avoiding *"Table's Table view"*), while "Records" works cleanly across tables, Kanban cards, and metric entries (avoiding calling a metric entry a *"Page"* or a Kanban card a *"Row"*). |
| **CLI (`pc`)** | `pc records db ...` | `pc records ...` | Everything nests under `pc records`, leaving `pc db-*` exclusively for PostgreSQL backups and ops. |
| **REST API & Agent Tools** | `record-databases` / `*_record_database` | `records` / `*_record` | Tool descriptions explicitly state: *"Paperclip Record Database — a structured company table of business records, not an application SQL database."* |
| **Drizzle & TypeScript** | `recordDatabases`, `recordColumns` (`RecordDatabase`) | `records` (`CompanyRecord`) | `CompanyRecord` avoids shadowing TypeScript's built-in `Record<K, V>` utility type. |

---

## 3. Design Mandates & Non-Goals

### Mandates
1. **Company-scoped & sleep-aware:** Every table carries `company_id` and enforces company boundaries (`rules/company-scope-exceptions.mdc`, `rules/api-route-expectations.mdc`). Zero background polling loops (`rules/sleep-aware-background-work.mdc`).
2. **UI-aware column types with stable IDs and live schema evolution:** Columns have immutable UUIDs (`columnId`) and mutable `key`/`name`. Renaming a column or select option is an `O(1)` metadata edit that never rewrites existing rows or orphans agent scripts. Runtime validation and JSON Schema introspection are **derived** from column definitions.
3. **Automatic bidirectional relations:** Adding a `relation` column from Database A to Database B atomically provisions the paired reverse `relation` column on Database B, backed by canonical single-edge storage so both directions stay consistent without double-writes or drift.
4. **Zero-ceremony lazy slash-path folders:** Matching Channels (`channels.path`), databases are addressed by slash-paths (`competitors`, `aeo/competitors`, `aeo/backlinks`, `hiring/candidates`) without pre-creating folder rows. Subtree queries (`aeo/`) and UI folder trees/breadcrumbs derive automatically from path prefixes.
5. **First-class idempotency & optimistic concurrency:** Databases support configurable natural keys (`naturalKeyColumnIds`) plus explicit per-record keys (`recordKey` / `externalRef`) for idempotent `upsert`, alongside monotonic `generation` Compare-And-Swap (`expectedGeneration`) on updates.
6. **Permissions built in, open by default:** CRUD + `manage_schema` checks exist from day one and default to enabled for all company users and agents, ready for enterprise policy tightening (including folder-prefix scoping like `aeo/*`) without retrofitting routes.
7. **Online-compatible migrations:** All schema additions are net-new tables (`CREATE TABLE`) with zero locking `ALTER`s on existing hot tables (`issues`, `documents`, `companies`), classifying cleanly as `online_compatible` per `doc/DATABASE.md`.

### Explicit Non-Goals (V1)
- **No touchpoint with `cases` or `pipelines`:** Both are deprecated and scheduled for removal separately; Record Databases share zero code or tables with them.
- **No `external_objects` migration yet:** `records` includes `external_ref` columns/indexes so external PRs, deployments, and links can migrate cleanly once Record Databases mature, without disturbing `external_objects` today.
- **No main sidebar entry or cross-app UI embedding yet:** The UI screens live inside Paperclip's existing `ui/` web app behind the `enableRecords` experimental setting at `/<companyPrefix>/records`, isolated from primary navigation and existing Task/Project/Responsibility screens until higher-level workflows land.
- **No workflow controller / condition reconciler yet:** Those build on top of this state layer in a subsequent plan.

---

## 4. Data Model (`packages/db/src/schema/records.ts`)

### 4.1 `record_databases`
Defines a company-scoped database container, organized via lazy slash-path folders.

- `id`: `uuid` PK
- `company_id`: `uuid` NOT NULL FK → `companies.id` (`ON DELETE CASCADE`)
- `path`: `text` NOT NULL — Lazy folder slash-path (`^[a-z0-9][a-z0-9_-]*(/[a-z0-9][a-z0-9_-]*)*$`, max 4 segments, e.g. `competitors`, `aeo/competitors`, `aeo/backlinks`, `hiring/candidates`), unique per company (`WHERE archived_at IS NULL`).
  - Reserved root segment `item` is disallowed so `/<companyPrefix>/records/item/:recordId` never collides with a database or folder path.
  - Enforces POSIX-style prefix exclusivity: `aeo/competitors` cannot coexist with a leaf database literally at `aeo`, ensuring every path prefix is unambiguously either a folder or a database.
- `name`: `text` NOT NULL — Human display title (`"Search Queries"`)
- `singular_name`: `text` — Optional singular noun for UI actions (`"Search Query"`, defaults to `"record"`)
- `description`: `text`
- `icon`: `text` — Semantic icon key (no raw hex/emoji mandate)
- `instructions`: `text` — Standing guidance shown to agents inspecting or maintaining this database (e.g., deduplication rules, quality bar, what belongs here)
- `use_title_in_natural_key`: `boolean` NOT NULL DEFAULT `false`
- `natural_key_column_ids`: `jsonb` (`string[]`, default `[]`) — Ordered list of `record_columns.id`s that, optionally combined with `title`, compute `records.natural_key_hash` for automatic `upsert`
- `access_mode`: `text` NOT NULL DEFAULT `'company_open'` (`'company_open' | 'restricted'`)
  - In `'company_open'` (default), all company members and company agents have `read`, `create`, `update`, `delete`, and `manage_schema` unless overridden.
  - In `'restricted'`, explicit grants in `record_database_permissions` govern access.
- `schema_version`: `integer` NOT NULL DEFAULT `1` — Incremented on every column addition/modification/archive
- `created_by_user_id`: `text`, `created_by_agent_id`: `uuid` FK → `agents.id` (`ON DELETE SET NULL`)
- `archived_at`: `timestamptz`
- `created_at`, `updated_at`: `timestamptz` NOT NULL DEFAULT `now()`

### 4.2 `record_columns`
Defines typed columns with stable IDs for live schema evolution.

- `id`: `uuid` PK — Immutable storage key inside `records.values`
- `company_id`: `uuid` NOT NULL FK → `companies.id` (`ON DELETE CASCADE`)
- `database_id`: `uuid` NOT NULL FK → `record_databases.id` (`ON DELETE CASCADE`)
- `key`: `text` NOT NULL — Mutable agent-friendly slug (`estimated_monthly_volume`), unique per `(database_id, key) WHERE archived_at IS NULL`
- `name`: `text` NOT NULL — Display header (`"Est. Monthly Volume"`)
- `description`: `text` — Optional field-level hint for humans and agents
- `kind`: `text` NOT NULL — One of:
  - `'text'` — `config: { multiline?: boolean }`
  - `'number'` — `config: { format?: 'plain' | 'integer' | 'percent' | 'currency', currencyCode?: string, precision?: number }`
  - `'boolean'` — Checkbox (`true` / `false`)
  - `'select'` — `config: { options: Array<{ id: string; key: string; label: string; tone?: RecordOptionTone }> }`
  - `'multi_select'` — `config: { options: Array<{ id: string; key: string; label: string; tone?: RecordOptionTone }> }`
  - `'status'` — Grouped lifecycle/status chip (`config: { options: Array<{ id: string; key: string; label: string; group: 'not_started' | 'active' | 'done' | 'cancelled'; tone?: RecordOptionTone }>, defaultOptionId?: string }`)
  - `'date'` — ISO-8601 date or timestamp (`config: { includeTime?: boolean }`)
  - `'url'` — Validated HTTP(S) URL
  - `'email'` — Email string
  - `'user'` — Company user ID(s) (`config: { multiple?: boolean }`)
  - `'agent'` — Company agent ID(s) (`config: { multiple?: boolean }`)
  - `'relation'` — Automatic two-way relation (`config: { cardinality: 'one' | 'many' }`, plus relational columns below)
  - `'json'` — Arbitrary JSON object/array escape hatch
- `config`: `jsonb` NOT NULL DEFAULT `{}`
- `required`: `boolean` NOT NULL DEFAULT `false`
- `position`: `integer` NOT NULL DEFAULT `0`
- **Bidirectional relation metadata (populated when `kind = 'relation'`):**
  - `relation_target_database_id`: `uuid` FK → `record_databases.id` (`ON DELETE CASCADE`)
  - `paired_column_id`: `uuid` FK → `record_columns.id` (`ON DELETE SET NULL`)
  - `is_canonical_edge_owner`: `boolean` NOT NULL DEFAULT `false` — Exactly one column of every paired relation (`A` ↔ `B`) has `is_canonical_edge_owner = true`; `record_relations` stores edges once against that canonical column ID.
- `archived_at`: `timestamptz` — Soft-archiving hides the column from active schema/views without destroying historical JSONB values, making accidental agent edits reversible.
- `created_at`, `updated_at`: `timestamptz` NOT NULL DEFAULT `now()`

### 4.3 `records`
Persists individual records inside a database.

- `id`: `uuid` PK
- `company_id`: `uuid` NOT NULL FK → `companies.id` (`ON DELETE CASCADE`)
- `database_id`: `uuid` NOT NULL FK → `record_databases.id` (`ON DELETE CASCADE`)
- `title`: `text` NOT NULL — Primary "Name" column of every record (GIN trigram index for fast search)
- `values`: `jsonb` (`Record<string, unknown>`, default `{}`) — Keyed by immutable `record_columns.id` (for `select`/`multi_select`/`status`, stores immutable option `id`s; relation edges live in `record_relations`)
- `record_key`: `text` — Optional explicit caller-supplied natural/idempotency key (e.g. `"langgraph"`), unique per `(database_id, record_key) WHERE archived_at IS NULL AND record_key IS NOT NULL`
- `natural_key_hash`: `text` — Server-computed SHA-256 over canonicalized `(useTitleInNaturalKey ? title : null, ...naturalKeyColumnIds)` whenever the database defines a natural key and all constituent fields are non-null; unique per `(database_id, natural_key_hash) WHERE archived_at IS NULL AND natural_key_hash IS NOT NULL`
- `document_id`: `uuid` UNIQUE FK → `documents.id` (`ON DELETE SET NULL`) — **Lazy-allocated** on first non-empty markdown body write so every record is seamlessly a rich revisioned Paperclip Document ("Row = Page") without creating empty revision rows for purely tabular records
- **Optional external identity (future-proofing for `external_objects` convergence):**
  - `external_provider`: `text` (e.g. `'github'`, `'gmail'`, `'discord'`)
  - `external_object_type`: `text` (e.g. `'pull_request'`, `'thread'`)
  - `external_id`: `text`
  - `external_url`: `text`
  - `external_synced_at`: `timestamptz`
  - Partial unique index on `(database_id, external_provider, external_object_type, external_id) WHERE archived_at IS NULL AND external_provider IS NOT NULL AND external_id IS NOT NULL`
- `generation`: `integer` NOT NULL DEFAULT `1` — Incremented on every mutation (properties, title, relations, body, archive state) for Compare-And-Swap (`expectedGeneration`)
- `position`: `integer` NOT NULL DEFAULT `0`
- `created_by_user_id`: `text`, `created_by_agent_id`: `uuid` FK → `agents.id` (`ON DELETE SET NULL`)
- `updated_by_user_id`: `text`, `updated_by_agent_id`: `uuid` FK → `agents.id` (`ON DELETE SET NULL`)
- `archived_at`: `timestamptz`
- `created_at`, `updated_at`: `timestamptz` NOT NULL DEFAULT `now()`

### 4.4 `record_relations`
Canonical single-edge table for automatic bidirectional relations.

- `id`: `uuid` PK
- `company_id`: `uuid` NOT NULL FK → `companies.id` (`ON DELETE CASCADE`)
- `canonical_column_id`: `uuid` NOT NULL FK → `record_columns.id` (`ON DELETE CASCADE`) — Must reference the `is_canonical_edge_owner = true` side of the relation pair
- `from_record_id`: `uuid` NOT NULL FK → `records.id` (`ON DELETE CASCADE`) — Record belonging to `canonical_column.database_id`
- `to_record_id`: `uuid` NOT NULL FK → `records.id` (`ON DELETE CASCADE`) — Record belonging to `canonical_column.relation_target_database_id`
- `from_position`: `integer` NOT NULL DEFAULT `0`
- `to_position`: `integer` NOT NULL DEFAULT `0`
- `created_by_user_id`: `text`, `created_by_agent_id`: `uuid` FK → `agents.id` (`ON DELETE SET NULL`)
- `created_at`: `timestamptz` NOT NULL DEFAULT `now()`
- **Constraints & Indexes:**
  - `UNIQUE (canonical_column_id, from_record_id, to_record_id)`
  - Forward lookup index: `(company_id, canonical_column_id, from_record_id, from_position)`
  - Reverse lookup index: `(company_id, canonical_column_id, to_record_id, to_position)`
  - Self-relations (e.g. `Parent Topic` ↔ `Subtopics` on the same database) use two paired columns on the same `database_id` with identical single-edge mechanics.

### 4.5 `record_issue_links`
Bridges Records (nouns) and Tasks (`issues`, verbs).

- `id`: `uuid` PK
- `company_id`: `uuid` NOT NULL FK → `companies.id` (`ON DELETE CASCADE`)
- `record_id`: `uuid` NOT NULL FK → `records.id` (`ON DELETE CASCADE`)
- `issue_id`: `uuid` NOT NULL FK → `issues.id` (`ON DELETE CASCADE`)
- `relationship`: `text` NOT NULL DEFAULT `'related'` (`'related' | 'work' | 'origin' | 'output'`)
- `note`: `text`
- `created_by_user_id`: `text`, `created_by_agent_id`: `uuid` FK → `agents.id` (`ON DELETE SET NULL`)
- `created_at`: `timestamptz` NOT NULL DEFAULT `now()`
- `UNIQUE (record_id, issue_id)` + indexes on `(company_id, record_id)` and `(company_id, issue_id)`.

### 4.6 `record_views`
Persists saved Table and Board views per database.

- `id`: `uuid` PK
- `company_id`: `uuid` NOT NULL FK → `companies.id` (`ON DELETE CASCADE`)
- `database_id`: `uuid` NOT NULL FK → `record_databases.id` (`ON DELETE CASCADE`)
- `name`: `text` NOT NULL (`"All Records"`, `"By Status"`)
- `layout`: `text` NOT NULL DEFAULT `'table'` (`'table' | 'board'`)
- `group_by_column_id`: `uuid` FK → `record_columns.id` (`ON DELETE SET NULL`) — Required/used when `layout = 'board'` (any `'status'` or `'select'` column)
- `filters`: `jsonb` (`RecordFilterClause[]`, default `[]`)
- `sorts`: `jsonb` (`RecordSortClause[]`, default `[]`)
- `visible_column_ids`: `jsonb` (`string[] | null`, default `null` = all active columns in `position` order)
- `position`: `integer` NOT NULL DEFAULT `0`
- `is_default`: `boolean` NOT NULL DEFAULT `false`
- `created_at`, `updated_at`: `timestamptz` NOT NULL DEFAULT `now()`

### 4.7 `record_database_permissions`
Granular overrides when `access_mode = 'restricted'` (or explicit denials/grants added later).

- `id`: `uuid` PK
- `company_id`: `uuid` NOT NULL FK → `companies.id` (`ON DELETE CASCADE`)
- `database_id`: `uuid` NOT NULL FK → `record_databases.id` (`ON DELETE CASCADE`)
- `principal_type`: `text` NOT NULL (`'user' | 'agent' | 'role'`)
- `principal_id`: `text` NOT NULL
- `can_read`: `boolean` NOT NULL DEFAULT `true`
- `can_create`: `boolean` NOT NULL DEFAULT `true`
- `can_update`: `boolean` NOT NULL DEFAULT `true`
- `can_delete`: `boolean` NOT NULL DEFAULT `true`
- `can_manage_schema`: `boolean` NOT NULL DEFAULT `false`
- `created_at`, `updated_at`: `timestamptz` NOT NULL DEFAULT `now()`
- `UNIQUE (database_id, principal_type, principal_id)`

---

## 5. Key Runtime Mechanics (`packages/shared` & `server/src/services/records.ts`)

### 5.1 Dual Key/ID Ergonomics & Derived JSON Schema
Agents shouldn't have to memorize column UUIDs, while storage must never break when columns or select options are renamed:
- **On write (`create`, `upsert`, `update`):** Callers supply `properties` keyed by either column `key` (`"estimated_monthly_volume": 2400`, `"status": "tracking"`) or column `id`. For `select` / `multi_select` / `status`, callers can pass option `key`, `id`, or exact `label`; for `relation`, callers pass an array (or single ID/key when `cardinality = 'one'`) of target record IDs or `recordKey`s.
- **Validation & Normalization:** A pure compiler in `packages/shared/src/records-schema.ts` validates incoming properties against active `record_columns`, resolves keys → immutable `columnId`s and option `id`s, validates referenced `user`/`agent`/`record` IDs belong to the same `companyId`, and produces actionable field-path errors (`400 invalid_record_properties`).
- **On read:** Record payloads return both `properties` (keyed by current column `key`, with human/agent-friendly option keys and hydrated relation summaries `{ id, recordKey, title }`) and `rawValues` (keyed by `columnId` for lossless UI cell editors), plus `derivedJsonSchema` on database detail responses.

### 5.2 Live Schema Evolution
- **Adding a column:** Appends a `record_columns` row and bumps `schema_version`. If `kind = 'relation'`, atomically creates the paired reverse `record_columns` row on `relation_target_database_id` (defaulting reverse `name`/`key` from the source database's plural `name` / leaf `path` segment, collision-suffixed if needed).
- **Renaming a column or option:** Updates `name`/`key` in place without rewriting `records`. If `key` changes, active agents immediately see the new key in `derivedJsonSchema`.
- **Adding/editing select or status options:** Appends or updates options preserving existing option `id`s.
- **Archiving/restoring a column:** Sets `archived_at` (and simultaneously archives `paired_column_id` if `kind = 'relation'`). Existing values stay intact for restore.

### 5.3 First-Class `upsert` & `expectedGeneration` CAS
`upsertRecord` resolves an existing non-archived record in priority order:
1. Explicit `id` (if provided)
2. Explicit `recordKey` (if provided)
3. `externalRef` (`provider + objectType + externalId`, if provided)
4. Computed `naturalKeyHash` (when the database configures `useTitleInNaturalKey` and/or `naturalKeyColumnIds`)

If matched:
- Merges `properties` (patch semantics by default; explicit `null` clears a column; relation columns replace or support `add`/`remove` link operations), updates `body` if supplied, increments `generation`, and returns `{ record, created: false }`.
- If `expectedGeneration` is supplied and mismatches `records.generation`, fails closed with `409 record_generation_conflict` returning the current record snapshot.

If unmatched:
- Inserts the row at `generation = 1` (allocating a `documents` row only if `body` is non-empty) and returns `{ record, created: true }`.
- Concurrent races on unique `record_key`, `natural_key_hash`, or `external_ref` catch Postgres `23505` / use `ON CONFLICT` retry inside a savepoint so parallel agents upserting the same competitor or search query never 500.

### 5.4 Structured Querying, Filtering & Sorting
`queryRecords` supports structured server-side filtering and cursor pagination:
- `search`: Trigram match across `records.title` and optionally joined `documents.latest_body`
- `filters`: Typed predicates on `title`, built-in metadata (`createdAt`, `updatedAt`, `recordKey`, `hasLinkedTasks`), single/multi relation membership (`relation contains <recordId>`), and JSONB column values (`eq`, `neq`, `in`, `contains`, `gt`, `gte`, `lt`, `lte`, `is_empty`, `is_not_empty`) using safe parameterized SQL casts
- `sorts`: Multi-column sort by `position`, `title`, `updatedAt`, `createdAt`, or typed column value
- `includeBody`: `boolean` (defaults to `false` on list queries for low payload cost; `true` on `getRecord`)
- `limit` (default `50`, max `200`) + keyset `cursor`.

---

## 6. API, CLI & Agent Tool Surfaces

### 6.1 Experimental Web UI Gate & Always-On Agent APIs
- Add `enableRecords: boolean` (default `false`) to `packages/shared/src/types/instance.ts`, `validators/instance.ts`, `feature-catalog.ts`, `server/src/services/instance-settings.ts`, and `ui/src/pages/InstanceExperimentalSettings.tsx`.
- **`enableRecords` gates ONLY the human Web UI (`RecordsExperimentalGate` on `/<companyPrefix>/records*`).** All agent functionality — `/api/companies/:companyId/record-databases*`, `/api/companies/:companyId/records*`, `/api/issues/:issueId/records`, `pc records` CLI, `@paperclipai/shared/sdk` (`board.records`), sandbox callback bridges, and Native Runner `search_api` / `call_api` — remains **always active** even when `enableRecords` is `false`, enforcing company access (`assertCompanyAccess`), database permissions (`assertDatabasePermission`), and `logActivity` mutations.

### 6.2 REST Endpoints (`server/src/routes/records.ts` + OpenAPI)
All database `:dbRef` parameters accept either `database.id` (UUID) or URL-encoded `database.path` (e.g. `aeo%2Fcompetitors` or `competitors`) within a company scope:

- **Databases & Schema**
  - `GET /api/companies/:companyId/record-databases` — List databases (`?prefix=aeo/` filters to a folder subtree, matching Channels' trailing-`/` convention; includes active column definitions, derived folder prefixes, record counts, default view)
  - `POST /api/companies/:companyId/record-databases` — Create database at `path` (lazily establishing any folder prefixes, with initial columns, optional `naturalKeyColumns`, `instructions`, and auto-seeded default Table view + Board view if a `status` column exists)
  - `GET /api/companies/:companyId/record-databases/:dbRef` — Get database + columns + views + `derivedJsonSchema`
  - `PATCH /api/companies/:companyId/record-databases/:dbRef` — Update metadata, move/rename `path`, `instructions`, `naturalKeyColumns`, `accessMode`
  - `POST /api/companies/:companyId/record-databases/folders/rename` — Atomic bulk prefix move/rename (`fromPrefix: "aeo"`, `toPrefix: "growth"`) updating matching `path`s in one transaction without changing database UUIDs
  - `POST /api/companies/:companyId/record-databases/:dbRef/columns` — Add column (auto-creates paired reverse column when `kind = 'relation'`)
  - `PATCH /api/companies/:companyId/record-databases/:dbRef/columns/:colRef` — Rename/reconfigure/reorder/archive/restore column
  - `GET/POST /api/companies/:companyId/record-databases/:dbRef/views` (`PATCH /views/:viewId`, `DELETE /views/:viewId`)
  - `GET/PUT /api/companies/:companyId/record-databases/:dbRef/permissions`
- **Records, Documents, Relations & Task Links**
  - `GET /api/companies/:companyId/record-databases/:dbRef/records` — Simple query params (`?q=...&status=...&limit=50&cursor=...`)
  - `POST /api/companies/:companyId/record-databases/:dbRef/records/query` — Structured filter/sort query body
  - `POST /api/companies/:companyId/record-databases/:dbRef/records` — Create record
  - `POST /api/companies/:companyId/record-databases/:dbRef/records/upsert` — Idempotent upsert
  - `GET /api/companies/:companyId/records/:recordId` — Full record detail (properties, markdown `body` + revision metadata, bidirectional relations, linked `issues`)
  - `PATCH /api/companies/:companyId/records/:recordId` — Partial property/title/body update with optional `expectedGeneration`
  - `PUT /api/companies/:companyId/records/:recordId/document` — Create/update markdown page body (creates `documents` + `document_revisions` revision atomically)
  - `POST /api/companies/:companyId/records/:recordId/relations` / `DELETE ...` — Link or unlink related records on any relation column
  - `POST /api/companies/:companyId/records/:recordId/issues` / `DELETE /api/companies/:companyId/records/:recordId/issues/:issueId` — Link/unlink a Paperclip task (`issue`), plus `GET /api/issues/:issueId/records` so task views/agents can list records linked to the current task.

### 6.3 CLI (`pc records ...` in `cli/src/commands/board/records.ts`)
Zero-ceremony CLI using automatic default company resolution (`--company` optional, `--json` supported everywhere). Record lookups take `<database-path> <record-key-or-id>` (or a single `<record-uuid>`) so slashes in folder paths (`aeo/blog-posts`) never collide with record keys:

```bash
# 1. Define, browse & evolve Record Databases inside lazy slash-path folders
pc records db list               # all databases + folder summary
pc records db list aeo/          # subtree filter: only databases under aeo/

pc records db create aeo/search-queries --name "Search Queries" \
  --column "intent:select=informational,commercial,transactional" \
  --column "volume:number" \
  --column "current_rank:number" \
  --column "status:status=candidate,tracking,paused,won" \
  --natural-key title \
  --instructions "Track target SEO/AEO queries, monthly volume, and ranking progress."

pc records db create aeo/blog-posts --name "Blog Posts" \
  --column "status:status=idea,drafting,in_review,published" \
  --column "target_queries:relation=aeo/search-queries:many"
# -> Automatically creates reverse relation column `blog_posts` on `aeo/search-queries`!

pc records db add-column aeo/search-queries "target_rank:number"

# 2. Idempotent Upsert, Update (with CAS), and Markdown Page Body
pc records upsert aeo/search-queries \
  --title "open source AI agent orchestration" \
  --set intent=commercial --set volume=2400 --set current_rank=18 --set status=tracking

pc records upsert aeo/blog-posts \
  --key autonomous-company-guide \
  --title "How to run an autonomous software company" \
  --set status=drafting \
  --set target_queries="open source AI agent orchestration" \
  --body-file ./draft.md \
  --task PAP-142

# 3. Query, Inspect, Link
pc records list aeo/search-queries --where "status=tracking" --sort "-volume"
pc records get aeo/blog-posts autonomous-company-guide
pc records link aeo/blog-posts autonomous-company-guide --task PAP-145
```

### 6.4 Native Runner & SDK Integration
1. **OpenAPI & `runner-api-catalog.ts`:** Register all `/record-databases` and `/records` operations in `server/src/routes/openapi.ts` with clear synonyms and prompt-safe descriptions (`record_database`, *"Structured company record database, not a SQL database"*) so agents using `paperclip_api` discover and call them naturally.
2. **TypeScript SDK (`@paperclipai/shared/sdk`):** Expose `board.records.databases.*` and `board.records.*` (`list`, `query`, `get`, `create`, `upsert`, `update`, `setBody`, `linkRecords`, `linkTask`).

---

## 7. Experimental Web UI & Storybook (`ui/`)

Built **directly inside Paperclip's `ui/` web app** (`App.tsx` board routes, sharing Paperclip's app shell, tokens, and Document editor)—never a separate standalone web app. It is **isolated** in the sense that only these screens appear behind the `enableRecords` experimental flag, with no main sidebar entry and no record widgets embedded into existing Task, Project, or Responsibility pages yet. Follows `DESIGN.md` strictly (token-only styling from `ui/src/index.css`, semantic status hues for `status` groups, monospace tokens for paths/keys/counts/generations/timestamps, and proportional collection rendering per `rules/ui-render-cost.mdc`):

1. **Experimental Toggle & Gate:**
   - Add **"Record Databases"** toggle (`enableRecords`) in `InstanceExperimentalSettings.tsx` with a direct *"Open Databases"* link when enabled.
   - Wrap routes in `RecordsExperimentalGate`:
     - `/<companyPrefix>/records` → `RecordDatabasesPage` (all folders & root databases)
     - `/<companyPrefix>/records/item/:recordId` → Full-page `RecordDetailPage` (with full folder/database breadcrumbs)
     - `/<companyPrefix>/records/*` → Resolves cleanly against active paths: renders `RecordDatabasesPage` scoped to that folder when the splat matches a folder prefix (e.g. `/PAP/records/aeo`), or `RecordDatabaseDetailPage` when it matches a database `path` (e.g. `/PAP/records/aeo/competitors`, with `?record=<recordId>` opening the detail drawer)
2. **Databases Index & Lazy Folder Navigation (`/records` and `/records/<folder>`):**
   - Derives the folder tree directly from `database.path`—no empty-folder management overhead.
   - Left folder rail / collapsible folder groups (`All`, `aeo/`, `hiring/`, ungrouped) + breadcrumb header (`Databases / aeo`), with inline folder rename and database move (`path` edit).
   - Clean list/grid of databases showing name, `path` (monospace), description, record count, column count, last updated, and **`+ New database`** dialog (featuring a Folder combobox that autocompletes existing folder prefixes or accepts a new folder name, following `DESIGN.md` shared form footer rules).
3. **Database View (`/records/<databasePath>`):**
   - Header with breadcrumb (`Databases / aeo / Search Queries`), inline description/agent instructions disclosure, saved view tabs (**Table** | **Board** + `+ View`), quick search, filter/sort bar, **`+ Add column`** popover (supporting all column kinds including automatic two-way **Relation** picker), and **`+ New record`**.
   - **Table View:** Dense, scannable grid with inline cell editors (`text`, `number`, `checkbox`, `select`/`status` badge pickers, `date`, `url`, `relation` record chips, linked-task count badge) and row click to open the Record drawer.
   - **Board View:** Kanban columns grouped by any `status` or `select` column, showing key property chips on cards, quick move between columns, and `+ New` inside any group.
4. **Record Detail Drawer / Page ("Row = Page"):**
   - Editable record title + metadata bar (`path`, `recordKey`, `generation`, external link badge if `externalRef` is set, open full-page toggle).
   - **Properties grid:** Two-column property list for all active columns (including clickable bidirectional relation pills that navigate to related records).
   - **Linked Tasks section:** Shows linked Paperclip tasks (`PAP-142`, status badge, assignee) with quick link-existing-task / `+ New task for this record` action.
   - **Document Body editor:** Reuses Paperclip's Markdown document viewer/editor backed by `records.documentId` (`documents` + revision badge/history).
5. **Storybook Coverage (`ui/storybook/stories/records/`):**
   - Even while gated behind `enableRecords` in the running app, publish Storybook stories rendering the real `ui/` pages and drawers against fixture APIs (following `maps/storybook-map/README.md` with `parameters.paperclip` annotations and running `node scripts/storybook-catalog.mjs`):
     - **Databases index & folder tree** (empty state, nested `aeo/` and `hiring/` folder navigation, folder rename/move, `+ New database` modal with folder picker)
     - **Database Table view** (typed column cells, inline editing, filter/sort bar, `+ Add column` with bidirectional relation setup)
     - **Database Board view** (Kanban grouping by `status`/`select` column, card properties, moving cards)
     - **Record detail drawer & full page** (properties grid, bidirectional relation chips, linked tasks, and Markdown document body)

---

## 8. Phased Implementation Plan

Each phase is independently verifiable via `pnpm verify` and narrow integration tests (`rules/test-budget.mdc`):

### Phase 1: Schema, Migration & Shared Validation Compiler
- Add `packages/db/src/schema/records.ts`, export from `packages/db/src/schema/index.ts`, and generate an `online_compatible` Drizzle migration (`pnpm db:generate` + `check:migrations`).
- Add `enableRecords` to shared instance settings types, validators, and feature catalog.
- Build `packages/shared/src/types/records.ts`, `validators/records.ts`, and `records-schema.ts` (column definitions, key/ID normalization, natural-key canonical hashing, and `deriveRecordDatabaseJsonSchema`).
- **Tests:** Pure unit tests for column validation, live rename invariance, natural-key hashing, and derived JSON Schema output.

### Phase 2: Core `recordsService` & REST API (`server/`)
- Implement `server/src/services/records.ts`:
  - Database CRUD + lazy slash-path folder prefix validation/subtree filtering/bulk folder rename + live column evolution + automatic bidirectional `relation` pair creation/archival
  - Record `create`, `upsert` (concurrency-safe), `get`, `query` (filters/sorts/cursor), `update` (`expectedGeneration` CAS), `archive`
  - Lazy `documents` creation & revision updates on markdown body writes
  - Canonical single-edge `record_relations` read/write from both forward and reverse columns
  - `record_issue_links` CRUD + `record_views` + `record_database_permissions` (`company_open` default + `restricted` override enforcement)
- Expose `server/src/routes/records.ts`, wire into `server/src/app.ts` and `server/src/routes/openapi.ts`, with `assertCompanyAccess`, `enableRecords` gate, and `logActivity`.
- **Tests:** One cohesive embedded-Postgres integration suite (`server/src/__tests__/records.test.ts`) covering schema evolution, bidirectional relations (forward + reverse + self-relation), idempotent `upsert`, `409` generation CAS conflict, lazy document revisions, task links, company isolation, and `restricted` permission denials.

### Phase 3: Agent Tooling — `pc records` CLI, SDK & Runner Catalog
- Add `board.records` client to `packages/shared/src/sdk` (`paperclipai/sdk`).
- Add `pc records` command family (`db list|create|get|add-column|update-column`, `list|query|get|create|upsert|update|link|unlink`) in `cli/src/commands/board/records.ts`.
- Verify OpenAPI discovery & prompt-safe descriptions in `server/src/services/native-runtime/runner-api-catalog.ts` (`runner-api-catalog.test.ts`).
- **Tests:** CLI + SDK + Runner catalog tests proving agents discover `record-databases` without SQL ambiguity and can create a schema, upsert rows, link relations, attach a task, and update a record's markdown body end-to-end.

### Phase 4: Experimental Web UI & Storybook (`ui/`)
- Add `enableRecords` toggle in `InstanceExperimentalSettings.tsx`, `RecordsExperimentalGate`, and `ui/src/api/records.ts`.
- Build `RecordDatabasesPage`, `RecordDatabaseDetailPage` (**Table View** + **Board View** + inline property editors + `+ Add column` modal), and `RecordDetailDrawer` / `RecordDetailPage` (properties + bidirectional relation pickers + linked tasks + Markdown document body) inside Paperclip's `ui/` app.
- Add Storybook suites under `ui/storybook/stories/records/` for all views/states with `parameters.paperclip` metadata and refresh `node scripts/storybook-catalog.mjs`.
- **Tests:** UI component & render-cost tests (`ui/src/...`), Storybook catalog check, and `DESIGN.md` token gate verification.

---

## 9. How This Sets Up Future Layers (Without Rework)

1. **`external_objects` convergence:** Any connector (GitHub PRs, Linear issues, Vercel deployments, Gmail threads) can provision a system/connector `record_database` and `upsert` via `externalRef`, immediately gaining table/board views, relations, task links, and rich notes.
2. **Responsibilities & Playbooks:** A Responsibility (*"Organic Discovery"*, *"Senior Engineer Hiring"*, *"Discord Triage"*) will simply link to the `record_databases` it governs (`responsibility_links`), rendering those databases as tabs right inside the Responsibility workspace (just like Turn 3's *"Queries | Content | Backlinks | Competitors"* mockup).
3. **Controllers & Conditions:** Because every record already has `generation`, structured columns, bidirectional relations, `document_revisions`, and `record_issue_links`, a future reconciler (`tasks.ensure` + recorded `conditions`) layers cleanly on top without changing a single `records` table invariant.
