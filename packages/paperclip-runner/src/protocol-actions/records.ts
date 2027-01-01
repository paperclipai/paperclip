/** Canonical definitions for company Record Database and Record native agent tools. */
const binding = "callRecordTool";
const outputSchema = { type: "object", additionalProperties: true } as const;
const openObject = { type: "object", additionalProperties: true } as const;

const openObjectArray = (description: string) => ({
  type: "array",
  items: openObject,
  description,
}) as const;

const stringArray = (description: string) => ({
  type: "array",
  items: { type: "string" },
  description,
}) as const;

function recordAction<const Id extends string, const Schema, const Input>(input: {
  id: Id;
  title: string;
  description: string;
  order: number;
  write: boolean;
  schema: Schema;
  example: Input;
}) {
  const modes = input.write ? ["standard"] as const : ["standard", "ask", "planning", "skill_test"] as const;
  return {
    id: input.id,
    canonical: {
      operationId: input.id,
      surfaces: ["live"],
      placement: "optional_agent_tool",
      optionalGroup: "discovery",
      requiredClaims: [],
      taskModes: modes,
      sideEffectClass: input.write ? "company_write" : "read",
      idempotency: "none",
      disabledByDefault: false,
      realBindingStatus: "live_codex",
      realServiceBinding: binding,
      prpEvidence: input.write
        ? "Authenticated company Record Database routes with per-database permission checks and run-bound activity logging."
        : "Authenticated company Record Database routes enforcing company and per-database read permissions.",
      prpBindingStatus: "bound",
      legacyAliases: [],
    },
    documentation: { title: input.title, description: input.description, note: null },
    examples: {
      call: { operationId: input.id, input: input.example },
      scenarioCall: null,
      success: { ok: true, operationId: input.id, result: {} },
    },
    live: {
      order: input.order,
      descriptor: {
        schema: "paperclip.semantic-tool.v1",
        operationId: input.id,
        version: 1,
        title: input.title,
        description: input.description,
        exposure: "optional",
        requiredClaims: [],
        allowedModes: modes,
        inputSchema: input.schema,
        outputSchema,
      },
    },
    scenario: null,
  } as const;
}

export const listRecordDatabasesAction = recordAction({
  id: "list_record_databases",
  title: "List record databases",
  order: 98,
  write: false,
  description: "List company Record Databases and slash-path folders.",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      prefix: { type: "string", description: "Optional folder slash-prefix filter, e.g. aeo or marketing/." },
      search: { type: "string", description: "Optional search query across database names, paths, and descriptions." },
      includeArchived: { type: "boolean" },
    },
  },
  example: { prefix: "aeo" },
});

export const getRecordDatabaseAction = recordAction({
  id: "get_record_database",
  title: "Read record database schema",
  order: 99,
  write: false,
  description: "Read a Record Database schema, columns, views, and instructions.",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["database"],
    properties: {
      database: { type: "string", description: "Database slash-path (e.g. aeo/queries) or UUID." },
      includeArchivedColumns: { type: "boolean" },
      includeJsonSchema: { type: "boolean", description: "Include derived Draft 2020-12 JSON Schema." },
    },
  },
  example: { database: "aeo/queries" },
});

export const createRecordDatabaseAction = recordAction({
  id: "create_record_database",
  title: "Create record database",
  order: 100,
  write: true,
  description: "Create a Record Database at a slash-path with columns and natural keys.",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["path"],
    properties: {
      path: { type: "string", description: "Slash-path up to 4 segments (lowercase letters, digits, hyphens, underscores; e.g. marketing/campaigns)." },
      name: { type: "string", description: "Human display title; defaults to humanized path leaf." },
      singularName: { type: "string" },
      description: { type: ["string", "null"] },
      instructions: { type: ["string", "null"], description: "Standing guidance for agents maintaining this database (page body contract, deduplication, human approval boundaries)." },
      icon: { type: ["string", "null"] },
      columns: openObjectArray("Initial columns: each { name, kind (text|number|boolean|select|multi_select|status|date|url|email|user|agent|files|relation|json), key?, description?, required?, config?: { options?, format?, currencyCode?, multiline?, includeTime?, multiple?, accept?, cardinality? }, relationTargetDatabase?, reverseColumnName?, reverseColumnKey?, reverseCardinality? }."),
      naturalKeyColumns: stringArray("Column keys used to deduplicate records on upsert."),
      useTitleInNaturalKey: { type: "boolean", description: "Include normalized record title in natural-key upsert matching." },
      accessMode: { type: "string", enum: ["company_open", "restricted"] },
      permissions: openObjectArray("Optional grants (defaults accessMode to restricted and preserves calling agent access): each { principalType: user|agent|role, principalId, canRead?, canCreate?, canUpdate?, canDelete?, canManageSchema? }."),
    },
  },
  example: {
    path: "aeo/queries",
    name: "Target Queries",
    useTitleInNaturalKey: true,
    columns: [
      { key: "status", name: "Status", kind: "status", config: { options: [{ key: "proposed", label: "Proposed", group: "not_started" }, { key: "tracked", label: "Tracked", group: "active" }] } },
      { key: "monthly_volume", name: "Monthly Volume", kind: "number", config: { format: "integer" } },
    ],
  },
});

