import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  documents,
  issues,
  recordDatabasePermissions,
  records,
  type CompanyRecordRow,
  type Db,
  type RecordDatabasePermissionRow,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import type {
  BatchHydrateCompanyRecordsInput,
  CompanyRecordDetail,
  CreateCompanyRecordInput,
  CreateRecordColumnInput,
  CreateRecordDatabaseInput,
  CreateRecordViewInput,
  ExportRecordDatabaseInput,
  GetRecordDatabaseQueryInput,
  IssueLinkedRecordSummary,
  LinkRecordIssueInput,
  ListCompanyRecordsQueryInput,
  ListRecordDatabasesQueryInput,
  ListRecordDocumentRevisionsQueryInput,
  ListRecordHistoryQueryInput,
  ModifyRecordRelationsInput,
  PromoteCompanyRecordInput,
  PutRecordDatabasePermissionsInput,
  PutRecordDocumentBodyInput,
  PutRecordDocumentBodyResponse,
  QueryCompanyRecordsInput,
  RenameRecordDatabaseFolderInput,
  RestoreRecordDocumentRevisionInput,
  UpdateCompanyRecordInput,
  UpdateRecordColumnInput,
  UpdateRecordDatabaseInput,
  UpdateRecordViewInput,
  UpsertCompanyRecordInput,
} from "@paperclipai/shared";
import { forbidden, notFound, unprocessable } from "../errors.js";
import {
  buildPromotedSourceTrust,
  isLowTrustQuarantined,
} from "./source-trust.js";
import {
  isLowTrustRecordActor,
  resolveRecordWriteSourceTrust,
} from "./records/trust-policy.js";
import {
  flushCoordinationUnblocksAfterRecordTx,
  onRecordPatchedInTx,
} from "./coordination/index.js";
import {
  assertDatabasePermission,
  decodeRefParam,
  evaluateEffectivePermissions,
  getPermissionsForDatabase,
  isUuid,
  loadDatabasePermissionRows,
  putPermissionsForDatabase,
  RecordGenerationConflictError,
  RecordPropertiesValidationError,
  resolveRecordServiceActor,
  type DbOrTx,
  type RecordServiceActor,
} from "./records/common.js";
import { redactUnauthorizedRecordActivityRows } from "./records/activity-redaction.js";
import {
  createViewForDatabase,
  deleteViewForDatabase,
  listViewsForDatabase,
  updateViewForDatabase,
} from "./records/columns.js";
import {
  addColumnToDatabase,
  createDatabase,
  getDatabase,
  listDatabases,
  renameFolder,
  resolveDatabaseOrThrow,
  updateColumnOnDatabase,
  updateDatabase,
} from "./records/databases.js";
import {
  createRecord,
  findRecordWithDatabaseByIdOrThrow,
  updateRecord,
  upsertRecord,
} from "./records/records-crud.js";
import {
  hydrateCompanyRecordDetailInTx,
  linkIssueToRecordInTx,
  listLinkedRecordsForIssueInTx,
  loadActiveColumnsForDatabase,
  unlinkIssueFromRecordInTx,
  upsertRecordDocumentInTx,
} from "./records/records-hydrate.js";
import { batchHydrateRecords } from "./records/records-batch-hydrate.js";
import { listRecords, queryRecords } from "./records/records-query.js";
import { exportRecordDatabase, type ExportRecordDatabaseResult } from "./records/records-export.js";
import type { StorageService } from "../storage/types.js";
import { modifyRecordRelationsInTx } from "./records/records-relations.js";
import {
  assertCanUploadToRecord,
  attachUploadedAssetToRecord,
  removeAttachmentFromRecord,
} from "./records/records-attachments.js";
import {
  isHigherTrustAgentForQuarantineRedaction,
  redactQuarantinedDocumentSummary,
  shouldRedactQuarantinedRecordForActor,
} from "./records/trust-policy.js";
import {
  appendRecordChangeInTx,
  getRecordDocumentRevision,
  listRecordDocumentRevisions,
  listRecordHistory,
  restoreRecordDocumentRevision,
} from "./records/records-history.js";

