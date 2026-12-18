import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  documentRevisions,
  documents,
  heartbeatRuns,
  issues,
  recordColumns,
  recordDatabasePermissions,
  recordDatabases,
  recordIssueLinks,
  recordRelations,
  records,
  type CompanyRecordRow,
  type Db,
  type RecordColumnRow,
  type RecordDatabasePermissionRow,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import {
  projectRecordPropertiesOutput,
  type CompanyRecord,
  type CompanyRecordDetail,
  type IssueLinkedRecordSummary,
  type IssuePriority,
  type IssueStatus,
  type LinkRecordIssueInput,
  type RecordChangeIssueRef,
  type RecordChangeIssueUpdateRef,
  type RecordDocumentSummary,
  type RecordExternalRef,
  type RecordHydratedAttachment,
  type RecordHydratedRelationItem,
  type RecordIssueLinkRelationship,
  type RecordLinkedIssueSummary,
} from "@paperclipai/shared";
import { notFound } from "../../errors.js";
import { authorizationService, issueReadSqlCondition } from "../authorization.js";
import { prepareDocumentRevisionStorageInTx } from "../document-revision-delta.js";
import {
  assertDatabasePermission,
  decodeRefParam,
  evaluateEffectivePermissions,
  isUuid,
  loadDatabasePermissionRows,
  mapDocumentSummary,
  toAuthorizationActorForRecords,
  type DbOrTx,
  type RecordServiceActor,
} from "./common.js";
import { loadHydratedAttachmentsForRecordsInTx } from "./records-attachments.js";
import { appendRecordChangeInTx } from "./records-history.js";

function extractExternalRef(row: CompanyRecordRow): RecordExternalRef | null {
  if (!row.externalProvider || !row.externalId) return null;
  return {
    provider: row.externalProvider,
    objectType: row.externalObjectType ?? null,
    externalId: row.externalId,
    url: row.externalUrl ?? null,
    syncedAt: row.externalSyncedAt ? row.externalSyncedAt.toISOString() : null,
  };
}

export async function loadActiveColumnsForDatabase(
  tx: DbOrTx,
  companyId: string,
  databaseId: string,
): Promise<RecordColumnRow[]> {
  return tx
    .select()
    .from(recordColumns)
    .where(
      and(
        eq(recordColumns.companyId, companyId),
        eq(recordColumns.databaseId, databaseId),
        isNull(recordColumns.archivedAt),
      ),
    )
    .orderBy(asc(recordColumns.position), asc(recordColumns.createdAt));
}