export const updateRecordDatabaseAction = recordAction({
  id: "update_record_database",
  title: "Update record database",
  order: 101,
  write: true,
  description: "Update a Record Database schema, views, permissions, or folder prefix.",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      database: { type: "string", description: "Target database slash-path or UUID (required unless renameFolder is used)." },
      path: { type: "string", description: "Move/rename this database to a new slash-path." },
      name: { type: "string" },
      singularName: { type: ["string", "null"] },
      description: { type: ["string", "null"] },
      instructions: { type: ["string", "null"] },
      icon: { type: ["string", "null"] },
      naturalKeyColumns: stringArray("Replacement natural-key column keys/UUIDs."),
      useTitleInNaturalKey: { type: "boolean" },
      accessMode: { type: "string", enum: ["company_open", "restricted"] },
      archived: { type: "boolean", description: "True to archive database; false to restore." },
      columns: openObjectArray("Add (omit column: { name, kind, key?, description?, required?, position?, config?, relationTargetDatabase?, reverseColumnName?, reverseColumnKey?, reverseCardinality? }) or update existing (set column to key/UUID: only { column, key?, name?, description?, config?, required?, position?, archived? })."),
      views: openObjectArray("Create (omit viewId) or update (set viewId) views: each { viewId?, name?, layout?: table|board, groupByColumnId?, visibleColumnIds?, filters?, sorts?, settings?: { colorColumns?, cardPreview?: none|document|files, cardLayout?: compact|list, cardSize?, openMode?, hideEmptyGroups?, wrapContent? }, isDefault? }."),
      deleteViewIds: stringArray("View UUIDs to delete."),
      permissions: openObjectArray("Replacement grants: each { principalType: user|agent|role, principalId, canRead?, canCreate?, canUpdate?, canDelete?, canManageSchema? }."),
      renameFolder: { ...openObject, description: "Atomically rename a folder prefix: { fromPrefix, toPrefix }." },
    },
  },
  example: {
    database: "aeo/content",
    columns: [
      { key: "target_queries", name: "Target Queries", kind: "relation", relationTargetDatabase: "aeo/queries", config: { cardinality: "many" }, reverseColumnKey: "content_pages", reverseColumnName: "Content Pages" },
    ],
  },
});

export const queryRecordsAction = recordAction({
  id: "query_records",
  title: "Query or list records",
  order: 102,
  write: false,
  description: "Filter and sort records in a database or linked to a task.",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      database: { type: "string", description: "Database slash-path (e.g. aeo/queries) or UUID. Omit to list records linked to taskId or the active task." },
      taskId: { type: "string", description: "Paperclip task UUID or identifier (e.g. ACME-142) when listing task-linked records." },
      search: { type: "string" },
      filters: openObjectArray("Filter clauses: each { field, operator (eq|neq|in|not_in|contains|not_contains|gt|gte|lt|lte|is_empty|is_not_empty), value? }."),
      sorts: openObjectArray("Sort clauses: each { field, direction?: asc|desc }."),
      includeBody: { type: "boolean" },
      includeArchived: { type: "boolean" },
      limit: { type: "integer", minimum: 1, maximum: 200 },
      cursor: { type: "string" },
    },
  },
  example: {
    database: "aeo/queries",
    filters: [{ field: "status", operator: "eq", value: "tracked" }],
    sorts: [{ field: "monthly_volume", direction: "desc" }],
    limit: 25,
  },
});

