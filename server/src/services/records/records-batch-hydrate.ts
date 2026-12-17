import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  documents,
  issues,
  recordColumns,
  recordDatabasePermissions,
  recordDatabases,
  recordIssueLinks,
  records,
  recordViews,
  type CompanyRecordRow,
  type Db,
  type RecordColumnRow,
  type RecordDatabasePermissionRow,
  type RecordDatabaseRow,
  type RecordViewRow,
} from "@paperclipai/db";
import {
  deriveRecordDatabaseJsonSchema,
  type BatchHydrateCompanyRecordsInput,
  type BatchHydrateCompanyRecordsResponse,
  type CompanyRecordDetail,
  type IssuePriority,
  type IssueStatus,
  type RecordColumn,
  type RecordDatabaseDetail,
  type RecordDocumentSummary,
  type RecordLinkedIssueSummary,
  type RecordPermissionAction,
} from "@paperclipai/shared";
import { enrichColumnRows } from "./columns.js";
import {
  evaluateEffectivePermissions,
  mapDatabaseRow,
  mapDocumentSummary,
  mapPermissionRow,
  mapViewRow,
  type RecordServiceActor,
} from "./common.js";
import { loadHydratedAttachmentsForRecordsInTx } from "./records-attachments.js";
import {
  buildVisibleLinkedIssueJoinCondition,
  loadHydratedRelationsForRecords,
  projectHydratedCompanyRecord,
} from "./records-hydrate.js";

/**
 * Batch-hydrates up to 50 company records and their databases in a single
 * company-scoped round-trip, enforcing identical database read ACLs to
 * `getRecordById` and `getDatabase`.
 */