export {
  RecordGenerationConflictError,
  RecordPropertiesValidationError,
  redactUnauthorizedRecordActivityRows,
  resolveRecordServiceActor,
  evaluateEffectivePermissions,
  type RecordServiceActor,
};

async function findRecordInDatabaseByRefOrThrow(
  tx: DbOrTx,
  companyId: string,
  database: RecordDatabaseRow,
  recordRef: string,
  opts?: { includeArchived?: boolean; actor?: RecordServiceActor },
): Promise<CompanyRecordRow> {
  const decoded = decodeRefParam(recordRef);
  if (!decoded) {
    throw notFound("Record not found");
  }

  if (isUuid(decoded)) {
    const [byId] = await tx
      .select()
      .from(records)
      .where(
        and(
          eq(records.companyId, companyId),
          eq(records.databaseId, database.id),
          eq(records.id, decoded),
          ...(opts?.includeArchived ? [] : [isNull(records.archivedAt)]),
        ),
      )
      .limit(1);
    if (byId) return byId;
  }

  const hideQuarantinedKeys = isHigherTrustAgentForQuarantineRedaction(opts?.actor);
  const nonQuarantinedKeyCondition = hideQuarantinedKeys
    ? [sql`coalesce(${records.sourceTrust}->>'disposition', '') <> 'quarantined'`]
    : [];

  const [activeByKey] = await tx
    .select()
    .from(records)
    .where(
      and(
        eq(records.companyId, companyId),
        eq(records.databaseId, database.id),
        eq(records.recordKey, decoded),
        isNull(records.archivedAt),
        ...nonQuarantinedKeyCondition,
      ),
    )
    .limit(1);

  if (activeByKey) return activeByKey;

  if (opts?.includeArchived) {
    const [archivedByKey] = await tx
      .select()
      .from(records)
      .where(
        and(
          eq(records.companyId, companyId),
          eq(records.databaseId, database.id),
          eq(records.recordKey, decoded),
          ...nonQuarantinedKeyCondition,
        ),
      )
      .orderBy(desc(records.updatedAt))
      .limit(1);
    if (archivedByKey) return archivedByKey;
  }

  throw notFound(`Record "${recordRef}" not found in database "${database.path}"`);
}

async function promoteRecordRowInTx(params: {
  tx: DbOrTx;
  companyId: string;
  databaseRow: RecordDatabaseRow;
  recordRow: CompanyRecordRow;
  permissionRows: readonly RecordDatabasePermissionRow[];
  expectedGeneration: number;
  actor?: RecordServiceActor;
}): Promise<CompanyRecordDetail> {
  const { tx, companyId, databaseRow, recordRow, permissionRows, expectedGeneration, actor } = params;
  if (recordRow.generation !== expectedGeneration) {
    const current = await hydrateCompanyRecordDetailInTx({
      tx,
      companyId,
      database: databaseRow,
      recordRow,
      actor,
      permissionRows,
    });
    throw new RecordGenerationConflictError(current);
  }
  if (!isLowTrustQuarantined(recordRow.sourceTrust)) {
    throw unprocessable("Record is not quarantined low-trust output", {
      code: "record_not_quarantined",
    });
  }
  const promotedAt = new Date();
  const promotedTrust = buildPromotedSourceTrust({
    sourceIssueId: recordRow.sourceTrust?.sourceIssueId ?? null,
    sourceArtifactKind: "record",
    sourceArtifactId: recordRow.id,
    promotedByActorType: actor?.actorType ?? "user",
    promotedByActorId: actor?.actorId ?? "board",
    promotedAt,
  });
  const [updatedRow] = await tx
    .update(records)
    .set({
      sourceTrust: promotedTrust,
      generation: recordRow.generation + 1,
      updatedByUserId: actor?.userId ?? null,
      updatedByAgentId: actor?.agentId ?? null,
      updatedAt: promotedAt,
    })
    .where(
      and(
        eq(records.companyId, companyId),
        eq(records.id, recordRow.id),
        eq(records.generation, expectedGeneration),
      ),
    )
    .returning();
  if (!updatedRow) {
    const [latestRow] = await tx
      .select()
      .from(records)
      .where(and(eq(records.companyId, companyId), eq(records.id, recordRow.id)))
      .limit(1);
    const current = await hydrateCompanyRecordDetailInTx({
      tx,
      companyId,
      database: databaseRow,
      recordRow: latestRow ?? recordRow,
      actor,
      permissionRows,
    });
    throw new RecordGenerationConflictError(current);
  }
  if (recordRow.documentId) {
    const [docRow] = await tx
      .select({ id: documents.id, sourceTrust: documents.sourceTrust })
      .from(documents)
      .where(and(eq(documents.companyId, companyId), eq(documents.id, recordRow.documentId)))
      .limit(1);
    if (docRow && isLowTrustQuarantined(docRow.sourceTrust)) {
      await tx
        .update(documents)
        .set({
          sourceTrust: promotedTrust,
          updatedByUserId: actor?.userId ?? null,
          updatedByAgentId: actor?.agentId ?? null,
          updatedAt: promotedAt,
        })
        .where(eq(documents.id, docRow.id));
    }
  }
  return hydrateCompanyRecordDetailInTx({
    tx,
    companyId,
    database: databaseRow,
    recordRow: updatedRow,
    actor,
    permissionRows,
  });
}