export async function loadHydratedRelationsForRecords(params: {
  tx: DbOrTx;
  companyId: string;
  recordIds: readonly string[];
  activeColumns: readonly RecordColumnRow[];
  actor?: RecordServiceActor;
}): Promise<Map<string, Record<string, RecordHydratedRelationItem[]>>> {
  const { tx, companyId, recordIds, activeColumns, actor } = params;
  const result = new Map<string, Record<string, RecordHydratedRelationItem[]>>();
  for (const recId of recordIds) {
    result.set(recId, {});
  }

  const relationCols = activeColumns.filter((c) => c.kind === "relation");
  if (recordIds.length === 0 || relationCols.length === 0) {
    return result;
  }

  const forwardCols = relationCols.filter((c) => c.isCanonicalEdgeOwner);
  const reverseCols = relationCols.filter(
    (c) => !c.isCanonicalEdgeOwner && Boolean(c.pairedColumnId),
  );

  interface RawEdgeTarget {
    sourceRecordId: string;
    columnIds: string[];
    targetId: string;
    targetRecordKey: string | null;
    targetTitle: string;
    targetDatabaseId: string;
    targetDatabasePath: string;
    targetDatabaseAccessMode: RecordDatabaseRow["accessMode"];
    targetDatabaseCreatedByUserId: string | null;
  }

  const reverseByCanonicalId = new Map<string, RecordColumnRow[]>();
  for (const col of reverseCols) {
    const canonicalId = col.pairedColumnId!;
    const list = reverseByCanonicalId.get(canonicalId) ?? [];
    list.push(col);
    reverseByCanonicalId.set(canonicalId, list);
  }

  const [forwardRows, reverseRows] = await Promise.all([
    forwardCols.length > 0
      ? tx
          .select({
            canonicalColumnId: recordRelations.canonicalColumnId,
            fromRecordId: recordRelations.fromRecordId,
            toRecordId: records.id,
            toRecordKey: records.recordKey,
            toTitle: records.title,
            toDatabaseId: records.databaseId,
            toDatabasePath: recordDatabases.path,
            toDatabaseAccessMode: recordDatabases.accessMode,
            toDatabaseCreatedByUserId: recordDatabases.createdByUserId,
          })
          .from(recordRelations)
          .innerJoin(
            records,
            and(eq(records.id, recordRelations.toRecordId), isNull(records.archivedAt)),
          )
          .innerJoin(recordDatabases, eq(recordDatabases.id, records.databaseId))
          .where(
            and(
              eq(recordRelations.companyId, companyId),
              inArray(
                recordRelations.canonicalColumnId,
                [...new Set(forwardCols.map((c) => c.id))],
              ),
              inArray(recordRelations.fromRecordId, [...recordIds]),
            ),
          )
          .orderBy(asc(recordRelations.fromPosition), asc(recordRelations.createdAt))
      : Promise.resolve([]),
    reverseCols.length > 0
      ? tx
          .select({
            canonicalColumnId: recordRelations.canonicalColumnId,
            toRecordId: recordRelations.toRecordId,
            fromRecordId: records.id,
            fromRecordKey: records.recordKey,
            fromTitle: records.title,
            fromDatabaseId: records.databaseId,
            fromDatabasePath: recordDatabases.path,
            fromDatabaseAccessMode: recordDatabases.accessMode,
            fromDatabaseCreatedByUserId: recordDatabases.createdByUserId,
          })
          .from(recordRelations)
          .innerJoin(
            records,
            and(eq(records.id, recordRelations.fromRecordId), isNull(records.archivedAt)),
          )
          .innerJoin(recordDatabases, eq(recordDatabases.id, records.databaseId))
          .where(
            and(
              eq(recordRelations.companyId, companyId),
              inArray(recordRelations.canonicalColumnId, [...reverseByCanonicalId.keys()]),
              inArray(recordRelations.toRecordId, [...recordIds]),
            ),
          )
          .orderBy(asc(recordRelations.toPosition), asc(recordRelations.createdAt))
      : Promise.resolve([]),
  ]);

  const rawTargets: RawEdgeTarget[] = [];

  for (const row of forwardRows) {
    rawTargets.push({
      sourceRecordId: row.fromRecordId,
      columnIds: [row.canonicalColumnId],
      targetId: row.toRecordId,
      targetRecordKey: row.toRecordKey ?? null,
      targetTitle: row.toTitle,
      targetDatabaseId: row.toDatabaseId,
      targetDatabasePath: row.toDatabasePath,
      targetDatabaseAccessMode: row.toDatabaseAccessMode,
      targetDatabaseCreatedByUserId: row.toDatabaseCreatedByUserId ?? null,
    });
  }

  for (const row of reverseRows) {
    const mappedCols = reverseByCanonicalId.get(row.canonicalColumnId) ?? [];
    if (mappedCols.length === 0) continue;
    rawTargets.push({
      sourceRecordId: row.toRecordId,
      columnIds: mappedCols.map((c) => c.id),
      targetId: row.fromRecordId,
      targetRecordKey: row.fromRecordKey ?? null,
      targetTitle: row.fromTitle,
      targetDatabaseId: row.fromDatabaseId,
      targetDatabasePath: row.fromDatabasePath,
      targetDatabaseAccessMode: row.fromDatabaseAccessMode,
      targetDatabaseCreatedByUserId: row.fromDatabaseCreatedByUserId ?? null,
    });
  }

  const unreadableDbIds = new Set<string>();
  if (actor && rawTargets.length > 0) {
    const targetDbs = new Map<
      string,
      { accessMode: RecordDatabaseRow["accessMode"]; createdByUserId: string | null }
    >();
    for (const edge of rawTargets) {
      targetDbs.set(edge.targetDatabaseId, {
        accessMode: edge.targetDatabaseAccessMode,
        createdByUserId: edge.targetDatabaseCreatedByUserId,
      });
    }

    if (targetDbs.size > 0) {
      const targetDbIds = [...targetDbs.keys()];
      const permRows = await tx
        .select()
        .from(recordDatabasePermissions)
        .where(
          and(
            eq(recordDatabasePermissions.companyId, companyId),
            inArray(recordDatabasePermissions.databaseId, targetDbIds),
          ),
        );
      const permsByDbId = new Map<string, RecordDatabasePermissionRow[]>();
      for (const p of permRows) {
        const list = permsByDbId.get(p.databaseId) ?? [];
        list.push(p);
        permsByDbId.set(p.databaseId, list);
      }
      for (const [dbId, dbMeta] of targetDbs.entries()) {
        const canRead = evaluateEffectivePermissions(
          actor,
          dbMeta,
          permsByDbId.get(dbId) ?? [],
        ).read;
        if (!canRead) {
          unreadableDbIds.add(dbId);
        }
      }
    }
  }

  for (const edge of rawTargets) {
    const byCol = result.get(edge.sourceRecordId);
    if (!byCol) continue;
    const isRedacted = unreadableDbIds.has(edge.targetDatabaseId);
    const item: RecordHydratedRelationItem = isRedacted
      ? {
          id: edge.targetId,
          recordKey: null,
          title: "Private record",
          databaseId: edge.targetDatabaseId,
          redacted: true,
        }
      : {
          id: edge.targetId,
          recordKey: edge.targetRecordKey,
          title: edge.targetTitle,
          databaseId: edge.targetDatabaseId,
          databasePath: edge.targetDatabasePath,
        };

    for (const colId of edge.columnIds) {
      const list = byCol[colId] ?? [];
      list.push(item);
      byCol[colId] = list;
    }
  }

  // Ensure every active relation column has an array entry on every hydrated record
  for (const recId of recordIds) {
    const byCol = result.get(recId)!;
    for (const col of relationCols) {
      byCol[col.id] ??= [];
    }
  }

  return result;
}