export async function batchHydrateRecords(
  db: Db,
  companyId: string,
  input: BatchHydrateCompanyRecordsInput,
  actor?: RecordServiceActor,
): Promise<BatchHydrateCompanyRecordsResponse> {
  const uniqueRecordIds = Array.from(new Set(input.recordIds));
  const uniqueDatabaseIds = Array.from(new Set(input.databaseIds));

  if (uniqueRecordIds.length === 0 && uniqueDatabaseIds.length === 0) {
    return {
      records: [],
      redactedRecordIds: [],
      missingRecordIds: [],
      databases: [],
      redactedDatabaseIds: [],
      missingDatabaseIds: [],
    };
  }

  const recordWhere = [
    eq(records.companyId, companyId),
    inArray(records.id, uniqueRecordIds),
    ...(input.includeArchived
      ? []
      : [isNull(records.archivedAt), isNull(recordDatabases.archivedAt)]),
  ];

  const [foundRecordEntries, explicitDbRows] = await Promise.all([
    uniqueRecordIds.length > 0
      ? db
          .select({
            record: records,
            database: recordDatabases,
          })
          .from(records)
          .innerJoin(recordDatabases, eq(recordDatabases.id, records.databaseId))
          .where(and(...recordWhere))
      : Promise.resolve([]),
    uniqueDatabaseIds.length > 0
      ? db
          .select()
          .from(recordDatabases)
          .where(
            and(
              eq(recordDatabases.companyId, companyId),
              inArray(recordDatabases.id, uniqueDatabaseIds),
              isNull(recordDatabases.archivedAt),
            ),
          )
      : Promise.resolve([]),
  ]);

  const recordById = new Map<string, CompanyRecordRow>();
  const dbRowById = new Map<string, RecordDatabaseRow>();
  for (const entry of foundRecordEntries) {
    recordById.set(entry.record.id, entry.record);
    dbRowById.set(entry.database.id, entry.database);
  }
  for (const dbRow of explicitDbRows) {
    dbRowById.set(dbRow.id, dbRow);
  }

  const allFoundDbIds = Array.from(dbRowById.keys());
  const permRows =
    allFoundDbIds.length > 0
      ? await db
          .select()
          .from(recordDatabasePermissions)
          .where(
            and(
              eq(recordDatabasePermissions.companyId, companyId),
              inArray(recordDatabasePermissions.databaseId, allFoundDbIds),
            ),
          )
      : [];

  const permsByDbId = new Map<string, RecordDatabasePermissionRow[]>();
  for (const row of permRows) {
    const list = permsByDbId.get(row.databaseId) ?? [];
    list.push(row);
    permsByDbId.set(row.databaseId, list);
  }

  const effectivePermsByDbId = new Map<string, Record<RecordPermissionAction, boolean>>();
  for (const [dbId, dbRow] of dbRowById.entries()) {
    effectivePermsByDbId.set(
      dbId,
      evaluateEffectivePermissions(actor, dbRow, permsByDbId.get(dbId) ?? []),
    );
  }

  const readableRecordRows: CompanyRecordRow[] = [];
  const redactedRecordIds: string[] = [];
  const missingRecordIds: string[] = [];
  const hydrationDbIdSet = new Set<string>();
  const returnedDbIdSet = new Set<string>();
  const missingDatabaseIdSet = new Set<string>();

  for (const recordId of uniqueRecordIds) {
    const row = recordById.get(recordId);
    if (!row) {
      missingRecordIds.push(recordId);
      continue;
    }
    const canRead = effectivePermsByDbId.get(row.databaseId)?.read ?? false;
    if (!canRead) {
      redactedRecordIds.push(recordId);
      continue;
    }
    readableRecordRows.push(row);
    hydrationDbIdSet.add(row.databaseId);
    // Match getDatabase: never return archived database details in `databases`,
    // and report discovered archived databases as missing so callers redacting
    // on 404 database reads behave identically even when databaseIds omitted it.
    if (dbRowById.get(row.databaseId)?.archivedAt === null) {
      returnedDbIdSet.add(row.databaseId);
    } else {
      missingDatabaseIdSet.add(row.databaseId);
    }
  }

  const redactedDatabaseIds: string[] = [];
  for (const dbId of uniqueDatabaseIds) {
    const dbRow = dbRowById.get(dbId);
    if (!dbRow || dbRow.archivedAt !== null) {
      missingDatabaseIdSet.add(dbId);
      continue;
    }
    const canRead = effectivePermsByDbId.get(dbId)?.read ?? false;
    if (!canRead) {
      redactedDatabaseIds.push(dbId);
      continue;
    }
    hydrationDbIdSet.add(dbId);
    returnedDbIdSet.add(dbId);
  }
  const missingDatabaseIds = Array.from(missingDatabaseIdSet);

  const hydrationDbIds = Array.from(hydrationDbIdSet);
  const returnedDbIds = Array.from(returnedDbIdSet);
  if (hydrationDbIds.length === 0) {
    return {
      records: [],
      redactedRecordIds,
      missingRecordIds,
      databases: [],
      redactedDatabaseIds,
      missingDatabaseIds,
    };
  }

  const readableRecordIds = readableRecordRows.map((r) => r.id);
  const documentIds = Array.from(
    new Set(
      readableRecordRows
        .map((r) => r.documentId)
        .filter((id): id is string => Boolean(id)),
    ),
  );

  const [allActiveColRows, allViewRows, countRows, docRows, issueRows] = await Promise.all([
    db
      .select()
      .from(recordColumns)
      .where(
        and(
          eq(recordColumns.companyId, companyId),
          inArray(recordColumns.databaseId, hydrationDbIds),
          isNull(recordColumns.archivedAt),
        ),
      )
      .orderBy(asc(recordColumns.position), asc(recordColumns.createdAt)),
    returnedDbIds.length > 0
      ? db
          .select()
          .from(recordViews)
          .where(
            and(
              eq(recordViews.companyId, companyId),
              inArray(recordViews.databaseId, returnedDbIds),
            ),
          )
          .orderBy(asc(recordViews.position), asc(recordViews.createdAt))
      : Promise.resolve([]),
    returnedDbIds.length > 0
      ? db
          .select({
            databaseId: records.databaseId,
            cnt: sql<number>`count(*)::int`,
          })
          .from(records)
          .where(
            and(
              eq(records.companyId, companyId),
              inArray(records.databaseId, returnedDbIds),
              isNull(records.archivedAt),
            ),
          )
          .groupBy(records.databaseId)
      : Promise.resolve([]),
    documentIds.length > 0
      ? db
          .select({
            id: documents.id,
            format: documents.format,
            latestBody: documents.latestBody,
            latestRevisionId: documents.latestRevisionId,
            latestRevisionNumber: documents.latestRevisionNumber,
            updatedAt: documents.updatedAt,
            updatedByUserId: documents.updatedByUserId,
            updatedByAgentId: documents.updatedByAgentId,
          })
          .from(documents)
          .where(and(eq(documents.companyId, companyId), inArray(documents.id, documentIds)))
      : Promise.resolve([]),
    readableRecordIds.length > 0
      ? (async () => {
          const visibleIssueJoin = await buildVisibleLinkedIssueJoinCondition(db, companyId, actor);
          return db
            .select({
              recordId: recordIssueLinks.recordId,
              linkId: recordIssueLinks.id,
              issueId: issues.id,
              identifier: issues.identifier,
              title: issues.title,
              status: issues.status,
              priority: issues.priority,
              assigneeAgentId: issues.assigneeAgentId,
              assigneeUserId: issues.assigneeUserId,
              relationship: recordIssueLinks.relationship,
              note: recordIssueLinks.note,
              createdAt: recordIssueLinks.createdAt,
            })
            .from(recordIssueLinks)
            .innerJoin(issues, visibleIssueJoin)
            .where(
              and(
                eq(recordIssueLinks.companyId, companyId),
                inArray(recordIssueLinks.recordId, readableRecordIds),
              ),
            )
            .orderBy(asc(recordIssueLinks.createdAt));
        })()
      : Promise.resolve([]),
  ]);

  const rawColsByDbId = new Map<string, RecordColumnRow[]>();
  for (const col of allActiveColRows) {
    const list = rawColsByDbId.get(col.databaseId) ?? [];
    list.push(col);
    rawColsByDbId.set(col.databaseId, list);
  }

  const enrichedAllCols = await enrichColumnRows(db, companyId, allActiveColRows);
  const enrichedColsByDbId = new Map<string, RecordColumn[]>();
  for (const col of enrichedAllCols) {
    const list = enrichedColsByDbId.get(col.databaseId) ?? [];
    list.push(col);
    enrichedColsByDbId.set(col.databaseId, list);
  }

  const viewsByDbId = new Map<string, RecordViewRow[]>();
  for (const view of allViewRows) {
    const list = viewsByDbId.get(view.databaseId) ?? [];
    list.push(view);
    viewsByDbId.set(view.databaseId, list);
  }

  const countByDbId = new Map<string, number>();
  for (const row of countRows) {
    countByDbId.set(row.databaseId, row.cnt);
  }

  const docSummaryById = new Map<string, RecordDocumentSummary>();
  for (const docRow of docRows) {
    docSummaryById.set(docRow.id, mapDocumentSummary(docRow));
  }

  const linkedIssuesByRecordId = new Map<string, RecordLinkedIssueSummary[]>();
  for (const row of issueRows) {
    const list = linkedIssuesByRecordId.get(row.recordId) ?? [];
    list.push({
      linkId: row.linkId,
      issueId: row.issueId,
      identifier: row.identifier ?? null,
      title: row.title,
      status: row.status as IssueStatus,
      priority: row.priority as IssuePriority,
      assigneeAgentId: row.assigneeAgentId ?? null,
      assigneeUserId: row.assigneeUserId ?? null,
      relationship: row.relationship,
      note: row.note ?? null,
      createdAt: row.createdAt.toISOString(),
    });
    linkedIssuesByRecordId.set(row.recordId, list);
  }

  // Group readable records by databaseId so relations & attachments hydrate in batched queries per database.
  const recordsByDbId = new Map<string, CompanyRecordRow[]>();
  for (const row of readableRecordRows) {
    const list = recordsByDbId.get(row.databaseId) ?? [];
    list.push(row);
    recordsByDbId.set(row.databaseId, list);
  }

  const hydratedRecordById = new Map<string, CompanyRecordDetail>();
  await Promise.all(
    Array.from(recordsByDbId.entries()).map(async ([dbId, dbRecords]) => {
      const databaseRow = dbRowById.get(dbId)!;
      const activeColumns = rawColsByDbId.get(dbId) ?? [];
      const effectivePermissions = effectivePermsByDbId.get(dbId)!;
      const [relationsByRecordId, attachmentsResult] = await Promise.all([
        loadHydratedRelationsForRecords({
          tx: db,
          companyId,
          recordIds: dbRecords.map((r) => r.id),
          activeColumns,
          actor,
        }),
        loadHydratedAttachmentsForRecordsInTx({
          tx: db,
          companyId,
          recordRows: dbRecords,
          activeColumns,
        }),
      ]);

      for (const recordRow of dbRecords) {
        const documentSummary = recordRow.documentId
          ? (docSummaryById.get(recordRow.documentId) ?? null)
          : null;
        const linkedIssues = linkedIssuesByRecordId.get(recordRow.id) ?? [];
        const hydratedBase = projectHydratedCompanyRecord({
          row: recordRow,
          databasePath: databaseRow.path,
          activeColumns,
          relationsByColumnId: relationsByRecordId.get(recordRow.id) ?? {},
          attachmentsByColumnId: attachmentsResult.attachmentsByRecordId.get(recordRow.id) ?? {},
          docMeta: {
            hasBody: Boolean(documentSummary && documentSummary.body.length > 0),
            body: documentSummary?.body ?? null,
          },
          includeBody: true,
          linkedIssueCount: linkedIssues.length,
        });

        hydratedRecordById.set(recordRow.id, {
          ...hydratedBase,
          body: documentSummary?.body ?? null,
          document: documentSummary,
          linkedIssues,
          attachments: attachmentsResult.allAttachmentsByRecordId.get(recordRow.id) ?? [],
          databaseAccessMode: databaseRow.accessMode,
          effectivePermissions,
        });
      }
    }),
  );

  const hydratedRecords: CompanyRecordDetail[] = [];
  for (const recordRow of readableRecordRows) {
    const detail = hydratedRecordById.get(recordRow.id);
    if (detail) hydratedRecords.push(detail);
  }

  const hydratedDatabases: RecordDatabaseDetail[] = returnedDbIds.map((dbId) => {
    const databaseRow = dbRowById.get(dbId)!;
    const activeColRows = rawColsByDbId.get(dbId) ?? [];
    const enrichedActive = enrichedColsByDbId.get(dbId) ?? [];
    const viewRows = viewsByDbId.get(dbId) ?? [];
    const views = viewRows.map((row) => mapViewRow(row, activeColRows));
    const defaultViewId = views.find((v) => v.isDefault)?.id ?? views[0]?.id ?? null;
    const recordCount = countByDbId.get(dbId) ?? 0;
    const derivedJsonSchema = deriveRecordDatabaseJsonSchema(databaseRow, activeColRows);
    const dbPerms = permsByDbId.get(dbId) ?? [];
    const effectivePermissions = effectivePermsByDbId.get(dbId)!;
    const base = mapDatabaseRow(databaseRow, {
      columns: enrichedActive,
      views,
      defaultViewId,
      recordCount,
      columnCount: enrichedActive.length,
    });
    return {
      ...base,
      columns: enrichedActive,
      views,
      derivedJsonSchema,
      recordCount,
      permissions: dbPerms.map(mapPermissionRow),
      effectivePermissions,
    };
  });

  return {
    records: hydratedRecords,
    redactedRecordIds,
    missingRecordIds,
    databases: hydratedDatabases,
    redactedDatabaseIds,
    missingDatabaseIds,
  };
}
