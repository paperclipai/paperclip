import { z } from "zod";
import {
  batchHydrateCompanyRecordsSchema,
  createCompanyRecordSchema,
  createDocumentAnnotationCommentSchema,
  createDocumentAnnotationThreadSchema,
  createRecordColumnSchema,
  createRecordDatabaseSchema,
  createRecordViewSchema,
  exportRecordDatabaseSchema,
  getRecordDatabaseFolderPermissionsQuerySchema,
  linkRecordIssueSchema,
  listRecordDocumentRevisionsQuerySchema,
  listRecordHistoryQuerySchema,
  modifyRecordRelationsSchema,
  putRecordDatabaseFolderPermissionsSchema,
  putRecordDatabasePermissionsSchema,
  putRecordDocumentBodySchema,
  queryCompanyRecordsSchema,
  renameRecordDatabaseFolderSchema,
  restoreRecordDocumentRevisionSchema,
  updateCompanyRecordSchema,
  updateDocumentAnnotationThreadSchema,
  updateRecordAttachmentMetadataSchema,
  updateRecordColumnSchema,
  updateRecordDatabaseSchema,
  updateRecordViewSchema,
  upsertCompanyRecordSchema,
  createCoordinatedTasksSchema,
  decideRecordReviewSchema,
  putDatabaseRequirementRulesSchema,
  putResponsibilityPermissionsSchema,
  putResponsibilityStandardsSchema,
  requestRecordReviewSchema,
  setRecordRequirementsSchema,
  updateRequirementSchema,
  upsertRequirementSchema,
  upsertRoutineEventTriggerSchema,
} from "@paperclipai/shared";

const RECORD_DB_DISAMBIGUATION =
  "Paperclip Record Database — a structured company table of business records, not an application SQL database.";

const DB_REF_GUIDANCE =
  "Path parameter dbRef accepts a database UUID (id) or slash-path (pass the database UUID id when calling nested folder paths via call_api; HTTP/SDK/CLI clients may also URL-encode slash paths like aeo%2Fcompetitors).";

const openApiListRecordDatabasesQuerySchema = z.object({
  prefix: z
    .string()
    .optional()
    .describe(
      "Optional lazy folder prefix filter such as 'aeo/' (strict descendants) or 'aeo' (exact or descendants)",
    ),
  search: z
    .string()
    .optional()
    .describe("Case-insensitive search across database paths, names, singular names, and descriptions"),
  includeArchived: z.boolean().optional().describe("Include archived record databases"),
});

const openApiGetRecordDatabaseQuerySchema = z.object({
  includeArchivedColumns: z
    .boolean()
    .optional()
    .describe("Include soft-archived columns under archivedColumns"),
});

const openApiListCompanyRecordsQuerySchema = z.object({
  q: z.string().optional().describe("Case-insensitive search across record title and markdown body"),
  search: z
    .string()
    .optional()
    .describe("Alias for q: case-insensitive search across record title and markdown body"),
  status: z
    .string()
    .optional()
    .describe("Filter by option key, ID, or label on the database's status column"),
  includeBody: z
    .boolean()
    .optional()
    .describe("Include lazy-allocated markdown document body text on each record"),
  includeArchived: z.boolean().optional().describe("Include soft-archived records"),
  limit: z.number().int().min(1).max(200).optional().describe("Page size (default 50, max 200)"),
  cursor: z.string().optional().describe("Opaque pagination cursor from nextCursor"),
});

const openApiRemoveRecordAttachmentQuerySchema = z.object({
  column: z
    .string()
    .optional()
    .describe("Optional 'files' column key or UUID to remove the attachment from (omit to remove from all columns and inline notes)"),
  expectedGeneration: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Optional optimistic concurrency generation check"),
});

type RegisterRouteFn = (input: {
  method: string;
  path: string;
  tags: string[];
  summary: string;
  description?: string;
  query?: z.ZodTypeAny;
  body?: z.ZodTypeAny;
  responses?: Record<string, Record<string, unknown>>;
}) => void;

type OpenApiResponsesHelper = {
  ok: (schema?: z.ZodTypeAny) => Record<string, unknown>;
  badRequest: Record<string, unknown>;
  unauthorized: Record<string, unknown>;
  forbidden: Record<string, unknown>;
  notFound: Record<string, unknown>;
  conflict: Record<string, unknown>;
  unprocessable: Record<string, unknown>;
};