export async function buildVisibleLinkedIssueJoinCondition(
  tx: DbOrTx,
  companyId: string,
  actor?: RecordServiceActor,
) {
  const issueReadCond = actor
    ? await issueReadSqlCondition(tx as Db, toAuthorizationActorForRecords(actor, companyId))
    : undefined;
  return and(
    eq(issues.id, recordIssueLinks.issueId),
    isNull(issues.hiddenAt),
    ...(issueReadCond ? [issueReadCond] : []),
  );
}

export function projectHydratedCompanyRecord(params: {
  row: CompanyRecordRow;
  databasePath: string;
  activeColumns: readonly RecordColumnRow[];
  relationsByColumnId: Record<string, RecordHydratedRelationItem[]>;
  attachmentsByColumnId: Record<
    string,
    Awaited<ReturnType<typeof loadHydratedAttachmentsForRecordsInTx>>["attachmentsByRecordId"] extends Map<
      string,
      Record<string, infer T>
    >
      ? T
      : never
  >;
  attachments?: RecordHydratedAttachment[];
  docMeta?: { hasBody: boolean; body: string | null };
  includeBody: boolean;
  linkedIssueCount: number;
}): CompanyRecord {
  const {
    row,
    databasePath,
    activeColumns,
    relationsByColumnId,
    attachmentsByColumnId,
    attachments,
    docMeta,
    includeBody,
    linkedIssueCount,
  } = params;
  const rawValues = row.values ?? {};
  const properties = projectRecordPropertiesOutput(
    activeColumns,
    rawValues,
    relationsByColumnId,
    attachmentsByColumnId,
  );

  return {
    id: row.id,
    companyId: row.companyId,
    databaseId: row.databaseId,
    databasePath,
    title: row.title,
    properties,
    rawValues,
    relationsByColumnId,
    attachmentsByColumnId,
    ...(attachments !== undefined ? { attachments } : {}),
    recordKey: row.recordKey ?? null,
    naturalKeyHash: row.naturalKeyHash ?? null,
    documentId: row.documentId ?? null,
    hasBody: docMeta?.hasBody ?? false,
    ...(includeBody ? { body: docMeta?.body ?? null } : {}),
    externalRef: extractExternalRef(row),
    generation: row.generation,
    position: row.position,
    linkedIssueCount,
    createdByUserId: row.createdByUserId ?? null,
    createdByAgentId: row.createdByAgentId ?? null,
    updatedByUserId: row.updatedByUserId ?? null,
    updatedByAgentId: row.updatedByAgentId ?? null,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function hydrateCompanyRecordsInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: Pick<RecordDatabaseRow, "id" | "path">;
  recordRows: readonly CompanyRecordRow[];
  activeColumns?: readonly RecordColumnRow[];
  includeBody?: boolean;
  actor?: RecordServiceActor;
  preloadedAttachments?: Awaited<ReturnType<typeof loadHydratedAttachmentsForRecordsInTx>>;
}): Promise<CompanyRecord[]> {
  const {
    tx,
    companyId,
    database,
    recordRows,
    includeBody = false,
    actor,
    preloadedAttachments,
  } = params;
  if (recordRows.length === 0) return [];

  const activeColumns =
    params.activeColumns ?? (await loadActiveColumnsForDatabase(tx, companyId, database.id));
  const recordIds = recordRows.map((r) => r.id);
  const documentIds = recordRows
    .map((r) => r.documentId)
    .filter((id): id is string => Boolean(id));

  const [relationsByRecordId, attachmentsResult, issueCountRows, docRows] = await Promise.all([
    loadHydratedRelationsForRecords({ tx, companyId, recordIds, activeColumns, actor }),
    preloadedAttachments
      ? Promise.resolve(preloadedAttachments)
      : loadHydratedAttachmentsForRecordsInTx({ tx, companyId, recordRows, activeColumns }),
    (async () => {
      const visibleIssueJoin = await buildVisibleLinkedIssueJoinCondition(tx, companyId, actor);
      return tx
        .select({
          recordId: recordIssueLinks.recordId,
          cnt: sql<number>`count(*)::int`,
        })
        .from(recordIssueLinks)
        .innerJoin(issues, visibleIssueJoin)
        .where(
          and(
            eq(recordIssueLinks.companyId, companyId),
            inArray(recordIssueLinks.recordId, recordIds),
          ),
        )
        .groupBy(recordIssueLinks.recordId);
    })(),
    documentIds.length > 0
      ? tx
          .select({
            id: documents.id,
            hasNonEmptyBody: sql<boolean>`length(${documents.latestBody}) > 0`,
            ...(includeBody ? { latestBody: documents.latestBody } : {}),
          })
          .from(documents)
          .where(and(eq(documents.companyId, companyId), inArray(documents.id, documentIds)))
      : Promise.resolve([]),
  ]);

  const issueCounts = new Map<string, number>();
  for (const row of issueCountRows) {
    issueCounts.set(row.recordId, row.cnt);
  }

  const docById = new Map<string, { hasBody: boolean; body: string | null }>();
  for (const d of docRows as Array<{
    id: string;
    hasNonEmptyBody: boolean;
    latestBody?: string;
  }>) {
    docById.set(d.id, {
      hasBody: Boolean(d.hasNonEmptyBody),
      body: d.latestBody ?? null,
    });
  }

  return recordRows.map((row) =>
    projectHydratedCompanyRecord({
      row,
      databasePath: database.path,
      activeColumns,
      relationsByColumnId: relationsByRecordId.get(row.id) ?? {},
      attachmentsByColumnId: attachmentsResult.attachmentsByRecordId.get(row.id) ?? {},
      attachments: attachmentsResult.allAttachmentsByRecordId.get(row.id) ?? [],
      docMeta: row.documentId ? docById.get(row.documentId) : undefined,
      includeBody,
      linkedIssueCount: issueCounts.get(row.id) ?? 0,
    }),
  );
}

