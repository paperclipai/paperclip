# Paperclip Record Databases — Native Tools, Schemas, Views & Fallback API/CLI Reference

Detailed reference for Paperclip's built-in Record Database Native Runner tools (`list_record_databases`, `get_record_database`, `create_record_database`, `update_record_database`, `query_records`, `get_record`, `upsert_record`, `update_record`, `attach_record_file`), plus fallback SDK/REST/CLI surfaces for external scripts.

---

## 1. Identifier & Folder Path Rules

- **Database slash-paths (`path` / `database`):**
  - Pattern: `^[a-z0-9][a-z0-9_-]*(/[a-z0-9][a-z0-9_-]*)*$`, max **4** segments (e.g. `aeo/queries`, `marketing/campaigns`, `eng/pull-requests`).
  - Reserved root segment: `item` (cannot be used as the first segment).
  - Folders are **lazy**: creating `marketing/campaigns` creates the `marketing/` folder automatically; `update_record_database` with `renameFolder: { "fromPrefix": "aeo", "toPrefix": "growth" }` atomically moves all active databases under that prefix.
  - Every tool parameter named `database` accepts **either** the plain slash-path (`"aeo/queries"`, no URL-encoding needed!) **or** the database UUID.
- **Record references (`record`):**
  - Accepts a record UUID directly (`database` optional), **or** a `recordKey` paired with `database` (e.g. `{ "database": "marketing/campaigns", "record": "slack-in-paperclip" }`).

---

## 2. All 14 Column Kinds & `columns` Payload Shapes

Used in `create_record_database.columns` and `update_record_database.columns`:

| `kind` | `config` Options | Value Shape in `properties` |
| --- | --- | --- |
| `text` | `{ "multiline"?: boolean }` | `string \| null` |
| `number` | `{ "format"?: "plain" \| "integer" \| "percent" \| "currency", "currencyCode"?: "USD", "precision"?: 0..8 }` | `number \| null` |
| `boolean` | `{}` | `boolean \| null` |
| `date` | `{ "includeTime"?: boolean }` | ISO-8601 `"YYYY-MM-DD"` or datetime string |
| `url` | `{}` | URL `string \| null` |
| `email` | `{}` | Email `string \| null` |
| `select` | `{ "options": [{ "key"?: string, "label": string, "tone"?: Tone }] }` | Option `key`, `label`, or option `id` (`string \| null`) |
| `multi_select` | `{ "options": [{ "key"?: string, "label": string, "tone"?: Tone }] }` | `string[]` of option keys/labels/IDs |
| `status` | `{ "options": [{ "key"?: string, "label": string, "group": "not_started" \| "active" \| "done" \| "cancelled", "tone"?: Tone }], "defaultOptionKey"?: string }` | Option `key`, `label`, or option `id` (defaults to 1st option) |
| `user` | `{ "multiple"?: boolean }` | Company user ID (`string` or `string[]`) |
| `agent` | `{ "multiple"?: boolean }` | Company agent ID (`string` or `string[]`) |
| `files` | `{ "multiple"?: boolean, "accept"?: "all" \| "images" \| "videos" \| "documents" }` | Populated via `attach_record_file` (stores asset UUIDs) |
| `relation` | `{ "cardinality"?: "one" \| "many" }` + top-level `relationTargetDatabase`, optional `reverseColumnName`, `reverseColumnKey`, `reverseCardinality` | Target record UUID/key (`string` for `"one"`, `string[]` for `"many"`) |
| `json` | `{}` | Arbitrary JSON value |

- **Option `tone` values:** `"neutral" | "info" | "success" | "warning" | "danger" | "accent" | "muted"`.
- **Adding vs. updating columns in `update_record_database`:**
  - **Add a new column:** Omit `column` — e.g.:
    ```json
    {
      "database": "marketing/deliverables",
      "columns": [
        {
          "key": "assets",
          "name": "Assets",
          "kind": "relation",
          "relationTargetDatabase": "marketing/assets",
          "config": { "cardinality": "many" },
          "reverseColumnKey": "used_in_deliverables",
          "reverseColumnName": "Used In Deliverables",
          "reverseCardinality": "many"
        }
      ]
    }
    ```
  - **Rename, add options, or soft-archive an existing column:** Set `column` to the existing column's `key` or UUID and pass only mutable column fields (`key`, `name`, `description`, `config`, `required`, `position`, `archived` — omit create-only `kind` and `relationTargetDatabase` fields) — e.g. `{ "column": "old_field", "archived": true }`. When adding an option to an existing `select`/`status` column, pass the existing `options` array (preserving existing `id`/`key` entries from `get_record_database`) plus the new option(s) so existing row values and saved view filters stay intact.

---

## 3. Filtering, Sorting & Task-Linked Queries (`query_records`)

### Querying a Database
```json
{
  "database": "aeo/queries",
  "search": "control plane",
  "filters": [
    { "field": "status", "operator": "neq", "value": "cut" },
    { "field": "monthly_volume", "operator": "gte", "value": 500 },
    { "field": "channel", "operator": "in", "value": ["aeo", "both"] },
    { "field": "owner_decision", "operator": "is_not_empty" }
  ],
  "sorts": [
    { "field": "monthly_volume", "direction": "desc" },
    { "field": "title", "direction": "asc" }
  ],
  "includeBody": false,
  "limit": 50,
  "cursor": "<nextCursor>"
}
```