export function recordsService(db: Db) {
  return {
    // Databases & Lazy Folders
    listDatabases: (
      companyId: string,
      query: ListRecordDatabasesQueryInput,
      actor?: RecordServiceActor,
    ) => listDatabases(db, companyId, query, actor),

    createDatabase: (
      companyId: string,
      input: CreateRecordDatabaseInput,
      actor?: RecordServiceActor,
    ) => createDatabase(db, companyId, input, actor),

    getDatabase: (
      companyId: string,
      dbRef: string,
      query?: Partial<GetRecordDatabaseQueryInput>,
      actor?: RecordServiceActor,
    ) => getDatabase(db, companyId, dbRef, query, actor),

    updateDatabase: (
      companyId: string,
      dbRef: string,
      input: UpdateRecordDatabaseInput,
      actor?: RecordServiceActor,
    ) => updateDatabase(db, companyId, dbRef, input, actor),

    renameFolder: (
      companyId: string,
      input: RenameRecordDatabaseFolderInput,
      actor?: RecordServiceActor,
    ) => renameFolder(db, companyId, input, actor),

    // Live Schema Evolution & Bidirectional Relations
    addColumn: (
      companyId: string,
      dbRef: string,
      input: CreateRecordColumnInput,
      actor?: RecordServiceActor,
    ) => addColumnToDatabase(db, companyId, dbRef, input, actor),

    updateColumn: (
      companyId: string,
      dbRef: string,
      colRef: string,
      input: UpdateRecordColumnInput,
      actor?: RecordServiceActor,
    ) => updateColumnOnDatabase(db, companyId, dbRef, colRef, input, actor),

    // Views
    listViews: async (companyId: string, dbRef: string, actor?: RecordServiceActor) => {
      const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
      return listViewsForDatabase(db, database, actor);
    },

    createView: async (
      companyId: string,
      dbRef: string,
      input: CreateRecordViewInput,
      actor?: RecordServiceActor,
    ) => {
      const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
      return createViewForDatabase(db, database, input, actor);
    },

    updateView: async (
      companyId: string,
      dbRef: string,
      viewId: string,
      input: UpdateRecordViewInput,
      actor?: RecordServiceActor,
    ) => {
      const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
      return updateViewForDatabase(db, database, viewId, input, actor);
    },

    deleteView: async (
      companyId: string,
      dbRef: string,
      viewId: string,
      actor?: RecordServiceActor,
    ) => {
      const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
      return deleteViewForDatabase(db, database, viewId, actor);
    },

    // Permissions
    getPermissions: async (companyId: string, dbRef: string, actor?: RecordServiceActor) => {
      const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
      return getPermissionsForDatabase(db, database, actor);
    },

    putPermissions: async (
      companyId: string,
      dbRef: string,
      input: PutRecordDatabasePermissionsInput,
      actor?: RecordServiceActor,
    ) => {
      const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
      return putPermissionsForDatabase(db, database, input, actor);
    },

    assertPermission: async (
      companyId: string,
      dbRef: string,
      actor: RecordServiceActor | undefined,
      action: import("@paperclipai/shared").RecordPermissionAction,
    ) => {
      const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
      return assertDatabasePermission(db, database, actor, action);
    },

    // Records, Query, Upsert, Document Body
    listRecords: (
      companyId: string,
      dbRef: string,
      query: ListCompanyRecordsQueryInput,
      actor?: RecordServiceActor,
    ) => listRecords(db, companyId, dbRef, query, actor),

    queryRecords: (
      companyId: string,
      dbRef: string,
      input: QueryCompanyRecordsInput,
      actor?: RecordServiceActor,
    ) => queryRecords(db, companyId, dbRef, input, actor),

    createRecord: (
      companyId: string,
      dbRef: string,
      input: CreateCompanyRecordInput,
      actor?: RecordServiceActor,
    ) => createRecord(db, companyId, dbRef, input, actor),

    upsertRecord: (
      companyId: string,
      dbRef: string,
      input: UpsertCompanyRecordInput,
      actor?: RecordServiceActor,
    ) => upsertRecord(db, companyId, dbRef, input, actor),

    getRecordByDatabaseRef: async (
      companyId: string,
      dbRef: string,
      recordRef: string,
      actor?: RecordServiceActor,
      opts?: { includeArchived?: boolean },
    ): Promise<CompanyRecordDetail> => {
      const databaseRow = await resolveDatabaseOrThrow(db, companyId, dbRef);
      // Load grants and the record concurrently, but always decide permission
      // first so a denied caller never learns whether the record exists.
      const [permissionResult, recordResult] = await Promise.allSettled([
        loadDatabasePermissionRows(db, companyId, databaseRow.id),
        findRecordInDatabaseByRefOrThrow(db, companyId, databaseRow, recordRef, {
          ...opts,
          actor,
        }),
      ]);
      if (permissionResult.status === "rejected") throw permissionResult.reason;
      const permissionRows = permissionResult.value;
      await assertDatabasePermission(db, databaseRow, actor, "read", permissionRows);
      if (recordResult.status === "rejected") throw recordResult.reason;
      const recordRow = recordResult.value;
      return hydrateCompanyRecordDetailInTx({
        tx: db,
        companyId,
        database: databaseRow,
        recordRow,
        actor,
        permissionRows,
      });
    },

    getRecordById: async (
      companyId: string,
      recordId: string,
      actor?: RecordServiceActor,
      opts?: { includeArchived?: boolean },
    ): Promise<CompanyRecordDetail> => {
      const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
        db,
        companyId,
        recordId,
        opts,
      );
      const permissionRows = await loadDatabasePermissionRows(db, companyId, databaseRow.id);
      await assertDatabasePermission(db, databaseRow, actor, "read", permissionRows);
      return hydrateCompanyRecordDetailInTx({
        tx: db,
        companyId,
        database: databaseRow,
        recordRow,
        actor,
        permissionRows,
      });
    },

    batchHydrateRecords: (
      companyId: string,
      input: BatchHydrateCompanyRecordsInput,
      actor?: RecordServiceActor,
    ) => batchHydrateRecords(db, companyId, input, actor),

    updateRecord: (
      companyId: string,
      recordId: string,
      input: UpdateCompanyRecordInput,
      actor?: RecordServiceActor,
    ) => updateRecord(db, companyId, recordId, input, actor),

    putRecordDocumentBody: async (
      companyId: string,
      recordId: string,
      input: PutRecordDocumentBodyInput,
      actor?: RecordServiceActor,
    ): Promise<PutRecordDocumentBodyResponse> => {
      const newlySatisfiedIds: string[] = [];
      const res = await db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as DbOrTx;
        const prelim = await findRecordWithDatabaseByIdOrThrow(tx, companyId, recordId);
        await assertDatabasePermission(tx, prelim.databaseRow, actor, "update");
        const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
          tx,
          companyId,
          recordId,
          { forUpdate: true },
        );

        const activeColumns = await loadActiveColumnsForDatabase(tx, companyId, databaseRow.id);

        if (
          input.expectedGeneration !== undefined &&
          recordRow.generation !== input.expectedGeneration
        ) {
          const currentDetail = await hydrateCompanyRecordDetailInTx({
            tx,
            companyId,
            database: databaseRow,
            recordRow,
            activeColumns,
            actor,
          });
          throw new RecordGenerationConflictError(currentDetail);
        }

        const beforeDocMeta = recordRow.documentId
          ? await tx
              .select({
                latestBody: documents.latestBody,
                latestRevisionNumber: documents.latestRevisionNumber,
              })
              .from(documents)
              .where(
                and(eq(documents.companyId, companyId), eq(documents.id, recordRow.documentId)),
              )
              .limit(1)
              .then((rows) => rows[0] ?? null)
          : null;

        const { documentId, document, revisionId, revisionNumber, changed } = await upsertRecordDocumentInTx({
          tx,
          companyId,
          existingDocumentId: recordRow.documentId,
          title: recordRow.title,
          body: input.body,
          changeSummary: input.changeSummary ?? null,
          actor,
        });

        const now = new Date();
        const writeSourceTrust = resolveRecordWriteSourceTrust(actor);
        const [updatedRow] = await tx
          .update(records)
          .set({
            documentId,
            generation: recordRow.generation + 1,
            ...(writeSourceTrust ? { sourceTrust: writeSourceTrust } : {}),
            updatedByUserId: actor?.userId ?? null,
            updatedByAgentId: actor?.agentId ?? null,
            updatedAt: now,
          })
          .where(
            and(
              eq(records.id, recordRow.id),
              eq(records.generation, recordRow.generation),
            ),
          )
          .returning();

        if (!updatedRow) {
          const [freshRow] = await tx
            .select()
            .from(records)
            .where(eq(records.id, recordRow.id))
            .limit(1);
          const currentDetail = await hydrateCompanyRecordDetailInTx({
            tx,
            companyId,
            database: databaseRow,
            recordRow: freshRow ?? recordRow,
            activeColumns,
            actor,
          });
          throw new RecordGenerationConflictError(currentDetail);
        }

        if (changed) {
          await appendRecordChangeInTx({
            tx,
            companyId,
            databaseId: databaseRow.id,
            recordId: updatedRow.id,
            generation: updatedRow.generation,
            eventKind: "document_updated",
            documentRevisionId: revisionId,
            changes: [
              {
                field: "document",
                fromRevisionNumber: beforeDocMeta?.latestRevisionNumber ?? null,
                toRevisionNumber: revisionNumber,
                ...(input.changeSummary ? { changeSummary: input.changeSummary } : {}),
              },
            ],
            actor,
            createdAt: now,
          });
        }

        const coordRes = await onRecordPatchedInTx({
          tx,
          companyId,
          database: databaseRow,
          beforeRow: recordRow,
          beforeDocMeta,
          afterRow: updatedRow,
          activeColumns,
        });
        newlySatisfiedIds.push(...coordRes.newlySatisfiedRecordRequirementIds);

        const recordDetail = await hydrateCompanyRecordDetailInTx({
          tx,
          companyId,
          database: databaseRow,
          recordRow: updatedRow,
          activeColumns,
          actor,
        });

        return {
          record: recordDetail,
          document: shouldRedactQuarantinedRecordForActor(updatedRow.sourceTrust, actor)
            ? redactQuarantinedDocumentSummary(document)!
            : document,
        };
      });
      await flushCoordinationUnblocksAfterRecordTx({
        db,
        companyId,
        newlySatisfiedRecordRequirementIds: newlySatisfiedIds,
      });
      return res;
    },

    promoteRecord: async (
      companyId: string,
      dbRef: string,
      recordRef: string,
      input: PromoteCompanyRecordInput,
      actor?: RecordServiceActor,
    ): Promise<CompanyRecordDetail> => {
      if (isLowTrustRecordActor(actor) || actor?.unverifiedRun) {
        throw forbidden("Low-trust or unverified actors cannot promote quarantined records", {
          code: "record_promotion_denied",
        });
      }
      return db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as DbOrTx;
        const databaseRow = await resolveDatabaseOrThrow(tx, companyId, dbRef);
        const permissionRows = await loadDatabasePermissionRows(tx, companyId, databaseRow.id);
        await assertDatabasePermission(tx, databaseRow, actor, "update", permissionRows);
        const matchedRow = await findRecordInDatabaseByRefOrThrow(
          tx,
          companyId,
          databaseRow,
          recordRef,
          { includeArchived: true, actor },
        );
        const { recordRow } = await findRecordWithDatabaseByIdOrThrow(
          tx,
          companyId,
          matchedRow.id,
          { includeArchived: true, forUpdate: true },
        );
        return promoteRecordRowInTx({
          tx,
          companyId,
          databaseRow,
          recordRow,
          permissionRows,
          expectedGeneration: input.expectedGeneration,
          actor,
        });
      });
    },

    promoteRecordById: async (
      companyId: string,
      recordId: string,
      input: PromoteCompanyRecordInput,
      actor?: RecordServiceActor,
    ): Promise<CompanyRecordDetail> => {
      if (isLowTrustRecordActor(actor) || actor?.unverifiedRun) {
        throw forbidden("Low-trust or unverified actors cannot promote quarantined records", {
          code: "record_promotion_denied",
        });
      }
      return db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as DbOrTx;
        const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
          tx,
          companyId,
          recordId,
          { includeArchived: true, forUpdate: true },
        );
        const permissionRows = await loadDatabasePermissionRows(tx, companyId, databaseRow.id);
        await assertDatabasePermission(tx, databaseRow, actor, "update", permissionRows);
        return promoteRecordRowInTx({
          tx,
          companyId,
          databaseRow,
          recordRow,
          permissionRows,
          expectedGeneration: input.expectedGeneration,
          actor,
        });
      });
    },

    listRecordDocumentRevisions: (
      companyId: string,
      recordId: string,
      query: ListRecordDocumentRevisionsQueryInput,
      actor?: RecordServiceActor,
    ) => listRecordDocumentRevisions(db, companyId, recordId, query, actor),

    getRecordDocumentRevision: (
      companyId: string,
      recordId: string,
      revisionId: string,
      actor?: RecordServiceActor,
    ) => getRecordDocumentRevision(db, companyId, recordId, revisionId, actor),

    restoreRecordDocumentRevision: (
      companyId: string,
      recordId: string,
      revisionId: string,
      input: RestoreRecordDocumentRevisionInput,
      actor?: RecordServiceActor,
    ) => restoreRecordDocumentRevision(db, companyId, recordId, revisionId, input, actor),

    listRecordHistory: (
      companyId: string,
      recordId: string,
      query: ListRecordHistoryQueryInput,
      actor?: RecordServiceActor,
    ) => listRecordHistory(db, companyId, recordId, query, actor),

    assertCanUploadToRecord: (params: {
      companyId: string;
      recordId: string;
      contentType: string;
      columnRef?: string | null;
      expectedGeneration?: number;
      actor?: RecordServiceActor;
    }) => assertCanUploadToRecord({ db, ...params }),

    attachAssetToRecord: (params: {
      companyId: string;
      recordId: string;
      assetRow: Parameters<typeof attachUploadedAssetToRecord>[0]["assetRow"];
      columnRef?: string | null;
      expectedGeneration?: number;
      actor?: RecordServiceActor;
    }) => attachUploadedAssetToRecord({ db, ...params }),

    removeAttachmentFromRecord: (params: {
      companyId: string;
      recordId: string;
      assetId: string;
      columnRef?: string | null;
      expectedGeneration?: number;
      actor?: RecordServiceActor;
    }) => removeAttachmentFromRecord({ db, ...params }),

    // Bidirectional Relations & Issue Links
    addRecordRelations: async (
      companyId: string,
      recordId: string,
      input: ModifyRecordRelationsInput,
      actor?: RecordServiceActor,
    ): Promise<CompanyRecordDetail> => {
      const newlySatisfiedIds: string[] = [];
      const detail = await db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as DbOrTx;
        const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
          tx,
          companyId,
          recordId,
          { forUpdate: true },
        );
        return modifyRecordRelationsInTx({
          tx,
          companyId,
          database: databaseRow,
          recordRow,
          input,
          action: "add",
          actor,
          newlySatisfiedIds,
        });
      });
      await flushCoordinationUnblocksAfterRecordTx({
        db,
        companyId,
        newlySatisfiedRecordRequirementIds: newlySatisfiedIds,
      });
      return detail;
    },

    removeRecordRelations: async (
      companyId: string,
      recordId: string,
      input: ModifyRecordRelationsInput,
      actor?: RecordServiceActor,
    ): Promise<CompanyRecordDetail> => {
      const newlySatisfiedIds: string[] = [];
      const detail = await db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as DbOrTx;
        const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
          tx,
          companyId,
          recordId,
          { forUpdate: true },
        );
        return modifyRecordRelationsInTx({
          tx,
          companyId,
          database: databaseRow,
          recordRow,
          input,
          action: "remove",
          actor,
          newlySatisfiedIds,
        });
      });
      await flushCoordinationUnblocksAfterRecordTx({
        db,
        companyId,
        newlySatisfiedRecordRequirementIds: newlySatisfiedIds,
      });
      return detail;
    },

    linkRecordIssue: (
      companyId: string,
      recordId: string,
      input: LinkRecordIssueInput,
      actor?: RecordServiceActor,
    ): Promise<CompanyRecordDetail> =>
      db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as DbOrTx;
        const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
          tx,
          companyId,
          recordId,
          { forUpdate: true },
        );
        return linkIssueToRecordInTx({
          tx,
          companyId,
          database: databaseRow,
          recordRow,
          input,
          actor,
        });
      }),

    unlinkRecordIssue: (
      companyId: string,
      recordId: string,
      issueIdOrIdentifier: string,
      actor?: RecordServiceActor,
    ): Promise<CompanyRecordDetail> =>
      db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as DbOrTx;
        const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
          tx,
          companyId,
          recordId,
          { forUpdate: true },
        );
        return unlinkIssueFromRecordInTx({
          tx,
          companyId,
          database: databaseRow,
          recordRow,
          issueRef: issueIdOrIdentifier,
          actor,
        });
      }),

    resolveIssueForRecordsLookup: async (
      issueIdOrIdentifier: string,
      candidateCompanyIds?: readonly string[] | null,
    ): Promise<{ id: string; companyId: string; identifier: string | null } | null> => {
      const decoded = decodeRefParam(issueIdOrIdentifier);
      if (!decoded) return null;

      if (isUuid(decoded)) {
        const [found] = await db
          .select({
            id: issues.id,
            companyId: issues.companyId,
            identifier: issues.identifier,
          })
          .from(issues)
          .where(and(eq(issues.id, decoded), isNull(issues.hiddenAt)))
          .limit(1);
        return found ?? null;
      }

      if (candidateCompanyIds && candidateCompanyIds.length === 0) {
        return null;
      }

      const conditions = [
        sql`upper(${issues.identifier}) = ${decoded.toUpperCase()}`,
        isNull(issues.hiddenAt),
        ...(candidateCompanyIds ? [inArray(issues.companyId, [...candidateCompanyIds])] : []),
      ];
      const [found] = await db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          identifier: issues.identifier,
        })
        .from(issues)
        .where(and(...conditions))
        .limit(1);
      return found ?? null;
    },

    listRecordsForIssue: async (
      companyId: string,
      issueId: string,
      actor?: RecordServiceActor,
    ): Promise<{ records: IssueLinkedRecordSummary[] }> => {
      let permByDbId: Map<string, RecordDatabasePermissionRow[]> | undefined;
      if (actor) {
        permByDbId = new Map();
        const permRows = await db
          .select()
          .from(recordDatabasePermissions)
          .where(eq(recordDatabasePermissions.companyId, companyId));
        for (const row of permRows) {
          const list = permByDbId.get(row.databaseId) ?? [];
          list.push(row);
          permByDbId.set(row.databaseId, list);
        }
      }

      return listLinkedRecordsForIssueInTx({
        tx: db,
        companyId,
        issueId,
        actor,
        permissionRowsByDbId: permByDbId,
      });
    },

    exportDatabase: async (
      companyId: string,
      dbRef: string,
      input: ExportRecordDatabaseInput,
      opts?: {
        actor?: RecordServiceActor;
        storage?: StorageService;
        signal?: AbortSignal;
      },
    ): Promise<ExportRecordDatabaseResult> =>
      exportRecordDatabase({
        db,
        storage: opts?.storage,
        companyId,
        dbRef,
        input,
        actor: opts?.actor,
        signal: opts?.signal,
      }),
  };
}