export function assembleCompanyRecordDetail(params: {
  row: CompanyRecordRow;
  database: Pick<RecordDatabaseRow, "path"> & Partial<Pick<RecordDatabaseRow, "accessMode">>;
  activeColumns: readonly RecordColumnRow[];
  relationsByColumnId: Record<string, RecordHydratedRelationItem[]>;
  attachmentsByColumnId: Record<
    string,
    Awaited<ReturnType<typeof loadHydratedAttachmentsForRecordsInTx>>["attachmentsByRecordId"] extends Map<
      string,
      Record<string, infer T>
    >
      ? T
      : never
  >;
  attachments: RecordHydratedAttachment[];
  documentSummary: RecordDocumentSummary | null;
  linkedIssues: RecordLinkedIssueSummary[];
  effectivePermissions?: Record<import("@paperclipai/shared").RecordPermissionAction, boolean>;
}): CompanyRecordDetail {
  const {
    row,
    database,
    activeColumns,
    relationsByColumnId,
    attachmentsByColumnId,
    attachments,
    documentSummary,
    linkedIssues,
    effectivePermissions,
  } = params;

  const hydratedBase = projectHydratedCompanyRecord({
    row,
    databasePath: database.path,
    activeColumns,
    relationsByColumnId,
    attachmentsByColumnId,
    docMeta: {
      hasBody: Boolean(documentSummary && documentSummary.body.length > 0),
      body: documentSummary?.body ?? null,
    },
    includeBody: true,
    linkedIssueCount: linkedIssues.length,
  });

  return {
    ...hydratedBase,
    body: documentSummary?.body ?? null,
    document: documentSummary,
    linkedIssues,
    attachments,
    ...(database.accessMode !== undefined ? { databaseAccessMode: database.accessMode } : {}),
    ...(effectivePermissions !== undefined ? { effectivePermissions } : {}),
  };
}

export async function hydrateCompanyRecordDetailInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: Pick<RecordDatabaseRow, "id" | "path"> &
    Partial<Pick<RecordDatabaseRow, "accessMode" | "createdByUserId">>;
  recordRow: CompanyRecordRow;
  activeColumns?: readonly RecordColumnRow[];
  actor?: RecordServiceActor;
  /** Permission rows for `database` the caller already loaded in this transaction. */
  permissionRows?: readonly RecordDatabasePermissionRow[];
  /** The record's current document summary when the caller just wrote or read it. */
  documentSummary?: RecordDocumentSummary | null;
}): Promise<CompanyRecordDetail> {
  const { tx, companyId, database, recordRow, actor } = params;
  const activeColumns =
    params.activeColumns ?? (await loadActiveColumnsForDatabase(tx, companyId, database.id));
  const preloadedDocument =
    params.documentSummary !== undefined &&
    (params.documentSummary?.documentId ?? null) === (recordRow.documentId ?? null)
      ? params.documentSummary
      : undefined;

  const [relationsByRecordId, attachmentsResult, permRows, documentSummary, issueRows] =
    await Promise.all([
      loadHydratedRelationsForRecords({
        tx,
        companyId,
        recordIds: [recordRow.id],
        activeColumns,
        actor,
      }),
      loadHydratedAttachmentsForRecordsInTx({
        tx,
        companyId,
        recordRows: [recordRow],
        activeColumns,
      }),
      database.accessMode
        ? params.permissionRows
          ? Promise.resolve(params.permissionRows)
          : loadDatabasePermissionRows(tx, companyId, database.id)
        : Promise.resolve(undefined),
      preloadedDocument !== undefined
        ? Promise.resolve<RecordDocumentSummary | null>(preloadedDocument)
        : recordRow.documentId
        ? tx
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
            .where(and(eq(documents.companyId, companyId), eq(documents.id, recordRow.documentId)))
            .limit(1)
            .then(([docRow]) => (docRow ? mapDocumentSummary(docRow) : null))
        : Promise.resolve<RecordDocumentSummary | null>(null),
      (async () => {
        const visibleIssueJoin = await buildVisibleLinkedIssueJoinCondition(tx, companyId, actor);
        return tx
          .select({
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
              eq(recordIssueLinks.recordId, recordRow.id),
            ),
          )
          .orderBy(asc(recordIssueLinks.createdAt));
      })(),
    ]);

  const effectivePermissions =
    database.accessMode && permRows
      ? evaluateEffectivePermissions(
          actor,
          {
            accessMode: database.accessMode,
            createdByUserId: database.createdByUserId ?? null,
          },
          permRows,
        )
      : undefined;

  const linkedIssues: RecordLinkedIssueSummary[] = issueRows.map((row) => ({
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
  }));

  return assembleCompanyRecordDetail({
    row: recordRow,
    database,
    activeColumns,
    relationsByColumnId: relationsByRecordId.get(recordRow.id) ?? {},
    attachmentsByColumnId: attachmentsResult.attachmentsByRecordId.get(recordRow.id) ?? {},
    attachments: attachmentsResult.allAttachmentsByRecordId.get(recordRow.id) ?? [],
    documentSummary,
    linkedIssues,
    effectivePermissions,
  });
}

async function resolveValidRunIdInTx(
  tx: DbOrTx,
  companyId: string,
  runId: string | null | undefined,
): Promise<string | null> {
  if (!runId || !isUuid(runId)) return null;
  const [found] = await tx
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)))
    .limit(1);
  return found?.id ?? null;
}