- **Supported `filters` operators:** `eq`, `neq`, `in`, `not_in`, `contains`, `not_contains`, `gt`, `gte`, `lt`, `lte`, `is_empty`, `is_not_empty`.
- **Built-in filterable fields:** `title`, `recordKey`, `createdAt`, `updatedAt`, `hasLinkedTasks`, plus any active column `key` or UUID.
- **Built-in sortable fields:** `position`, `title`, `createdAt`, `updatedAt`, `recordKey`, plus any active column `key` or UUID.

### Listing Records Linked to a Paperclip Task
Omit `database`:
- `{}` — lists readable records linked to the current run's active task.
- `{ "taskId": "ACME-142" }` — lists readable records linked to task `ACME-142` (or task UUID).

---

## 4. Saved Table & Kanban Board Views (`update_record_database.views`)

Creating a database auto-provisions a default **Table** view (and a **Board** view when a `status` column is present). Use `update_record_database.views` to create (omit `viewId`) or tune (set `viewId` from `get_record_database.views`) views. Both `groupByColumnId` and `visibleColumnIds` accept **column keys** (`"status"`, `"target_date"`) or column UUIDs:

```json
{
  "database": "marketing/deliverables",
  "views": [
    {
      "viewId": "<existing-board-view-uuid-or-omit-to-create>",
      "name": "Deliverables Board",
      "layout": "board",
      "groupByColumnId": "status",
      "visibleColumnIds": ["campaign", "kind", "target_date", "owner"],
      "filters": [{ "field": "status", "operator": "neq", "value": "archived" }],
      "sorts": [{ "field": "target_date", "direction": "asc" }],
      "settings": {
        "colorColumns": true,
        "cardPreview": "none",
        "cardLayout": "list",
        "cardSize": "medium",
        "openMode": "side_peek",
        "hideEmptyGroups": false,
        "wrapContent": false
      }
    }
  ]
}
```

- Keep Board `visibleColumnIds` to **3–5 high-signal properties** (never repeat the `groupByColumnId` column on the card body).
- Use `"cardPreview": "files"` on visual media trackers (such as `marketing/assets`) so uploaded images and videos preview directly on cards.

---

## 5. Updating Relations, Task Links, Media & Private Sharing

### Incremental Relation & Task Link Updates (`update_record`)
```json
{
  "database": "marketing/deliverables",
  "record": "slack-launch-thread",
  "properties": { "status": "review" },
  "relations": [
    { "column": "assets", "add": ["slack-hero-clip", "slack-og-card"], "remove": ["old-draft-clip"] }
  ],
  "tasks": [
    { "issueId": "ACME-142", "relationship": "output", "note": "Drafted launch thread" },
    { "issueId": "ACME-110", "unlink": true }
  ],
  "expectedGeneration": 3
}
```

### Attaching Files & Media (`attach_record_file`)
- **Into a typed `files` column (renders in Table cells, Record properties, and Board `cardPreview: "files"`):**
  ```json
  {
    "database": "marketing/assets",
    "record": "slack-hero-clip",
    "path": "artifacts/slack-hero-clip.mp4",
    "column": "file"
  }
  ```
- **From an existing company/run artifact UUID (`artifactId` instead of `path` — uploads a record-scoped attachment copy):**
  ```json
  {
    "database": "marketing/assets",
    "record": "slack-hero-clip",
    "artifactId": "<asset-uuid>",
    "column": "file"
  }
  ```
- **Inline on the record's Markdown page:** Omit `column`, then reference the returned `attachment.contentPath` in `body` via `update_record`.

### Private Databases (`accessMode: "restricted"`)
Pass `accessMode: "restricted"` and `permissions` on `create_record_database` or `update_record_database`:
```json
{
  "database": "hiring/candidates",
  "accessMode": "restricted",
  "permissions": [
    { "principalType": "user", "principalId": "<hiring-manager-user-id>", "canRead": true, "canCreate": true, "canUpdate": true, "canDelete": true, "canManageSchema": true },
    { "principalType": "agent", "principalId": "<sourcer-agent-id>", "canRead": true, "canCreate": true, "canUpdate": true, "canDelete": false, "canManageSchema": false }
  ]
}
```
Unreadable cross-database relation targets automatically redact as `"Private record"` for readers without access to the restricted database.

---

## 6. External Fallbacks (Outside Native Runner Only)

Only use these surfaces when running standalone TypeScript scripts, tests, or external local terminal sessions that do not have Paperclip's Native Runner tools:

- **Generic Runner `call_api` (only if an endpoint has a parameter not exposed above):**
  `call_api` takes `{ "operationId": "POST /api/companies/{companyId}/record-databases/{dbRef}/records/upsert", "pathParams": { "companyId": "<uuid>", "dbRef": "aeo/queries" }, "body": { ... } }` (discover exact `operationId`s via `search_api({ "query": "record databases" })`).
- **TypeScript SDK (`@paperclipai/shared/sdk`):**
  `client.records.databases.list|get|create|update|renameFolder|addColumn|updateColumn|listViews|createView|updateView|deleteView|getPermissions|setPermissions` and `client.records.list|query|get|create|upsert|update|setBody|linkRelations|unlinkRelations|linkTask|unlinkTask|listForTask|uploadAttachment|removeAttachment`.
- **Local Terminal CLI (`npx paperclipai records` / `pc records`):**
  - **Safety:** Always invoke `npx paperclipai records ...` (never `pnpm paperclipai` with untrusted text) and pipe Markdown via `--body-file -`.
  - Commands: `records db list|get|create|update|rename-folder|add-column|update-column|permissions`, and `records list|get|create|upsert|update|link|unlink|upload|remove-attachment|for-task`.
