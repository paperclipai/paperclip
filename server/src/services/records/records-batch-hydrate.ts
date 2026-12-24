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
import { createConcurrencyLimiter } from "../attention-summary-enrichment.js";
import { enrichColumnRows } from "./columns.js";
import {
  computeHasStandardTrustReadersByDatabaseId,
  evaluateEffectivePermissions,
  mapDocumentSummary,
  type RecordServiceActor,
} from "./common.js";
import { isLowTrustRecordActor } from "./trust-policy.js";
import { assembleRecordDatabaseDetail } from "./databases.js";
import {
  loadBatchHydratedAttachments,
  loadBatchHydratedRelations,
} from "./records-batch-hydrate-loaders.js";
import {
  assembleCompanyRecordDetail,
  buildVisibleLinkedIssueJoinCondition,
} from "./records-hydrate.js";

const MAX_DB_HYDRATION_CONCURRENCY = 4;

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

  const hasStdReadersByDbId =
    actor && isLowTrustRecordActor(actor) && dbRowById.size > 0
      ? await computeHasStandardTrustReadersByDatabaseId(
          db,
          companyId,
          [...dbRowById.values()],
          permsByDbId,
        )
      : null;

  const effectivePermsByDbId = new Map<string, Record<RecordPermissionAction, boolean>>();
  for (const [dbId, dbRow] of dbRowById.entries()) {
    effectivePermsByDbId.set(
      dbId,
      evaluateEffectivePermissions(
        actor,
        dbRow,
        permsByDbId.get(dbId) ?? [],
        hasStdReadersByDbId
          ? { hasStandardTrustReaders: hasStdReadersByDbId.get(dbId) ?? true }
          : undefined,
      ),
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

  const runBounded = createConcurrencyLimiter(MAX_DB_HYDRATION_CONCURRENCY);
  const preloadedTargetDbById = new Map<string, { path: string; name: string }>();
  for (const [dbId, dbRow] of dbRowById.entries()) {
    preloadedTargetDbById.set(dbId, { path: dbRow.path, name: dbRow.name });
  }

  const allActiveColRowsPromise = runBounded(() =>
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
  );

  const rawColsByDbIdPromise = allActiveColRowsPromise.then((allActiveColRows) => {
    const rawColsByDbId = new Map<string, RecordColumnRow[]>();
    for (const col of allActiveColRows) {
      const list = rawColsByDbId.get(col.databaseId) ?? [];
      list.push(col);
      rawColsByDbId.set(col.databaseId, list);
    }
    return { allActiveColRows, rawColsByDbId };
  });

  const [
    { rawColsByDbId },
    allViewRows,
    countRows,
    docRows,
    issueRows,
    enrichedAllCols,
    relationsByRecordId,
    attachmentsResult,
  ] = await Promise.all([
    rawColsByDbIdPromise,
    returnedDbIds.length > 0
      ? runBounded(() =>
          db
            .select()
            .from(recordViews)
            .where(
              and(
                eq(recordViews.companyId, companyId),
                inArray(recordViews.databaseId, returnedDbIds),
              ),
            )
            .orderBy(asc(recordViews.position), asc(recordViews.createdAt)),
        )
      : Promise.resolve([]),
    returnedDbIds.length > 0
      ? runBounded(() =>
          db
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
            .groupBy(records.databaseId),
        )
      : Promise.resolve([]),
    documentIds.length > 0
      ? runBounded(() =>
          db
            .select({
              id: documents.id,
              format: documents.format,
              latestBody: documents.latestBody,
              latestRevisionId: documents.latestRevisionId,
              latestRevisionNumber: documents.latestRevisionNumber,
              sourceTrust: documents.sourceTrust,
              updatedAt: documents.updatedAt,
              updatedByUserId: documents.updatedByUserId,
              updatedByAgentId: documents.updatedByAgentId,
            })
            .from(documents)
            .where(and(eq(documents.companyId, companyId), inArray(documents.id, documentIds))),
        )
      : Promise.resolve([]),
    readableRecordIds.length > 0
      ? runBounded(async () => {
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
        })
      : Promise.resolve([]),
    rawColsByDbIdPromise.then(({ allActiveColRows }) =>
      enrichColumnRows(db, companyId, allActiveColRows, {
        targetDbById: preloadedTargetDbById,
        scheduleQuery: runBounded,
      }),
    ),
    rawColsByDbIdPromise.then(({ rawColsByDbId: colsByDbId }) =>
      loadBatchHydratedRelations({
        tx: db,
        companyId,
        recordRows: readableRecordRows,
        rawColsByDbId: colsByDbId,
        effectivePermsByDbId,
        actor,
        runBounded,
      }),
    ),
    rawColsByDbIdPromise.then(({ rawColsByDbId: colsByDbId }) =>
      loadBatchHydratedAttachments({
        tx: db,
        companyId,
        recordRows: readableRecordRows,
        rawColsByDbId: colsByDbId,
        runBounded,
      }),
    ),
  ]);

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

  const hydratedRecords: CompanyRecordDetail[] = readableRecordRows.map((recordRow) => {
    const databaseRow = dbRowById.get(recordRow.databaseId)!;
    const activeColumns = rawColsByDbId.get(recordRow.databaseId) ?? [];
    const effectivePermissions = effectivePermsByDbId.get(recordRow.databaseId)!;
    const documentSummary = recordRow.documentId
      ? (docSummaryById.get(recordRow.documentId) ?? null)
      : null;
    const linkedIssues = linkedIssuesByRecordId.get(recordRow.id) ?? [];
    return assembleCompanyRecordDetail({
      row: recordRow,
      database: databaseRow,
      activeColumns,
      relationsByColumnId: relationsByRecordId.get(recordRow.id) ?? {},
      attachmentsByColumnId: attachmentsResult.attachmentsByRecordId.get(recordRow.id) ?? {},
      attachments: attachmentsResult.allAttachmentsByRecordId.get(recordRow.id) ?? [],
      documentSummary,
      linkedIssues,
      effectivePermissions,
      actor,
    });
  });

  const hydratedDatabases: RecordDatabaseDetail[] = returnedDbIds.map((dbId) =>
    assembleRecordDatabaseDetail({
      databaseRow: dbRowById.get(dbId)!,
      activeColRows: rawColsByDbId.get(dbId) ?? [],
      enrichedActive: enrichedColsByDbId.get(dbId) ?? [],
      viewRows: viewsByDbId.get(dbId) ?? [],
      recordCount: countByDbId.get(dbId) ?? 0,
      permRows: permsByDbId.get(dbId) ?? [],
      effectivePermissions: effectivePermsByDbId.get(dbId)!,
    }),
  );

  return {
    records: hydratedRecords,
    redactedRecordIds,
    missingRecordIds,
    databases: hydratedDatabases,
    redactedDatabaseIds,
    missingDatabaseIds,
  };
}