export async function upsertRecordDocumentInTx(params: {
  tx: DbOrTx;
  companyId: string;
  existingDocumentId: string | null;
  title: string;
  body: string;
  changeSummary?: string | null;
  actor?: RecordServiceActor;
}): Promise<{
  documentId: string;
  document: RecordDocumentSummary;
  revisionId: string | null;
  revisionNumber: number;
  changed: boolean;
}> {
  const { tx, companyId, existingDocumentId, title, body, changeSummary, actor } = params;
  const now = new Date();
  const createdByRunId = await resolveValidRunIdInTx(tx, companyId, actor?.runId);

  if (!existingDocumentId) {
    const [doc] = await tx
      .insert(documents)
      .values({
        companyId,
        title,
        format: "markdown",
        latestBody: body,
        latestRevisionId: null,
        latestRevisionNumber: 1,
        createdByAgentId: actor?.agentId ?? null,
        createdByUserId: actor?.userId ?? null,
        updatedByAgentId: actor?.agentId ?? null,
        updatedByUserId: actor?.userId ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    const [revision] = await tx
      .insert(documentRevisions)
      .values({
        companyId,
        documentId: doc!.id,
        revisionNumber: 1,
        title,
        format: "markdown",
        body,
        storageMode: "snapshot",
        baseRevisionNumber: null,
        bodyLength: body.length,
        changeSummary: changeSummary ?? null,
        createdByAgentId: actor?.agentId ?? null,
        createdByUserId: actor?.userId ?? null,
        createdByRunId,
        createdAt: now,
      })
      .returning();

    const [updatedDoc] = await tx
      .update(documents)
      .set({ latestRevisionId: revision!.id })
      .where(eq(documents.id, doc!.id))
      .returning();

    return {
      documentId: updatedDoc!.id,
      document: mapDocumentSummary(updatedDoc!),
      revisionId: revision!.id,
      revisionNumber: 1,
      changed: true,
    };
  }

  const [existingDoc] = await tx
    .select()
    .from(documents)
    .where(and(eq(documents.companyId, companyId), eq(documents.id, existingDocumentId)))
    .for("update")
    .limit(1);

  if (!existingDoc) {
    return upsertRecordDocumentInTx({
      ...params,
      existingDocumentId: null,
    });
  }

  // No-op guard: skip inserting a duplicate revision when body text did not change.
  if (existingDoc.latestBody === body) {
    let currentDoc = existingDoc;
    if (existingDoc.title !== title) {
      const [renamed] = await tx
        .update(documents)
        .set({ title, updatedAt: now })
        .where(eq(documents.id, existingDoc.id))
        .returning();
      if (renamed) currentDoc = renamed;
    }
    return {
      documentId: currentDoc.id,
      document: mapDocumentSummary(currentDoc),
      revisionId: currentDoc.latestRevisionId ?? null,
      revisionNumber: currentDoc.latestRevisionNumber,
      changed: false,
    };
  }

  const nextRevisionNumber = existingDoc.latestRevisionNumber + 1;
  const prepared = await prepareDocumentRevisionStorageInTx(tx, {
    documentId: existingDoc.id,
    nextRevisionNumber,
    prevBody: existingDoc.latestBody,
    nextBody: body,
  });

  const [revision] = await tx
    .insert(documentRevisions)
    .values({
      companyId,
      documentId: existingDoc.id,
      revisionNumber: nextRevisionNumber,
      title,
      format: "markdown",
      body: prepared.storedBody,
      storageMode: prepared.storageMode,
      baseRevisionNumber: prepared.baseRevisionNumber,
      bodyLength: prepared.bodyLength,
      changeSummary: changeSummary ?? null,
      createdByAgentId: actor?.agentId ?? null,
      createdByUserId: actor?.userId ?? null,
      createdByRunId,
      createdAt: now,
    })
    .returning();

  const [updatedDoc] = await tx
    .update(documents)
    .set({
      title,
      latestBody: body,
      latestRevisionId: revision!.id,
      latestRevisionNumber: nextRevisionNumber,
      updatedByAgentId: actor?.agentId ?? null,
      updatedByUserId: actor?.userId ?? null,
      updatedAt: now,
    })
    .where(eq(documents.id, existingDoc.id))
    .returning();

  return {
    documentId: updatedDoc!.id,
    document: mapDocumentSummary(updatedDoc!),
    revisionId: revision!.id,
    revisionNumber: nextRevisionNumber,
    changed: true,
  };
}

export async function syncRecordDocumentTitleInTx(
  tx: DbOrTx,
  companyId: string,
  documentId: string,
  nextTitle: string,
): Promise<void> {
  await tx
    .update(documents)
    .set({ title: nextTitle, updatedAt: new Date() })
    .where(and(eq(documents.companyId, companyId), eq(documents.id, documentId)));
}

export async function resolveIssueInCompanyOrThrow(
  tx: DbOrTx,
  companyId: string,
  issueRef: string,
  actor?: RecordServiceActor,
): Promise<{ id: string; companyId: string; identifier: string | null }> {
  const decoded = decodeRefParam(issueRef);
  if (!decoded) {
    throw notFound("Task not found");
  }

  let found: { id: string; companyId: string; identifier: string | null } | undefined;
  if (isUuid(decoded)) {
    [found] = await tx
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.id, decoded),
          isNull(issues.hiddenAt),
        ),
      )
      .limit(1);
  } else {
    [found] = await tx
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          sql`upper(${issues.identifier}) = ${decoded.toUpperCase()}`,
          isNull(issues.hiddenAt),
        ),
      )
      .limit(1);
  }

  if (!found) {
    throw notFound(`Task "${issueRef}" not found`);
  }

  if (actor) {
    const decision = await authorizationService(tx as Db).decide({
      actor: toAuthorizationActorForRecords(actor, companyId),
      action: "issue:read",
      resource: {
        type: "issue",
        companyId,
        issueId: found.id,
      },
    });
    if (!decision.allowed) {
      throw notFound(`Task "${issueRef}" not found`);
    }
  }

  return found;
}