export function registerRecordOpenApiRoutes(
  registerRoute: RegisterRouteFn,
  r: OpenApiResponsesHelper,
) {
  const routes: ReadonlyArray<{
    method: "get" | "post" | "put" | "patch" | "delete";
    path: string;
    summary: string;
    description: string;
    statuses: readonly number[];
    query?: z.ZodTypeAny;
    body?: z.ZodTypeAny;
  }> = [
    {
      method: "get",
      path: "/api/companies/{companyId}/record-databases",
      summary: "List company record databases and lazy folder tree",
      description: `${RECORD_DB_DISAMBIGUATION} Lists readable record databases in the company (optionally filtered by folder prefix such as ?prefix=aeo/) along with active columns, saved views, record counts, and derived lazy folder nodes.`,
      statuses: [200],
      query: openApiListRecordDatabasesQuerySchema,
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/record-databases",
      summary: "Create a company record database",
      description: `${RECORD_DB_DISAMBIGUATION} Creates a record database at a lazy slash-path (e.g. 'competitors' or 'aeo/competitors', enforcing POSIX prefix exclusivity), provisions initial typed columns (including automatic bidirectional relation pairs), configures natural keys for idempotent upsert, and seeds default Table/Board views.`,
      statuses: [201],
      body: createRecordDatabaseSchema,
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/record-databases/folders/rename",
      summary: "Rename or move a record database folder prefix",
      description: `${RECORD_DB_DISAMBIGUATION} Atomically renames all active record database paths under fromPrefix to toPrefix in one transaction without changing database UUIDs, migrating any namespace access policies and tightening open databases moved under a private namespace.`,
      statuses: [200],
      body: renameRecordDatabaseFolderSchema,
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/record-databases/folders/permissions",
      summary: "Read access mode and permission grants for a record database namespace",
      description: `${RECORD_DB_DISAMBIGUATION} Returns the effective accessMode ('company_open' or 'restricted'), namespace permission grants, managed/custom database counts, low-trust write-lock warning, and caller canManage flag for a slash-delimited folder prefix.`,
      statuses: [200],
      query: getRecordDatabaseFolderPermissionsQuerySchema,
    },
    {
      method: "put",
      path: "/api/companies/{companyId}/record-databases/folders/permissions",
      summary: "Update access mode and permission grants for a record database namespace",
      description: `${RECORD_DB_DISAMBIGUATION} Upserts a namespace access policy for a folder prefix and atomically synchronizes accessMode and grants down to all managed active databases in that subtree (excluding subtrees with their own nested namespace policy).`,
      statuses: [200],
      body: putRecordDatabaseFolderPermissionsSchema,
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/record-databases/{dbRef}",
      summary: "Get a record database schema, views, and derived JSON Schema",
      description: `${RECORD_DB_DISAMBIGUATION} Returns full metadata, active columns, saved views, record count, derived Draft 2020-12 JSON Schema, and effective caller permissions. ${DB_REF_GUIDANCE}`,
      statuses: [200],
      query: openApiGetRecordDatabaseQuerySchema,
    },
    {
      method: "patch",
      path: "/api/companies/{companyId}/record-databases/{dbRef}",
      summary: "Update a record database",
      description: `${RECORD_DB_DISAMBIGUATION} Updates database name, slash-path, instructions, natural key columns (recomputing active record naturalKeyHash values), accessMode, or archive state. ${DB_REF_GUIDANCE}`,
      statuses: [200],
      body: updateRecordDatabaseSchema,
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/record-databases/{dbRef}/export",
      summary: "Export a record database as Markdown & CSV ZIP, CSV, or JSON",
      description: `${RECORD_DB_DISAMBIGUATION} Downloads a record database as a Notion-style Markdown & CSV ZIP archive (with optional attachments), a UTF-8 CSV file, or structured JSON, respecting database read permissions and optional current-view filters, sorts, and visible columns. ${DB_REF_GUIDANCE}`,
      statuses: [200],
      body: exportRecordDatabaseSchema,
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/record-databases/{dbRef}/columns",
      summary: "Add a typed column to a record database",
      description: `${RECORD_DB_DISAMBIGUATION} Appends a column and increments schemaVersion. When kind is 'relation', atomically provisions the paired reverse relation column on the target record database backed by canonical single-edge storage. ${DB_REF_GUIDANCE}`,
      statuses: [201],
      body: createRecordColumnSchema,
    },
    {
      method: "patch",
      path: "/api/companies/{companyId}/record-databases/{dbRef}/columns/{colRef}",
      summary: "Update, rename, reconfigure, archive, or restore a record database column",
      description: `${RECORD_DB_DISAMBIGUATION} Live schema evolution without rewriting existing rows: renames column key/name or select/status options in O(1), updates config/position, or archives/restores a column (archiving/restoring paired relation columns together). ${DB_REF_GUIDANCE}`,
      statuses: [200],
      body: updateRecordColumnSchema,
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/record-databases/{dbRef}/views",
      summary: "List saved Table and Board views on a record database",
      description: `${RECORD_DB_DISAMBIGUATION} Lists saved views ordered by position. ${DB_REF_GUIDANCE}`,
      statuses: [200],
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/record-databases/{dbRef}/views",
      summary: "Create a saved Table or Board view on a record database",
      description: `${RECORD_DB_DISAMBIGUATION} Creates a saved 'table' or 'board' view (board views group by any active 'status' or 'select' column). ${DB_REF_GUIDANCE}`,
      statuses: [201],
      body: createRecordViewSchema,
    },
    {
      method: "patch",
      path: "/api/companies/{companyId}/record-databases/{dbRef}/views/{viewId}",
      summary: "Update a saved view on a record database",
      description: `${RECORD_DB_DISAMBIGUATION} Updates view name, layout, groupByColumn, filters, sorts, visibleColumnIds, position, or isDefault. ${DB_REF_GUIDANCE}`,
      statuses: [200],
      body: updateRecordViewSchema,
    },
    {
      method: "delete",
      path: "/api/companies/{companyId}/record-databases/{dbRef}/views/{viewId}",
      summary: "Delete a saved view from a record database",
      description: `${RECORD_DB_DISAMBIGUATION} Deletes a saved view and promotes a fallback default view if needed. ${DB_REF_GUIDANCE}`,
      statuses: [200],
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/record-databases/{dbRef}/permissions",
      summary: "Read access mode and permission grants on a record database",
      description: `${RECORD_DB_DISAMBIGUATION} Returns accessMode ('company_open' or 'restricted'), explicit user/agent/role grants, and caller effectivePermissions. ${DB_REF_GUIDANCE}`,
      statuses: [200],
    },
    {
      method: "put",
      path: "/api/companies/{companyId}/record-databases/{dbRef}/permissions",
      summary: "Replace permission grants and access mode on a record database",
      description: `${RECORD_DB_DISAMBIGUATION} Sets accessMode ('company_open' or 'restricted') and replaces explicit user/agent/role permission grants. ${DB_REF_GUIDANCE}`,
      statuses: [200],
      body: putRecordDatabasePermissionsSchema,
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/record-databases/{dbRef}/records",
      summary: "List records in a record database",
      description: `${RECORD_DB_DISAMBIGUATION} Lists active records in a record database with optional text search, status filter, markdown body inclusion, and cursor pagination. ${DB_REF_GUIDANCE}`,
      statuses: [200],
      query: openApiListCompanyRecordsQuerySchema,
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/record-databases/{dbRef}/records/query",
      summary: "Query, filter, and sort records in a record database",
      description: `${RECORD_DB_DISAMBIGUATION} Executes structured server-side filtering across built-in fields, scalar JSONB columns (accepting select/status option keys), bidirectional relation columns, and linked-task presence, with multi-field sorting and cursor pagination. ${DB_REF_GUIDANCE}`,
      statuses: [200],
      body: queryCompanyRecordsSchema,
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/record-databases/{dbRef}/records",
      summary: "Create a record in a record database",
      description: `${RECORD_DB_DISAMBIGUATION} Creates a new structured business record with typed properties, optional recordKey, bidirectional relation targets, linked task IDs/identifiers, and lazy-allocated markdown document body. ${DB_REF_GUIDANCE}`,
      statuses: [201],
      body: createCompanyRecordSchema,
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/record-databases/{dbRef}/records/upsert",
      summary: "Upsert a record in a record database",
      description: `${RECORD_DB_DISAMBIGUATION} Concurrency-safe 4-tier idempotent upsert matching an active record by (1) id, (2) recordKey, (3) externalRef, or (4) computed naturalKeyHash. Supports expectedGeneration optimistic CAS (409 record_generation_conflict on mismatch). ${DB_REF_GUIDANCE}`,
      statuses: [200, 201],
      body: upsertCompanyRecordSchema,
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/record-databases/{dbRef}/records/{recordRef}",
      summary: "Get a record by UUID or recordKey within a record database",
      description: `${RECORD_DB_DISAMBIGUATION} Resolves recordRef by record UUID or recordKey within the specified database and returns full properties, bidirectional relations, linked tasks, and markdown document body. ${DB_REF_GUIDANCE}`,
      statuses: [200],
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/records/batch-hydrate",
      summary: "Batch-hydrate company records and their databases",
      description: `${RECORD_DB_DISAMBIGUATION} Hydrates up to 50 record UUIDs and up to 50 database UUIDs in one company-scoped request, enforcing database read ACLs identically to single-item reads. Returns readable records and active database details alongside redactedRecordIds, missingRecordIds, redactedDatabaseIds, and missingDatabaseIds.`,
      statuses: [200],
      body: batchHydrateCompanyRecordsSchema,
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/records/{recordId}",
      summary: "Get full record detail by record UUID",
      description: `${RECORD_DB_DISAMBIGUATION} Returns full record detail including projected properties, rawValues, hydrated bidirectional relations, linked tasks, and markdown document body with revision metadata.`,
      statuses: [200],
    },
    {
      method: "patch",
      path: "/api/companies/{companyId}/records/{recordId}",
      summary: "Update a record with optional expectedGeneration CAS",
      description: `${RECORD_DB_DISAMBIGUATION} Partially updates record title, properties (null clears optional columns), recordKey, markdown body, externalRef, or archive state, enforcing expectedGeneration optimistic concurrency (409 record_generation_conflict on mismatch).`,
      statuses: [200],
      body: updateCompanyRecordSchema,
    },
    {
      method: "put",
      path: "/api/companies/{companyId}/records/{recordId}/document",
      summary: "Write or update a record's revisioned markdown document body",
      description: `${RECORD_DB_DISAMBIGUATION} Creates or appends a new revision to the record's backing Paperclip Document ('Row = Page') and increments record generation, enforcing optional expectedGeneration CAS.`,
      statuses: [200],
      body: putRecordDocumentBodySchema,
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/records/{recordId}/relations",
      summary: "Link related records on a bidirectional relation column",
      description: `${RECORD_DB_DISAMBIGUATION} Links target records (by UUID, recordKey, or unique title) on either the forward or reverse side of a bidirectional relation column, enforcing 'one' vs 'many' cardinality on both sides.`,
      statuses: [200],
      body: modifyRecordRelationsSchema,
    },
    {
      method: "delete",
      path: "/api/companies/{companyId}/records/{recordId}/relations",
      summary: "Unlink related records on a bidirectional relation column",
      description: `${RECORD_DB_DISAMBIGUATION} Removes relation edges on either the forward or reverse side of a bidirectional relation column and increments record generation.`,
      statuses: [200],
      body: modifyRecordRelationsSchema,
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/records/{recordId}/issues",
      summary: "Link a Paperclip task to a record",
      description: `${RECORD_DB_DISAMBIGUATION} Links a task (by issue UUID or human identifier such as PAP-142) to a business record with an optional relationship ('related', 'work', 'origin', 'output') and note.`,
      statuses: [200],
      body: linkRecordIssueSchema,
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/records/{recordId}/document/revisions",
      summary: "List revision history for a record's Markdown document",
      description: `${RECORD_DB_DISAMBIGUATION} Returns cursor-paginated document revision summaries (newest first). Omits full Markdown bodies unless includeBody=true. Requires read permission on the record's database.`,
      statuses: [200],
      query: listRecordDocumentRevisionsQuerySchema,
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/records/{recordId}/document/revisions/{revisionId}",
      summary: "Get a single record document revision with reconstructed body",
      description: `${RECORD_DB_DISAMBIGUATION} Returns one document revision (accepting revision UUID or 1-based revisionNumber) with its full reconstructed Markdown body. Requires read permission on the record's database.`,
      statuses: [200],
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/records/{recordId}/document/revisions/{revisionId}/restore",
      summary: "Restore a previous record document revision as a new latest revision",
      description: `${RECORD_DB_DISAMBIGUATION} Appends a new immutable revision containing the target revision's body, bumps records.generation, and records a document_updated audit entry. Supports expectedGeneration (409 on conflict). Requires update permission on the record's database.`,
      statuses: [200],
      body: restoreRecordDocumentRevisionSchema,
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/records/{recordId}/document/annotations",
      summary: "List comments and suggestions on a record's Markdown document",
      description: `${RECORD_DB_DISAMBIGUATION} Returns the threads with their state (status=open, resolved or all) and, with includeComments=true, their comments. Requires read permission on the record's database.`,
      statuses: [200],
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/records/{recordId}/document/annotations",
      summary: "Comment on or suggest a change to a record's Markdown document",
      description: `${RECORD_DB_DISAMBIGUATION} Creates a thread on the selected text, or on the whole document. Requires permission to read the record; the change itself is saved only when a person accepts it.`,
      statuses: [201],
      body: createDocumentAnnotationThreadSchema,
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/records/{recordId}/document/annotations/{threadId}",
      summary: "Get one comment thread or suggestion on a record's document",
      description: `${RECORD_DB_DISAMBIGUATION} Returns the thread with its comments. Requires read permission on the record's database.`,
      statuses: [200],
    },
    {
      method: "patch",
      path: "/api/companies/{companyId}/records/{recordId}/document/annotations/{threadId}",
      summary: "Resolve, reopen or change a thread on a record's document",
      description: `${RECORD_DB_DISAMBIGUATION} Resolves or reopens a thread, decides a suggestion, or changes the text of a suggestion.`,
      statuses: [200],
      body: updateDocumentAnnotationThreadSchema,
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/records/{recordId}/document/annotations/{threadId}/comments",
      summary: "Reply to a comment thread on a record's document",
      description: `${RECORD_DB_DISAMBIGUATION} Adds a comment to the thread, optionally as a question to an agent.`,
      statuses: [201],
      body: createDocumentAnnotationCommentSchema,
    },
    {
      method: "put",
      path: "/api/companies/{companyId}/records/{recordId}/document/annotations/{threadId}/comments/{commentId}/reactions/{reaction}",
      summary: "Add a reaction to a comment on a record's document",
      description: `${RECORD_DB_DISAMBIGUATION} Repeating the request has no further effect.`,
      statuses: [200],
    },
    {
      method: "delete",
      path: "/api/companies/{companyId}/records/{recordId}/document/annotations/{threadId}/comments/{commentId}/reactions/{reaction}",
      summary: "Remove a reaction from a comment on a record's document",
      description: `${RECORD_DB_DISAMBIGUATION} Repeating the request has no further effect.`,
      statuses: [200],
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/records/{recordId}/history",
      summary: "List property, document, relation, attachment, and task-link audit history for a record",
      description: `${RECORD_DB_DISAMBIGUATION} Returns cursor-paginated sparse audit diffs anchored to records.generation (newest first), with optional kind, actorType, and columnId filters. Redacts unreadable restricted-database relation titles and unauthorized private task links.`,
      statuses: [200],
      query: listRecordHistoryQuerySchema,
    },
    {
      method: "delete",
      path: "/api/companies/{companyId}/records/{recordId}/issues/{issueId}",
      summary: "Unlink a Paperclip task from a record",
      description: `${RECORD_DB_DISAMBIGUATION} Removes the link between a business record and a task (accepting issue UUID or human identifier).`,
      statuses: [200],
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/records/{recordId}/attachments",
      summary: "Upload a file, image, or video attachment to a record",
      description: `${RECORD_DB_DISAMBIGUATION} Uploads a multipart 'file' into Paperclip's shared assets store and binds it either to a 'files' column (when multipart field 'column' is provided) or as an inline attachment for the record's markdown document page. Optional multipart field 'metadata' accepts a JSON object of per-file metadata (e.g. role, label, notes, custom scalar fields).`,
      statuses: [201],
    },
    {
      method: "patch",
      path: "/api/companies/{companyId}/records/{recordId}/attachments/{attachmentId}",
      summary: "Update per-file metadata on a record attachment",
      description: `${RECORD_DB_DISAMBIGUATION} Replaces or shallow-merges per-file metadata (role, label, notes, and custom scalar key-value pairs) on an existing record attachment identified by attachment row ID or asset ID, honoring expectedGeneration optimistic concurrency.`,
      statuses: [200],
      body: updateRecordAttachmentMetadataSchema,
    },
    {
      method: "delete",
      path: "/api/companies/{companyId}/records/{recordId}/attachments/{assetId}",
      summary: "Remove an uploaded attachment from a record",
      description: `${RECORD_DB_DISAMBIGUATION} Detaches an asset UUID from a specific 'files' column (via ?column=) or from the record's columns and inline document attachments.`,
      statuses: [200],
      query: openApiRemoveRecordAttachmentQuerySchema,
    },
    {
      method: "get",
      path: "/api/issues/{issueId}/records",
      summary: "List records linked to a task",
      description: `${RECORD_DB_DISAMBIGUATION} Accepts a task UUID or human identifier (e.g. PAP-142) and lists all readable active business records linked to that task across company record databases.`,
      statuses: [200],
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/requirements",
      summary: "List workflow requirements",
      description: "Lists active workflow requirements (optionally filtered by responsibilityId or databaseId) with humanized visual rule descriptions.",
      statuses: [200],
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/requirements",
      summary: "Create or upsert a workflow requirement",
      description: "Creates or updates a reusable or record-local requirement with CEL predicates, snapshot-aware human/agent review configuration, and optional standing database auto-attach rules.",
      statuses: [201],
      body: upsertRequirementSchema,
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/requirements/{requirementId}",
      summary: "Get a workflow requirement by ID",
      description: "Returns a workflow requirement with its structured human rule tokens and record satisfaction counts.",
      statuses: [200],
    },
    {
      method: "patch",
      path: "/api/companies/{companyId}/requirements/{requirementId}",
      summary: "Update or archive a workflow requirement",
      description: "Updates requirement title, guidance markdown, strength, blocksWhenCel, predicate, reviewConfig, or archive state.",
      statuses: [200],
      body: updateRequirementSchema,
    },
    {
      method: "delete",
      path: "/api/companies/{companyId}/requirements/{requirementId}",
      summary: "Archive a workflow requirement",
      description: "Soft-archives a workflow requirement so it no longer blocks or attaches to new rows.",
      statuses: [200],
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/record-databases/{dbRef}/requirement-rules",
      summary: "List standing requirement auto-attach rules on a record database",
      description: `Lists standing rules that automatically attach requirements to matching records in the database. ${DB_REF_GUIDANCE}`,
      statuses: [200],
    },
    {
      method: "put",
      path: "/api/companies/{companyId}/record-databases/{dbRef}/requirement-rules",
      summary: "Replace standing requirement auto-attach rules on a record database",
      description: `Replaces standing requirement rules on the database and attaches matching requirements to existing active records. ${DB_REF_GUIDANCE}`,
      statuses: [200],
      body: putDatabaseRequirementRulesSchema,
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/records/{recordId}/requirements",
      summary: "List live-evaluated requirements and reviews on a record",
      description: "Returns all attached requirements on a record with live CEL predicate outcomes, stale-review snapshot drift detection, and linked fulfilling/blocked tasks.",
      statuses: [200],
    },
    {
      method: "put",
      path: "/api/companies/{companyId}/records/{recordId}/requirements",
      summary: "Attach, finalize scope, or resolve requirements on a record",
      description: "Attaches requirements by ID or key, locks collection scope (scopeFinalized), or marks expected/optional items not_applicable with a reason.",
      statuses: [200],
      body: setRecordRequirementsSchema,
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/records/{recordId}/reviews/request",
      summary: "Request human or agent review on a record's quality requirement(s)",
      description: "Moves quality requirements to pending_review and creates a linked Paperclip Inbox approval when reviewerKind is 'human'.",
      statuses: [200],
      body: requestRecordReviewSchema,
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/record-requirements/{recordRequirementId}/review-decision",
      summary: "Approve, request changes, or waive a requirement review",
      description: "Records an approval snapshot (bodyRevision + watched column hashes), requests changes, or waives with reason, unblocking waiting tasks and firing review_event routine triggers.",
      statuses: [200],
      body: decideRecordReviewSchema,
    },
    {
      method: "get",
      path: "/api/companies/{companyId}/coordination/frontier",
      summary: "Inspect the executable work frontier across a responsibility or tracker",
      description: "Returns unaddressed frontier requirements within topological horizon depth, pending reviews, active work, blocked work, deeper horizon counts, and convergence state.",
      statuses: [200],
    },
    {
      method: "post",
      path: "/api/companies/{companyId}/coordination/tasks",
      summary: "Atomically create coordinated tasks linked to workflow requirements",
      description: "Batch-creates tasks with atomic tracker links, responsibility filing, requirement fulfillment/blocker links, local DAG keys, and lifecycle-aware open-fulfillment deduplication.",
      statuses: [201],
      body: createCoordinatedTasksSchema,
    },
    {
      method: "get",
      path: "/api/responsibilities/{id}/coordination",
      summary: "Get full single-page workflow coordination overview for a responsibility",
      description: "Returns responsibility standards, optional evaluation, linked routines with triggers and extracted skills, M:N linked trackers with views and rows, requirements, pending reviews, and tasks.",
      statuses: [200],
    },
    {
      method: "put",
      path: "/api/responsibilities/{id}/standards",
      summary: "Update revisioned Standards markdown on a responsibility",
      description: "Creates or appends a revision to the responsibility's backing Standards document.",
      statuses: [200],
      body: putResponsibilityStandardsSchema,
    },
    {
      method: "put",
      path: "/api/responsibilities/{id}/permissions",
      summary: "Update multiplayer access mode and grants on a responsibility",
      description: "Sets accessMode ('company_open' or 'restricted') and explicit user/agent/member_role grants.",
      statuses: [200],
      body: putResponsibilityPermissionsSchema,
    },
    {
      method: "put",
      path: "/api/responsibilities/{id}/databases/{databaseId}",
      summary: "Attach a tracker table to a responsibility (idempotent PUT)",
      description: "Idempotently links a company tracker table to a responsibility so multiple responsibilities can coordinate over shared tables.",
      statuses: [201, 200],
    },
    {
      method: "post",
      path: "/api/responsibilities/{id}/databases/{databaseId}",
      summary: "Attach a tracker table to a responsibility (M:N)",
      description: "Links a company tracker table to a responsibility so multiple responsibilities can coordinate over shared tables.",
      statuses: [201, 200],
    },
    {
      method: "delete",
      path: "/api/responsibilities/{id}/databases/{databaseId}",
      summary: "Detach a tracker table from a responsibility",
      description: "Removes the M:N link between a responsibility and a company tracker table without deleting the table.",
      statuses: [200],
    },
    {
      method: "get",
      path: "/api/routines/{routineId}/event-triggers",
      summary: "List record_event and review_event triggers on a routine",
      description: "Lists event-driven triggers watching record state transitions or review decisions on a routine.",
      statuses: [200],
    },
    {
      method: "post",
      path: "/api/routines/{routineId}/event-triggers",
      summary: "Create or update a record_event or review_event trigger on a routine",
      description: "Configures an event-driven trigger with optional rising-edge enteredCel, filterCel, and burst batching window.",
      statuses: [201],
      body: upsertRoutineEventTriggerSchema,
    },
    {
      method: "delete",
      path: "/api/routines/{routineId}/event-triggers/{triggerId}",
      summary: "Delete an event trigger from a routine",
      description: "Removes a record_event or review_event trigger from a routine.",
      statuses: [200],
    },
  ];

  for (const route of routes) {
    const okResponses: Record<string, Record<string, unknown>> = {};
    for (const code of route.statuses) {
      okResponses[String(code)] = r.ok();
    }
    registerRoute({
      method: route.method,
      path: route.path,
      tags: ["records"],
      summary: route.summary,
      description: route.description,
      ...(route.query ? { query: route.query } : {}),
      ...(route.body ? { body: route.body } : {}),
      responses: {
        ...okResponses,
        400: r.badRequest,
        401: r.unauthorized,
        403: r.forbidden,
        404: r.notFound,
        409: r.conflict,
        422: r.unprocessable,
      },
    });
  }
}
