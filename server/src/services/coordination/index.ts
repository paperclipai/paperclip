import { and, eq } from "drizzle-orm";
import {
  documents,
  type CompanyRecordRow,
  type Db,
  type RecordColumnRow,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import type { CanonicalRecordView } from "@paperclipai/shared";
import type { DbOrTx } from "../records/common.js";
import {
  buildCanonicalRecordViewFromParts,
  loadCanonicalRecordViewInTx,
  loadOneHopRelationsInTx,
} from "./canonical-record.js";
import {
  assertRecordMutationAllowedByRequirementsInTx,
  flushCoordinationUnblocksAfterRecordTx,
  reconcileDependentsForEntityInTx,
  RecordRequirementBlockedError,
} from "./evaluation.js";
import { bufferMatchingRecordEventTriggersInTx } from "./event-triggers.js";
import { applyDatabaseAutoAttachRulesInTx } from "./requirements.js";

export * from "./canonical-record.js";
export * from "./evaluation.js";
export * from "./event-triggers.js";
export * from "./frontier.js";
export * from "./requirements.js";
export * from "./responsibility-overview.js";
export * from "./reviews.js";

export { RecordRequirementBlockedError };

type RecordDocumentMeta = { latestBody: string; latestRevisionNumber: number } | null;

/**
 * Builds the post-write canonical view. Callers that hold the final record row
 * and its document metadata pass `afterDocMeta` (null when the record has no
 * document) so the view is assembled from those parts instead of reloading the
 * record, database, columns, and document again inside the same transaction.
 */
async function resolveAfterViewInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: Pick<RecordDatabaseRow, "id" | "path">;
  afterRow: CompanyRecordRow;
  activeColumns: readonly RecordColumnRow[];
  afterDocMeta?: RecordDocumentMeta;
}): Promise<CanonicalRecordView> {
  const { tx, companyId, database, afterRow, activeColumns, afterDocMeta } = params;
  if (afterDocMeta !== undefined) {
    return buildCanonicalRecordViewFromParts({
      recordRow: afterRow,
      databasePath: database.path,
      activeColumns,
      documentMeta: afterDocMeta,
    });
  }
  const loaded = await loadCanonicalRecordViewInTx(tx, companyId, afterRow.id, {
    includeArchived: true,
  });
  return (
    loaded?.view ??
    buildCanonicalRecordViewFromParts({
      recordRow: afterRow,
      databasePath: database.path,
      activeColumns,
    })
  );
}

export async function onRecordCreatedInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: Pick<RecordDatabaseRow, "id" | "path">;
  recordRow: CompanyRecordRow;
  activeColumns: readonly RecordColumnRow[];
  /** Final document metadata (null when the record has no document); skips the view reload. */
  afterDocMeta?: RecordDocumentMeta;
  /** One-hop relations already loaded after the write; skips reloading them. */
  afterRelations?: Record<string, CanonicalRecordView | CanonicalRecordView[] | null>;
}): Promise<{ newlySatisfiedRecordRequirementIds: string[] }> {
  const { tx, companyId, database, recordRow, activeColumns } = params;
  const afterView = await resolveAfterViewInTx({
    tx,
    companyId,
    database,
    afterRow: recordRow,
    activeColumns,
    afterDocMeta: params.afterDocMeta,
  });

  await applyDatabaseAutoAttachRulesInTx({
    tx,
    companyId,
    databaseId: database.id,
    recordId: recordRow.id,
    canonicalView: afterView,
  });

  const hasRelationCols = activeColumns.some((c) => c.kind === "relation");
  const afterRelations =
    params.afterRelations ??
    (hasRelationCols
      ? await loadOneHopRelationsInTx(tx, companyId, recordRow.id, activeColumns)
      : {});

  const selfChanges = await assertRecordMutationAllowedByRequirementsInTx({
    tx,
    companyId,
    recordId: recordRow.id,
    beforeView: null,
    afterRelations,
    afterView,
    activeColumns,
  });

  const depRes = await reconcileDependentsForEntityInTx({
    tx,
    companyId,
    recordId: recordRow.id,
    databaseId: database.id,
    recordRequirementIds: selfChanges.changedRecordRequirementIds,
  });

  await bufferMatchingRecordEventTriggersInTx({
    tx,
    companyId,
    databaseId: database.id,
    recordId: recordRow.id,
    eventType: "created",
    beforeView: null,
    afterRelations,
    afterView,
    recordSourceTrust: recordRow.sourceTrust,
  });

  return {
    newlySatisfiedRecordRequirementIds: [
      ...new Set([
        ...selfChanges.newlySatisfiedRecordRequirementIds,
        ...depRes.newlySatisfiedRecordRequirementIds,
      ]),
    ],
  };
}

