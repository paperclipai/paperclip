---
name: paperclip-records
description: "Read, query, idempotently upsert, link, attach media to, and evolve Paperclip Record Databases using built-in Native Runner record tools (list_record_databases, upsert_record, query_records, update_record, attach_record_file). Use whenever an agent works with structured company records."
---

# Operate Paperclip Record Databases

Use Paperclip's **built-in Record Database agent tools** to store, query, link, and evolve durable company nouns — such as campaigns, deliverables, competitors, search queries, pull requests, candidates, support requests, and deduplicated error groups.

- **Terminology:** A **Record Database** is a company-scoped structured business tracker organized at a slash-path like `aeo/queries` or `marketing/campaigns` — **not** Paperclip's underlying PostgreSQL database.
- **Always available to agents:** All built-in Record Database tools work even when the experimental human Web UI toggle (`enableRecords`) is off.
- **Designing a new workflow model with a human?** Load the sibling **`paperclip-model-records-interview`** skill first.
- **Coordinating requirements, reviews, gates, event-driven routines, or task frontiers across records?** Load the sibling **`paperclip-workflow-coordination`** skill (`upsert_requirement`, `set_record_requirements`, `inspect_work_frontier`, `create_coordinated_tasks`). Use *this* skill for Record Database CRUD, schema evolution, queries, and media attachments.

---

## 1. Built-In Agent Tools (Primary Entrypoint)

Always use Paperclip's **dedicated Native Runner tools** rather than shelling out to `npx paperclipai` or raw `curl`. (If a tool is not yet loaded in lazy capability mode, call `discover_capabilities` with `{ "namespace": "records", "query": "records" }`.)

| Built-In Tool | Mode | When to Use |
| --- | --- | --- |
| **`list_record_databases`** | Read (`ask`/`planning`/`standard`) | List the company's slash-path folder tree (`marketing/`, `aeo/`, `eng/`, `hiring/`) and existing Record Databases (`prefix`, `search`). |
| **`get_record_database`** | Read (`ask`/`planning`/`standard`) | Inspect a database's live columns, select/status options, paired relations, views, natural keys, permissions, and standing `instructions`. |
| **`create_record_database`** | Write (`standard`) | Create a new database at a `folder/slug` path with typed `columns`, `naturalKeyColumns` / `useTitleInNaturalKey`, `instructions`, and `accessMode` / `permissions`. |
| **`update_record_database`** | Write (`standard`) | Update metadata/path/instructions/archive, add or modify `columns` (including bidirectional relations), configure Table/Board `views`, update `permissions`, or `renameFolder`. |
| **`query_records`** | Read (`ask`/`planning`/`standard`) | Search, filter, sort, and paginate records in `database` — **or** omit `database` (`{}` or `{ "taskId": "..." }`) to list records linked to the active/specified task. |
| **`get_record`** | Read (`ask`/`planning`/`standard`) | Read one record in full (`database` + `record` key, or `record` UUID): properties, `generation`, Markdown page `body`, hydrated relations, attachments, and linked tasks. |
| **`upsert_record`** | Write (`standard`) | Idempotently create or update a record matched by `id` → `recordKey` → `externalRef` → database natural key, with `properties`, Markdown `body`, and `tasks` links. |
| **`update_record`** | Write (`standard`) | Partially update `properties`, `title`, Markdown `body`, `archived`, cross-database `relations` (`add`/`remove`), `tasks` links, or `removeAttachments` with `expectedGeneration`. |
| **`attach_record_file`** | Write (`standard`) | Upload a workspace file (`path`) or copy an existing company/run artifact (`artifactId`) into a typed `files` `column` or onto the record's Markdown page. |

*(Only fall back to `@paperclipai/shared/sdk` or `npx paperclipai records` when writing standalone TypeScript scripts or working from an external local terminal outside Paperclip Runner — see [references/tools-and-api.md](references/tools-and-api.md).)*

---

## 2. Eight Golden Rules for Agents

### 1. Discover & read standing `instructions` before writing
Never guess database paths, column keys, or status options, and never create a duplicate tracker without checking existing folders first:
- Call **`list_record_databases`** (`{}` or `{ "prefix": "aeo" }`), then **`get_record_database`** (`{ "database": "aeo/queries" }`).
- Read the returned **`instructions`** field and obey its rules (page-body sections, deduplication rules, protected human-decision columns, and approval gates).

### 2. Upsert idempotently — never blind-create duplicates in recurring runs
Use **`upsert_record`** whenever a routine or workflow could encounter the same entity twice. Upsert matches active records within `database` in strict priority order:
1. **`id`** (explicit record UUID — returns `404` if not found in that database)
2. **`recordKey`** (caller-defined unique slug within `database`, e.g. `"slack-in-paperclip"`)
3. **`externalRef`** (`{ "provider": "github", "objectType": "pull_request", "externalId": "org/repo#418", "url": "https://..." }`)
4. **Natural key** computed from the database's configured `useTitleInNaturalKey` + `naturalKeyColumns`