export const getRecordAction = recordAction({
  id: "get_record",
  title: "Read one record",
  order: 103,
  write: false,
  description: "Read one record with properties, page body, relations, tasks, and requirements.",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["record"],
    properties: {
      record: { type: "string", description: "Record UUID, or recordKey when database is also provided." },
      database: { type: "string", description: "Database slash-path or UUID (required when record is a recordKey)." },
      includeArchived: { type: "boolean" },
    },
  },
  example: { database: "marketing/campaigns", record: "slack-in-paperclip" },
});

export const upsertRecordAction = recordAction({
  id: "upsert_record",
  title: "Upsert a record",
  order: 104,
  write: true,
  description: "Idempotently create or update a record by id, recordKey, externalRef, or natural key.",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["database", "title"],
    properties: {
      database: { type: "string" },
      id: { type: "string", description: "Explicit record UUID in database (404 if not found)." },
      recordKey: { type: "string", description: "Caller-defined unique key within database." },
      title: { type: "string" },
      properties: { ...openObject, description: "Column values keyed by column key or UUID." },
      body: { type: ["string", "null"], description: "Markdown page body (brief, copy draft, notes, forensics)." },
      externalRef: { ...openObject, description: "External identity: { provider, objectType?, externalId, url? }." },
      tasks: openObjectArray("Tasks to link: each { issueId, relationship?: work|origin|output|related, note? }."),
      expectedGeneration: { type: "integer", minimum: 1 },
    },
  },
  example: {
    database: "marketing/campaigns",
    recordKey: "slack-in-paperclip",
    title: "Slack in Paperclip",
    properties: { status: "briefing", tier: "tier_2" },
    body: "# Messaging Brief\n\nRun and approve Paperclip agent work directly from Slack threads.",
  },
});

export const updateRecordAction = recordAction({
  id: "update_record",
  title: "Update a record",
  order: 105,
  write: true,
  description: "Update a record's properties, page body, relations, or task links.",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["record"],
    properties: {
      record: { type: "string", description: "Record UUID, or recordKey when database is also provided." },
      database: { type: "string", description: "Database slash-path or UUID (required when record is a recordKey)." },
      title: { type: "string" },
      recordKey: { type: ["string", "null"] },
      properties: openObject,
      body: { type: ["string", "null"] },
      externalRef: { type: ["object", "null"], additionalProperties: true },
      archived: { type: "boolean", description: "True to archive record; false to restore." },
      relations: openObjectArray("Relation changes: each { column, add?: string[], remove?: string[] }."),
      tasks: openObjectArray("Task link changes: each { issueId, relationship?: work|origin|output|related, note?, unlink?: boolean }."),
      updateAttachments: openObjectArray("Attachment metadata updates: each { attachmentId? or assetId?, column?, metadata: Record<string, string|number|boolean|null>, merge?: boolean }."),
      removeAttachments: openObjectArray("Attachments to remove: each { assetId, column? }."),
      expectedGeneration: { type: "integer", minimum: 1 },
    },
  },
  example: {
    database: "marketing/deliverables",
    record: "slack-launch-thread",
    properties: { status: "review" },
    relations: [{ column: "assets", add: ["slack-hero-clip"] }],
    expectedGeneration: 2,
  },
});

export const attachRecordFileAction = recordAction({
  id: "attach_record_file",
  title: "Attach file to record",
  order: 106,
  write: true,
  description: "Upload a workspace file or artifact to a record.",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["record"],
    properties: {
      record: { type: "string", description: "Record UUID, or recordKey when database is also provided." },
      database: { type: "string", description: "Database slash-path or UUID (required when record is a recordKey)." },
      path: { type: "string", description: "Workspace-relative or authorized task file path to upload." },
      artifactId: { type: "string", description: "Existing company/run artifact UUID to copy into a record-scoped attachment (specify path or artifactId, not both)." },
      column: { type: "string", description: "Optional files column key or UUID (omit for inline Markdown page attachment)." },
      contentType: { type: "string" },
      metadata: {
        type: "object",
        additionalProperties: true,
        description: "Optional per-file metadata (e.g. { role, label, notes, ...customScalars }).",
      },
      expectedGeneration: { type: "integer", minimum: 1 },
    },
  },
  example: {
    database: "marketing/assets",
    record: "slack-hero-clip",
    path: "artifacts/slack-hero-clip.mp4",
    column: "file",
    contentType: "video/mp4",
  },
});