export async function onRecordPatchedInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: Pick<RecordDatabaseRow, "id" | "path">;
  beforeRow: CompanyRecordRow;
  beforeDocMeta?: { latestBody: string; latestRevisionNumber: number } | null;
  beforeRelations?: Record<string, CanonicalRecordView | CanonicalRecordView[] | null>;
  afterRow: CompanyRecordRow;
  activeColumns: readonly RecordColumnRow[];
  /**
   * Final document metadata after the write (null when the record has no
   * document), or "unchanged" when the write did not touch the document body.
   * Either skips reloading the record view inside the transaction.
   */
  afterDocMeta?: RecordDocumentMeta | "unchanged";
  /** One-hop relations already loaded after the write; skips reloading them. */
  afterRelations?: Record<string, CanonicalRecordView | CanonicalRecordView[] | null>;
}): Promise<{ newlySatisfiedRecordRequirementIds: string[] }> {
  const {
    tx,
    companyId,
    database,
    beforeRow,
    beforeDocMeta,
    beforeRelations,
    afterRow,
    activeColumns,
  } = params;
  const resolvedBeforeDocMeta =
    beforeDocMeta !== undefined
      ? beforeDocMeta
      : beforeRow.documentId
        ? await tx
            .select({
              latestBody: documents.latestBody,
              latestRevisionNumber: documents.latestRevisionNumber,
            })
            .from(documents)
            .where(
              and(
                eq(documents.companyId, companyId),
                eq(documents.id, beforeRow.documentId),
              ),
            )
            .limit(1)
            .then((rows) => rows[0] ?? null)
        : null;
  const beforeView = buildCanonicalRecordViewFromParts({
    recordRow: beforeRow,
    databasePath: database.path,
    activeColumns,
    documentMeta: resolvedBeforeDocMeta,
  });

  const afterView = await resolveAfterViewInTx({
    tx,
    companyId,
    database,
    afterRow,
    activeColumns,
    afterDocMeta:
      params.afterDocMeta === "unchanged"
        ? afterRow.documentId === beforeRow.documentId
          ? resolvedBeforeDocMeta
          : undefined
        : params.afterDocMeta,
  });

  const hasRelationCols = activeColumns.some((c) => c.kind === "relation");
  const afterRelations =
    params.afterRelations ??
    (hasRelationCols
      ? await loadOneHopRelationsInTx(tx, companyId, afterRow.id, activeColumns)
      : {});

  let selfSatisfied: string[] = [];
  let selfChanged: string[] = [];
  if (afterRow.archivedAt === null) {
    await applyDatabaseAutoAttachRulesInTx({
      tx,
      companyId,
      databaseId: database.id,
      recordId: afterRow.id,
      canonicalView: afterView,
    });

    const selfRes = await assertRecordMutationAllowedByRequirementsInTx({
      tx,
      companyId,
      recordId: afterRow.id,
      beforeView,
      beforeRelations,
      afterRelations,
      afterView,
      activeColumns,
    });
    selfSatisfied = selfRes.newlySatisfiedRecordRequirementIds;
    selfChanged = selfRes.changedRecordRequirementIds;
  }

  const depRes = await reconcileDependentsForEntityInTx({
    tx,
    companyId,
    recordId: afterRow.id,
    databaseId: database.id,
    recordRequirementIds: selfChanged,
  });

  const eventType =
    beforeRow.archivedAt === null && afterRow.archivedAt !== null ? "archived" : "updated";

  await bufferMatchingRecordEventTriggersInTx({
    tx,
    companyId,
    databaseId: database.id,
    recordId: afterRow.id,
    eventType,
    beforeView,
    beforeRelations: beforeRelations ?? afterRelations,
    afterRelations,
    afterView,
    recordSourceTrust: afterRow.sourceTrust,
  });

  return {
    newlySatisfiedRecordRequirementIds: [
      ...new Set([...selfSatisfied, ...depRes.newlySatisfiedRecordRequirementIds]),
    ],
  };
}

export async function loadRecordDocumentMetaInTx(
  tx: DbOrTx,
  companyId: string,
  documentId: string | null,
): Promise<{ latestBody: string; latestRevisionNumber: number } | null> {
  if (!documentId) return null;
  const [row] = await tx
    .select({
      latestBody: documents.latestBody,
      latestRevisionNumber: documents.latestRevisionNumber,
    })
    .from(documents)
    .where(and(eq(documents.companyId, companyId), eq(documents.id, documentId)))
    .limit(1);
  return row ?? null;
}

export async function runRecordWriteWithCoordinationFlush<T>(
  db: Db,
  companyId: string,
  fn: (
    tx: DbOrTx,
    rawTx: Parameters<Parameters<Db["transaction"]>[0]>[0],
    newlySatisfiedIds: string[],
  ) => Promise<T>,
): Promise<T> {
  const newlySatisfiedIds: string[] = [];
  const result = await db.transaction(async (rawTx) =>
    fn(rawTx as unknown as DbOrTx, rawTx, newlySatisfiedIds),
  );
  await flushCoordinationUnblocksAfterRecordTx({
    db,
    companyId,
    newlySatisfiedRecordRequirementIds: newlySatisfiedIds,
  });
  return result;
}