export interface LinkIssuesToRecordResult {
  added: RecordChangeIssueRef[];
  updated: RecordChangeIssueUpdateRef[];
}

export async function linkIssuesToRecordInTx(params: {
  tx: DbOrTx;
  companyId: string;
  recordId: string;
  items: ReadonlyArray<{
    issueRef: string;
    relationship?: RecordIssueLinkRelationship;
    note?: string | null;
  }>;
  actor?: RecordServiceActor;
}): Promise<LinkIssuesToRecordResult> {
  const { tx, companyId, recordId, items, actor } = params;
  const added: RecordChangeIssueRef[] = [];
  const updated: RecordChangeIssueUpdateRef[] = [];
  if (items.length === 0) return { added, updated };
  const now = new Date();

  for (const item of items) {
    const issue = await resolveIssueInCompanyOrThrow(tx, companyId, item.issueRef, actor);
    const relationship = item.relationship ?? "related";
    const note = item.note ?? null;

    const [existing] = await tx
      .select({
        id: recordIssueLinks.id,
        relationship: recordIssueLinks.relationship,
        note: recordIssueLinks.note,
      })
      .from(recordIssueLinks)
      .where(
        and(
          eq(recordIssueLinks.companyId, companyId),
          eq(recordIssueLinks.recordId, recordId),
          eq(recordIssueLinks.issueId, issue.id),
        ),
      )
      .limit(1);

    if (!existing) {
      await tx.insert(recordIssueLinks).values({
        companyId,
        recordId,
        issueId: issue.id,
        relationship,
        note,
        createdByUserId: actor?.userId ?? null,
        createdByAgentId: actor?.agentId ?? null,
        createdAt: now,
      });
      added.push({
        issueId: issue.id,
        identifier: issue.identifier ?? null,
        relationship,
      });
      continue;
    }

    const relationshipChanged = existing.relationship !== relationship;
    const noteChanged = (existing.note ?? null) !== note;
    if (!relationshipChanged && !noteChanged) {
      continue;
    }

    await tx
      .update(recordIssueLinks)
      .set({
        relationship,
        note,
      })
      .where(eq(recordIssueLinks.id, existing.id));

    updated.push({
      issueId: issue.id,
      identifier: issue.identifier ?? null,
      ...(relationshipChanged
        ? {
            fromRelationship: existing.relationship,
            toRelationship: relationship,
          }
        : {}),
      ...(noteChanged ? { noteChanged: true } : {}),
    });
  }

  return { added, updated };
}

export async function linkIssueToRecordInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: RecordDatabaseRow;
  recordRow: CompanyRecordRow;
  input: LinkRecordIssueInput;
  actor?: RecordServiceActor;
}): Promise<CompanyRecordDetail> {
  const { tx, companyId, database, recordRow, input, actor } = params;
  const permissionRows = await loadDatabasePermissionRows(tx, companyId, database.id);
  await assertDatabasePermission(tx, database, actor, "update", permissionRows);

  const now = new Date();
  const { added, updated } = await linkIssuesToRecordInTx({
    tx,
    companyId,
    recordId: recordRow.id,
    items: [
      {
        issueRef: input.issueId,
        relationship: input.relationship ?? "related",
        note: input.note ?? null,
      },
    ],
    actor,
  });

  let effectiveRecordRow = recordRow;
  if (added.length > 0 || updated.length > 0) {
    const [bumped] = await tx
      .update(records)
      .set({
        generation: sql`${records.generation} + 1`,
        updatedAt: now,
      })
      .where(and(eq(records.companyId, companyId), eq(records.id, recordRow.id)))
      .returning();
    if (bumped) {
      effectiveRecordRow = bumped;
    }

    await appendRecordChangeInTx({
      tx,
      companyId,
      databaseId: database.id,
      recordId: effectiveRecordRow.id,
      generation: effectiveRecordRow.generation,
      eventKind: "issues_changed",
      changes: [
        {
          field: "issues",
          added,
          removed: [],
          ...(updated.length > 0 ? { updated } : {}),
        },
      ],
      actor,
      createdAt: now,
    });
  }

  return hydrateCompanyRecordDetailInTx({
    tx,
    companyId,
    database,
    recordRow: effectiveRecordRow,
    actor,
    permissionRows,
  });
}

export async function unlinkIssueFromRecordInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: RecordDatabaseRow;
  recordRow: CompanyRecordRow;
  issueRef: string;
  actor?: RecordServiceActor;
}): Promise<CompanyRecordDetail> {
  const { tx, companyId, database, recordRow, issueRef, actor } = params;
  const permissionRows = await loadDatabasePermissionRows(tx, companyId, database.id);
  await assertDatabasePermission(tx, database, actor, "update", permissionRows);

  const issue = await resolveIssueInCompanyOrThrow(tx, companyId, issueRef, actor);
  const deleted = await tx
    .delete(recordIssueLinks)
    .where(
      and(
        eq(recordIssueLinks.companyId, companyId),
        eq(recordIssueLinks.recordId, recordRow.id),
        eq(recordIssueLinks.issueId, issue.id),
      ),
    )
    .returning({ id: recordIssueLinks.id });

  let effectiveRecordRow = recordRow;
  if (deleted.length > 0) {
    const now = new Date();
    const [bumped] = await tx
      .update(records)
      .set({
        generation: sql`${records.generation} + 1`,
        updatedAt: now,
      })
      .where(and(eq(records.companyId, companyId), eq(records.id, recordRow.id)))
      .returning();
    if (bumped) {
      effectiveRecordRow = bumped;
    }

    await appendRecordChangeInTx({
      tx,
      companyId,
      databaseId: database.id,
      recordId: effectiveRecordRow.id,
      generation: effectiveRecordRow.generation,
      eventKind: "issues_changed",
      changes: [
        {
          field: "issues",
          added: [],
          removed: [
            {
              issueId: issue.id,
              identifier: issue.identifier ?? null,
            },
          ],
        },
      ],
      actor,
      createdAt: now,
    });
  }

  return hydrateCompanyRecordDetailInTx({
    tx,
    companyId,
    database,
    recordRow: effectiveRecordRow,
    actor,
    permissionRows,
  });
}

export async function listLinkedRecordsForIssueInTx(params: {
  tx: DbOrTx;
  companyId: string;
  issueId: string;
  actor?: RecordServiceActor;
  permissionRowsByDbId?: ReadonlyMap<string, RecordDatabasePermissionRow[]>;
}): Promise<{ records: IssueLinkedRecordSummary[] }> {
  const { tx, companyId, issueId, actor, permissionRowsByDbId } = params;

  const linkRows = await tx
    .select({
      link: recordIssueLinks,
      record: records,
      database: recordDatabases,
    })
    .from(recordIssueLinks)
    .innerJoin(
      records,
      and(eq(records.id, recordIssueLinks.recordId), isNull(records.archivedAt)),
    )
    .innerJoin(
      recordDatabases,
      and(
        eq(recordDatabases.id, records.databaseId),
        isNull(recordDatabases.archivedAt),
      ),
    )
    .where(
      and(
        eq(recordIssueLinks.companyId, companyId),
        eq(recordIssueLinks.issueId, issueId),
      ),
    )
    .orderBy(asc(recordIssueLinks.createdAt));

  if (linkRows.length === 0) {
    return { records: [] };
  }

  const visibleLinkRows = actor
    ? linkRows.filter((entry) => {
        const permRows = permissionRowsByDbId?.get(entry.database.id) ?? [];
        return evaluateEffectivePermissions(actor, entry.database, permRows).read;
      })
    : linkRows;

  const recordsByDbId = new Map<
    string,
    { database: RecordDatabaseRow; rows: CompanyRecordRow[] }
  >();
  for (const entry of visibleLinkRows) {
    const group = recordsByDbId.get(entry.database.id) ?? {
      database: entry.database,
      rows: [],
    };
    group.rows.push(entry.record);
    recordsByDbId.set(entry.database.id, group);
  }

  const hydratedByRecordId = new Map<string, IssueLinkedRecordSummary["record"]>();
  for (const group of recordsByDbId.values()) {
    const hydratedList = await hydrateCompanyRecordsInTx({
      tx,
      companyId,
      database: group.database,
      recordRows: group.rows,
      includeBody: false,
      actor,
    });
    for (const item of hydratedList) {
      hydratedByRecordId.set(item.id, item);
    }
  }

  return {
    records: visibleLinkRows.map((entry) => ({
      linkId: entry.link.id,
      relationship: entry.link.relationship,
      note: entry.link.note ?? null,
      createdAt: entry.link.createdAt.toISOString(),
      record: hydratedByRecordId.get(entry.record.id)!,
      database: {
        id: entry.database.id,
        path: entry.database.path,
        name: entry.database.name,
        singularName: entry.database.singularName ?? null,
        icon: entry.database.icon ?? null,
      },
    })),
  };
}