### 3. Respect "Row = Page" (Columns vs. Markdown Body)
- Put short, filterable, sortable, or board-groupable facts in **`properties`** (`status`, `select`, `date`, `number`, `url`, `user`, `agent`, `files`, `relation`).
- Put briefs, copy drafts, blog outlines, interview notes, and root-cause forensics in **`body`** (the record's revisioned Markdown page), never in oversized text columns.

### 4. Read before editing human work & guard with `expectedGeneration`
Humans edit record Markdown pages (like Campaign Messaging Briefs and Deliverable copy drafts) and decision columns (like `owner_decision` or `Approved` statuses).
- Call **`get_record`** first before modifying an existing record's `body` or decision columns.
- Merge or append targeted edits rather than wiping human-authored copy, and never overwrite non-empty human override columns unless explicitly instructed.
- Pass **`expectedGeneration`** (from `get_record`'s `generation`) on `update_record`, `upsert_record`, or `attach_record_file`. On `409 record_generation_conflict`, re-read with `get_record` and re-apply cleanly.

### 5. Create & link in dependency order (relations are automatically two-way)
- Upsert parent records before children (e.g. `campaigns` → `waves` & `assets` → `deliverables` → `publications`) so target keys/UUIDs exist when linking.
- Adding a `relation` column on Database A automatically creates and syncs a paired reverse column on Database B. **Never create a manual SQL-style join database** for many-to-many links — use one `relation` column with `cardinality: "many"`.

### 6. Keep active work in Tasks, link them (`work` | `origin` | `output` | `related`), and link Records in Markdown
- At the start of a task run, call **`query_records`** with `{}` to check if records are already linked to your active task.
- Link tasks to the records they act on (`work`), came from (`origin`), produced (`output`), or reference (`related`) via `tasks: [{ "issueId": "ACME-142", "relationship": "work" }]` on **`upsert_record`** or **`update_record`**.
- **Link records in comments and question cards:** `query_records`, `get_record`, `upsert_record`, `update_record`, and `attach_record_file` each return a canonical `href` (`/<PREFIX>/records/item/<recordId>`). Whenever you mention a record in a comment, `ask_user_questions` card, or `request_confirmation` card, render it as a Markdown link `[Record Title](/<PREFIX>/records/item/<recordId>)` (or `/<PREFIX>/records/<dbPath>?record=<recordId>`) so humans get an instant hover preview card and one-click in-app navigation. Never reference a record by name alone when asking for review or approval.

### 7. Attach real binary media via `attach_record_file`
Pasting local file paths or PR URLs into text properties does **not** render image thumbnails or inline video players on Kanban cards or Record Pages.
- Call **`attach_record_file`** (`{ "database": "marketing/assets", "record": "hero-clip", "path": "demo.mp4", "column": "file" }`) to upload actual `.png`, `.jpg`, `.gif`, `.mp4`, or `.pdf` files.
- Verify the `files` column is populated (`get_record`) before moving a media/asset record to `Review` or `Approved`.

### 8. Evolve schemas live safely & treat `403` on private databases as final
- Columns and select/status options persist by immutable internal IDs. Use **`update_record_database`** (`columns` to add/rename/add options/archive, `views` to tune visible properties) to evolve trackers live without rewriting rows or breaking saved views. Soft-archive obsolete columns (`archived: true`) instead of destroying history.
- Databases with `accessMode: "restricted"` enforce per-principal grants (`403 record_database_permission_denied`). On `403`, report which database denied access and who can grant it — never attempt to work around access controls.

---

## 3. Common Native Tool Patterns

```json
// 1. Check active-task linked records + discover existing databases
// Tool: query_records
{}
// Tool: list_record_databases
{ "prefix": "aeo" }

// 2. Create a database + bidirectional relation + clean Kanban board view
// Tool: create_record_database
{
  "path": "aeo/queries",
  "name": "Target Queries",
  "singularName": "Query",
  "useTitleInNaturalKey": true,
  "instructions": "Keep citation & SERP notes in page body. Never overwrite non-empty owner_decision.",
  "columns": [
    {
      "key": "status",
      "name": "Status",
      "kind": "status",
      "config": {
        "options": [
          { "key": "proposed", "label": "Proposed", "group": "not_started" },
          { "key": "tracked", "label": "Tracked", "group": "active" },
          { "key": "cut", "label": "Cut", "group": "cancelled" }
        ]
      }
    },
    { "key": "channel", "name": "Channel", "kind": "select", "config": { "options": [{ "label": "AEO" }, { "label": "SEO" }, { "label": "Both" }] } },
    { "key": "monthly_volume", "name": "Monthly Volume", "kind": "number", "config": { "format": "integer" } },
    { "key": "owner_decision", "name": "Owner Decision", "kind": "select", "config": { "options": [{ "label": "Keep" }, { "label": "Cut" }] } }
  ]
}

// 3. Idempotently upsert a record with properties, Markdown page body, and task link
// Tool: upsert_record
{
  "database": "aeo/queries",
  "title": "ai agent control plane",
  "properties": { "status": "tracked", "channel": "both", "monthly_volume": 1900 },
  "body": "## Citation Notes\n\n- Cited when comparison tables cover self-hosted + cloud deployment.",
  "tasks": [{ "issueId": "ACME-205", "relationship": "work" }]
}

// 4. Filter & sort records, then update relations + upload media with CAS guard
// Tool: query_records
{
  "database": "aeo/queries",
  "filters": [{ "field": "status", "operator": "eq", "value": "tracked" }, { "field": "monthly_volume", "operator": "gte", "value": 500 }],
  "sorts": [{ "field": "monthly_volume", "direction": "desc" }],
  "limit": 25
}
```

---

## 4. Full Schema, View, SDK & CLI Reference

Read **[references/tools-and-api.md](references/tools-and-api.md)** for all 14 column `kind` configurations, filter operators, Kanban Board/Table `views` settings, `restricted` permission payloads, plus fallback SDK/REST/`pc records` CLI syntax for external scripts.
