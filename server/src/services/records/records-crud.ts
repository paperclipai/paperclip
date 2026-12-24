import { and, asc, eq, isNull, ne, sql } from "drizzle-orm";
import {
  recordColumns,
  recordDatabases,
  records,
  type CompanyRecordRow,
  type Db,
  type RecordColumnRow,
  type RecordDatabasePermissionRow,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import {
  computeRecordNaturalKeyHash,
  mergeNormalizedRecordValues,
  normalizeRecordPropertiesInput,
  type CompanyRecordDetail,
  type CreateCompanyRecordInput,
  type RecordExternalRef,
  type RecordDocumentSummary,
  type UpdateCompanyRecordInput,
  type UpsertCompanyRecordInput,
  type UpsertCompanyRecordResponse,
} from "@paperclipai/shared";
import { conflict, notFound } from "../../errors.js";
import { isUniqueViolation } from "../../db-errors.js";
import {
  assertDatabasePermission,
  decodeRefParam,
  evaluateEffectivePermissionsForActor,
  isUuid,
  loadDatabasePermissionRows,
  RecordGenerationConflictError,
  RecordPropertiesValidationError,
  type DbOrTx,
  type RecordServiceActor,
} from "./common.js";
import {
  isHigherTrustAgentForQuarantineRedaction,
  resolveRecordWriteSourceTrust,
} from "./trust-policy.js";
import { resolveDatabaseOrThrow } from "./databases.js";
import {
  hydrateCompanyRecordDetailInTx,
  linkIssuesToRecordInTx,
  loadActiveColumnsForDatabase,
  syncRecordDocumentTitleInTx,
  upsertRecordDocumentInTx,
} from "./records-hydrate.js";
import {
  applyRelationOperationsInTx,
  validateCompanyPrincipalsInValues,
} from "./records-relations.js";
import { validateAndSyncRecordFileColumnsInTx } from "./records-attachments.js";
import {
  loadOneHopRelationsInTx,
  loadRecordDocumentMetaInTx,
  onRecordCreatedInTx,
  onRecordPatchedInTx,
  runRecordWriteWithCoordinationFlush,
} from "../coordination/index.js";
import {
  appendRecordChangeInTx,
  computeRecordCreationChanges,
  computeRecordPatchChanges,
  extractRelationTargetIdsByColId,
} from "./records-history.js";

function documentMetaFromSummary(
  summary: RecordDocumentSummary | null,
): { latestBody: string; latestRevisionNumber: number } | null {
  return summary
    ? { latestBody: summary.body, latestRevisionNumber: summary.latestRevisionNumber }
    : null;
}

async function loadAllColumnsForDatabase(
  tx: DbOrTx,
  companyId: string,
  databaseId: string,
): Promise<RecordColumnRow[]> {
  return tx
    .select()
    .from(recordColumns)
    .where(and(eq(recordColumns.companyId, companyId), eq(recordColumns.databaseId, databaseId)))
    .orderBy(asc(recordColumns.position), asc(recordColumns.createdAt));
}

function externalRefColumns(ref: RecordExternalRef | null | undefined) {
  return {
    externalProvider: ref ? ref.provider.trim() : null,
    externalObjectType: ref?.objectType ? ref.objectType.trim() : null,
    externalId: ref ? ref.externalId.trim() : null,
    externalUrl: ref?.url ?? null,
    externalSyncedAt: ref?.syncedAt ? new Date(ref.syncedAt) : null,
  };
}

export async function findRecordWithDatabaseByIdOrThrow(
  tx: DbOrTx,
  companyId: string,
  recordId: string,
  opts?: { includeArchived?: boolean; forUpdate?: boolean },
): Promise<{ recordRow: CompanyRecordRow; databaseRow: RecordDatabaseRow }> {
  const decoded = decodeRefParam(recordId);
  if (!isUuid(decoded)) {
    throw notFound("Record not found");
  }

  const conditions = [
    eq(records.companyId, companyId),
    eq(records.id, decoded),
    ...(opts?.includeArchived ? [] : [isNull(records.archivedAt)]),
  ];

  const baseQuery = tx
    .select({
      record: records,
      database: recordDatabases,
    })
    .from(records)
    .innerJoin(recordDatabases, eq(recordDatabases.id, records.databaseId))
    .where(and(...conditions));

  if (opts?.forUpdate) {
    // Always lock record_databases (FOR SHARE) before locking records (FOR UPDATE)
    // so concurrent database/permission updates (which lock record_databases FOR UPDATE
    // then records) can never deadlock with record writes.
    const [prelim] = await tx
      .select({ databaseId: records.databaseId })
      .from(records)
      .where(and(...conditions))
      .limit(1);
    if (!prelim) {
      throw notFound("Record not found");
    }
    await lockDatabaseForRecordWriteInTx(tx, companyId, prelim.databaseId, opts);
  }

  const [found] = opts?.forUpdate
    ? await baseQuery.for("update", { of: records }).limit(1)
    : await baseQuery.limit(1);

  if (!found || (!opts?.includeArchived && found.database.archivedAt !== null)) {
    throw notFound("Record not found");
  }

  return {
    recordRow: found.record,
    databaseRow: found.database,
  };
}

async function lockDatabaseForRecordWriteInTx(
  tx: DbOrTx,
  companyId: string,
  databaseId: string,
  opts?: { includeArchived?: boolean },
): Promise<RecordDatabaseRow> {
  const [locked] = await tx
    .select()
    .from(recordDatabases)
    .where(and(eq(recordDatabases.companyId, companyId), eq(recordDatabases.id, databaseId)))
    .for("share")
    .limit(1);
  if (!locked || (!opts?.includeArchived && locked.archivedAt !== null)) {
    throw notFound("Record database not found");
  }
  return locked;
}

async function ensureNullObjectTypeExternalRefUniqueInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: RecordDatabaseRow;
  externalRef: RecordExternalRef | null | undefined;
  excludeRecordId?: string;
}): Promise<void> {
  const { tx, companyId, database, externalRef, excludeRecordId } = params;
  if (!externalRef) return;
  const objectType = externalRef.objectType ? externalRef.objectType.trim() : "";
  if (objectType.length > 0) return;
  const provider = externalRef.provider.trim();
  const externalId = externalRef.externalId.trim();
  const lockSeed = `${provider}:${externalId}`;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${database.id}), hashtext(${lockSeed}))`,
  );
  const [dup] = await tx
    .select({ id: records.id })
    .from(records)
    .where(
      and(
        eq(records.companyId, companyId),
        eq(records.databaseId, database.id),
        eq(records.externalProvider, provider),
        isNull(records.externalObjectType),
        eq(records.externalId, externalId),
        isNull(records.archivedAt),
        ...(excludeRecordId ? [ne(records.id, excludeRecordId)] : []),
      ),
    )
    .limit(1);
  if (dup) {
    throw conflict(
      `A record with that externalRef already exists in database "${database.path}"`,
      { code: "record_external_ref_conflict" },
    );
  }
}

function translateRecordUniqueViolation(err: unknown, databasePath: string): never {
  if (isUniqueViolation(err, "records_database_record_key_active_uq")) {
    throw conflict(`A record with that recordKey already exists in database "${databasePath}"`, {
      code: "record_key_conflict",
    });
  }
  if (isUniqueViolation(err, "records_database_natural_key_hash_active_uq")) {
    throw conflict(
      `A record matching this database's natural key already exists in "${databasePath}"`,
      { code: "record_natural_key_conflict" },
    );
  }
  if (isUniqueViolation(err, "records_database_external_ref_active_uq")) {
    throw conflict(
      `A record with that externalRef already exists in database "${databasePath}"`,
      { code: "record_external_ref_conflict" },
    );
  }
  if (isUniqueViolation(err)) {
    throw conflict(`Record conflicts with an existing unique key in "${databasePath}"`, {
      code: "record_unique_conflict",
    });
  }
  throw err;
}

async function computeNextRecordPosition(
  tx: DbOrTx,
  companyId: string,
  databaseId: string,
): Promise<number> {
  const [row] = await tx
    .select({
      maxPos: sql<number>`coalesce(max(${records.position}), -1)::int`,
    })
    .from(records)
    .where(
      and(
        eq(records.companyId, companyId),
        eq(records.databaseId, databaseId),
        isNull(records.archivedAt),
      ),
    );
  return (row?.maxPos ?? -1) + 1;
}

async function insertAndFinalizeRecordInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: RecordDatabaseRow;
  activeColumns: readonly RecordColumnRow[];
  title: string;
  normalized: {
    values: Record<string, unknown>;
    clearedColumnIds: string[];
    relations: Record<string, import("@paperclipai/shared").RecordRelationInputOperation>;
  };
  recordKey: string | null | undefined;
  naturalKeyHash: string | null;
  body: string | null | undefined;
  position: number | undefined;
  externalRef: RecordExternalRef | null | undefined;
  issueIds?: string[];
  actor?: RecordServiceActor;
  newlySatisfiedIds: string[];
  translateInsertUnique?: boolean;
  permissionRows?: readonly RecordDatabasePermissionRow[];
}): Promise<CompanyRecordDetail> {
  const { tx, companyId, database, activeColumns, title, normalized, actor } = params;
  let documentId: string | null = null;
  let createdDocRevisionId: string | null = null;
  let createdDocRevisionNumber: number | null = null;
  let createdDocument: RecordDocumentSummary | null = null;
  if (typeof params.body === "string" && params.body.length > 0) {
    const createdDoc = await upsertRecordDocumentInTx({
      tx,
      companyId,
      existingDocumentId: null,
      title,
      body: params.body,
      actor,
    });
    documentId = createdDoc.documentId;
    createdDocRevisionId = createdDoc.revisionId;
    createdDocRevisionNumber = createdDoc.revisionNumber;
    createdDocument = createdDoc.document;
  }
  const position = params.position ?? (await computeNextRecordPosition(tx, companyId, database.id));
  const now = new Date();
  const writeSourceTrust = resolveRecordWriteSourceTrust(actor);
  let recordRow: CompanyRecordRow;
  try {
    const [inserted] = await tx
      .insert(records)
      .values({
        companyId,
        databaseId: database.id,
        title,
        values: normalized.values,
        recordKey: params.recordKey ?? null,
        naturalKeyHash: params.naturalKeyHash,
        documentId,
        ...externalRefColumns(params.externalRef),
        generation: 1,
        position,
        createdByUserId: actor?.userId ?? null,
        createdByAgentId: actor?.agentId ?? null,
        updatedByUserId: actor?.userId ?? null,
        updatedByAgentId: actor?.agentId ?? null,
        sourceTrust: writeSourceTrust,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    recordRow = inserted!;
  } catch (err) {
    if (params.translateInsertUnique) translateRecordUniqueViolation(err, database.path);
    throw err;
  }
  await validateAndSyncRecordFileColumnsInTx({
    tx,
    companyId,
    database,
    recordId: recordRow.id,
    activeColumns,
    touchedValues: normalized.values,
    finalValues: normalized.values,
    clearedColumnIds: normalized.clearedColumnIds,
    actor,
  });
  let createdRelations: Awaited<ReturnType<typeof loadOneHopRelationsInTx>> | undefined;
  if (Object.keys(normalized.relations).length > 0) {
    await applyRelationOperationsInTx({
      tx,
      companyId,
      sourceRecordId: recordRow.id,
      activeColumns,
      relations: normalized.relations,
      actor,
    });
    createdRelations = await loadOneHopRelationsInTx(
      tx,
      companyId,
      recordRow.id,
      activeColumns,
    );
  }
  const createdIssueLinks =
    params.issueIds && params.issueIds.length > 0
      ? await linkIssuesToRecordInTx({
          tx,
          companyId,
          recordId: recordRow.id,
          items: params.issueIds.map((issueRef) => ({ issueRef })),
          actor,
        })
      : undefined;
  await appendRecordChangeInTx({
    tx,
    companyId,
    databaseId: database.id,
    recordId: recordRow.id,
    generation: recordRow.generation,
    eventKind: "created",
    changes: computeRecordCreationChanges({
      title: recordRow.title,
      values: recordRow.values ?? {},
      columns: activeColumns,
      recordKey: recordRow.recordKey,
      documentRevisionNumber: createdDocRevisionNumber,
      relations: createdRelations
        ? extractRelationTargetIdsByColId(createdRelations, activeColumns)
        : undefined,
      addedIssues: createdIssueLinks?.added,
    }),
    documentRevisionId: createdDocRevisionId,
    actor,
    createdAt: now,
  });
  const createdCoord = await onRecordCreatedInTx({
    tx,
    companyId,
    database,
    recordRow,
    activeColumns,
    afterDocMeta: documentMetaFromSummary(createdDocument),
    ...(createdRelations ? { afterRelations: createdRelations } : {}),
  });
  params.newlySatisfiedIds.push(...createdCoord.newlySatisfiedRecordRequirementIds);
  return hydrateCompanyRecordDetailInTx({
    tx,
    companyId,
    database,
    recordRow,
    activeColumns,
    actor,
    permissionRows: params.permissionRows,
    documentSummary: createdDocument,
  });
}

export async function createRecord(
  db: Db,
  companyId: string,
  dbRef: string,
  input: CreateCompanyRecordInput,
  actor?: RecordServiceActor,
): Promise<CompanyRecordDetail> {
  return runRecordWriteWithCoordinationFlush(db, companyId, async (tx, _rawTx, newlySatisfiedIds) => {
    const prelimDb = await resolveDatabaseOrThrow(tx, companyId, dbRef);
    const database = await lockDatabaseForRecordWriteInTx(tx, companyId, prelimDb.id);
    const permissionRows = await loadDatabasePermissionRows(tx, companyId, database.id);
    await assertDatabasePermission(tx, database, actor, "create", permissionRows);

    const allColumns = await loadAllColumnsForDatabase(tx, companyId, database.id);
    const activeColumns = allColumns.filter((c) => c.archivedAt === null);

    const normalized = normalizeRecordPropertiesInput(
      allColumns,
      input.properties ?? {},
      { mode: "create" },
    );
    if (!normalized.ok) {
      throw new RecordPropertiesValidationError(normalized.errors);
    }

    await validateCompanyPrincipalsInValues({
      tx,
      companyId,
      activeColumns,
      values: normalized.values,
      actor,
    });

    const title = input.title.trim();
    const naturalKeyHash = computeRecordNaturalKeyHash({
      useTitleInNaturalKey: database.useTitleInNaturalKey,
      naturalKeyColumnIds: database.naturalKeyColumnIds ?? [],
      title,
      values: normalized.values,
      columns: activeColumns,
    });

    await ensureNullObjectTypeExternalRefUniqueInTx({
      tx,
      companyId,
      database,
      externalRef: input.externalRef,
    });

    return insertAndFinalizeRecordInTx({
      tx,
      companyId,
      database,
      activeColumns,
      title,
      normalized,
      recordKey: input.recordKey,
      naturalKeyHash,
      body: input.body,
      position: input.position,
      externalRef: input.externalRef,
      issueIds: input.issueIds,
      actor,
      newlySatisfiedIds,
      translateInsertUnique: true,
      permissionRows,
    });
  });
}

async function applyRecordPatchToExistingInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: RecordDatabaseRow;
  existingRecord: CompanyRecordRow;
  allColumns: readonly RecordColumnRow[];
  activeColumns: readonly RecordColumnRow[];
  patch: {
    title?: string;
    properties?: Record<string, unknown>;
    recordKey?: string | null;
    body?: string | null;
    externalRef?: RecordExternalRef | null;
    position?: number;
    archived?: boolean;
    expectedGeneration?: number;
    issueIds?: string[];
  };
  actor?: RecordServiceActor;
  newlySatisfiedIds?: string[];
  permissionRows?: readonly RecordDatabasePermissionRow[];
}): Promise<CompanyRecordDetail> {
  const {
    tx,
    companyId,
    database,
    existingRecord,
    allColumns,
    activeColumns,
    patch,
    actor,
  } = params;

  if (
    patch.expectedGeneration !== undefined &&
    existingRecord.generation !== patch.expectedGeneration
  ) {
    const currentDetail = await hydrateCompanyRecordDetailInTx({
      tx,
      companyId,
      database,
      recordRow: existingRecord,
      activeColumns,
      actor,
      permissionRows: params.permissionRows,
    });
    throw new RecordGenerationConflictError(currentDetail);
  }

  let nextValues = existingRecord.values ?? {};
  let touchedPatchValues: Record<string, unknown> = {};
  let clearedColumnIds: string[] = [];
  let relationOps: Record<string, import("@paperclipai/shared").RecordRelationInputOperation> =
    {};

  if (patch.properties !== undefined) {
    const normalized = normalizeRecordPropertiesInput(allColumns, patch.properties, {
      mode: "patch",
    });
    if (!normalized.ok) {
      throw new RecordPropertiesValidationError(normalized.errors);
    }
    await validateCompanyPrincipalsInValues({
      tx,
      companyId,
      activeColumns,
      values: normalized.values,
      actor,
    });
    touchedPatchValues = normalized.values;
    clearedColumnIds = normalized.clearedColumnIds;
    nextValues = mergeNormalizedRecordValues(existingRecord.values, normalized.values);
    relationOps = normalized.relations;
  }

  const nextTitle = patch.title !== undefined ? patch.title.trim() : existingRecord.title;
  const nextNaturalKeyHash = computeRecordNaturalKeyHash({
    useTitleInNaturalKey: database.useTitleInNaturalKey,
    naturalKeyColumnIds: database.naturalKeyColumnIds ?? [],
    title: nextTitle,
    values: nextValues,
    columns: activeColumns,
  });

  const beforeDocMeta = await loadRecordDocumentMetaInTx(tx, companyId, existingRecord.documentId);

  let nextDocumentId = existingRecord.documentId;
  // The document summary after this write when the body was written; null
  // means the document body (and revision) is unchanged by this patch.
  let afterDocument: RecordDocumentSummary | null = null;
  let docRevisionChange: {
    revisionId: string | null;
    fromRevisionNumber: number | null;
    toRevisionNumber: number;
  } | null = null;
  if (patch.body !== undefined && patch.body !== null) {
    if (existingRecord.documentId !== null || patch.body.length > 0) {
      const updatedDoc = await upsertRecordDocumentInTx({
        tx,
        companyId,
        existingDocumentId: existingRecord.documentId,
        title: nextTitle,
        body: patch.body,
        actor,
      });
      nextDocumentId = updatedDoc.documentId;
      afterDocument = updatedDoc.document;
      if (updatedDoc.changed) {
        docRevisionChange = {
          revisionId: updatedDoc.revisionId,
          fromRevisionNumber: beforeDocMeta?.latestRevisionNumber ?? null,
          toRevisionNumber: updatedDoc.revisionNumber,
        };
      }
    }
  } else if (patch.body === null && existingRecord.documentId !== null) {
    const updatedDoc = await upsertRecordDocumentInTx({
      tx,
      companyId,
      existingDocumentId: existingRecord.documentId,
      title: nextTitle,
      body: "",
      actor,
    });
    nextDocumentId = updatedDoc.documentId;
    afterDocument = updatedDoc.document;
    if (updatedDoc.changed) {
      docRevisionChange = {
        revisionId: updatedDoc.revisionId,
        fromRevisionNumber: beforeDocMeta?.latestRevisionNumber ?? null,
        toRevisionNumber: updatedDoc.revisionNumber,
      };
    }
  } else if (nextDocumentId && nextTitle !== existingRecord.title) {
    await syncRecordDocumentTitleInTx(tx, companyId, nextDocumentId, nextTitle);
  }

  const now = new Date();
  let nextArchivedAt = existingRecord.archivedAt;
  if (patch.archived === true && existingRecord.archivedAt === null) {
    nextArchivedAt = now;
  } else if (patch.archived === false && existingRecord.archivedAt !== null) {
    nextArchivedAt = null;
  }

  if (patch.externalRef !== undefined && nextArchivedAt === null) {
    await ensureNullObjectTypeExternalRefUniqueInTx({
      tx,
      companyId,
      database,
      externalRef: patch.externalRef,
      excludeRecordId: existingRecord.id,
    });
  } else if (patch.archived === false && existingRecord.archivedAt !== null && existingRecord.externalProvider && !existingRecord.externalObjectType && existingRecord.externalId) {
    await ensureNullObjectTypeExternalRefUniqueInTx({
      tx,
      companyId,
      database,
      externalRef: {
        provider: existingRecord.externalProvider,
        objectType: null,
        externalId: existingRecord.externalId,
      },
      excludeRecordId: existingRecord.id,
    });
  }

  const writeSourceTrust = resolveRecordWriteSourceTrust(actor);
  let updatedRow: CompanyRecordRow;
  try {
    const [saved] = await tx
      .update(records)
      .set({
        title: nextTitle,
        values: nextValues,
        ...(patch.recordKey !== undefined ? { recordKey: patch.recordKey } : {}),
        naturalKeyHash: nextNaturalKeyHash,
        documentId: nextDocumentId,
        ...(patch.externalRef !== undefined ? externalRefColumns(patch.externalRef) : {}),
        ...(patch.position !== undefined ? { position: patch.position } : {}),
        archivedAt: nextArchivedAt,
        ...(writeSourceTrust ? { sourceTrust: writeSourceTrust } : {}),
        generation: existingRecord.generation + 1,
        updatedByUserId: actor?.userId ?? null,
        updatedByAgentId: actor?.agentId ?? null,
        updatedAt: now,
      })
      .where(
        and(
          eq(records.id, existingRecord.id),
          eq(records.generation, existingRecord.generation),
        ),
      )
      .returning();
    if (!saved) {
      const [freshRow] = await tx
        .select()
        .from(records)
        .where(eq(records.id, existingRecord.id))
        .limit(1);
      const currentDetail = await hydrateCompanyRecordDetailInTx({
        tx,
        companyId,
        database,
        recordRow: freshRow ?? existingRecord,
        activeColumns,
        actor,
      });
      throw new RecordGenerationConflictError(currentDetail);
    }
    updatedRow = saved;
  } catch (err) {
    translateRecordUniqueViolation(err, database.path);
  }

  if (patch.properties !== undefined) {
    await validateAndSyncRecordFileColumnsInTx({
      tx,
      companyId,
      database,
      recordId: updatedRow.id,
      activeColumns,
      touchedValues: touchedPatchValues,
      finalValues: nextValues,
      clearedColumnIds,
      actor,
    });
  }

  let beforeRelations: Awaited<ReturnType<typeof loadOneHopRelationsInTx>> | undefined;
  let afterRelations: Awaited<ReturnType<typeof loadOneHopRelationsInTx>> | undefined;
  if (Object.keys(relationOps).length > 0) {
    beforeRelations = await loadOneHopRelationsInTx(
      tx,
      companyId,
      existingRecord.id,
      activeColumns,
    );
    await applyRelationOperationsInTx({
      tx,
      companyId,
      sourceRecordId: updatedRow.id,
      activeColumns,
      relations: relationOps,
      actor,
    });
    afterRelations = await loadOneHopRelationsInTx(
      tx,
      companyId,
      updatedRow.id,
      activeColumns,
    );
  }

  const issueLinkResult =
    patch.issueIds && patch.issueIds.length > 0
      ? await linkIssuesToRecordInTx({
          tx,
          companyId,
          recordId: updatedRow.id,
          items: patch.issueIds.map((issueRef) => ({ issueRef })),
          actor,
        })
      : undefined;

  const patchDiff = computeRecordPatchChanges({
    beforeRow: existingRecord,
    afterRow: updatedRow,
    allColumns,
    beforeRelations: beforeRelations
      ? extractRelationTargetIdsByColId(beforeRelations, activeColumns)
      : undefined,
    afterRelations: afterRelations
      ? extractRelationTargetIdsByColId(afterRelations, activeColumns)
      : undefined,
    issueChanges: issueLinkResult,
    documentChange: docRevisionChange
      ? {
          fromRevisionNumber: docRevisionChange.fromRevisionNumber,
          toRevisionNumber: docRevisionChange.toRevisionNumber,
        }
      : null,
  });
  if (patchDiff.changes.length > 0) {
    await appendRecordChangeInTx({
      tx,
      companyId,
      databaseId: database.id,
      recordId: updatedRow.id,
      generation: updatedRow.generation,
      eventKind: patchDiff.eventKind,
      changes: patchDiff.changes,
      documentRevisionId: docRevisionChange?.revisionId ?? null,
      actor,
      createdAt: now,
    });
  }

  const patchedCoord = await onRecordPatchedInTx({
    tx,
    companyId,
    database,
    beforeRow: existingRecord,
    beforeDocMeta,
    beforeRelations,
    afterRow: updatedRow,
    activeColumns,
    afterDocMeta: afterDocument ? documentMetaFromSummary(afterDocument) : "unchanged",
    ...(afterRelations ? { afterRelations } : {}),
  });
  params.newlySatisfiedIds?.push(...patchedCoord.newlySatisfiedRecordRequirementIds);

  return hydrateCompanyRecordDetailInTx({
    tx,
    companyId,
    database,
    recordRow: updatedRow,
    activeColumns,
    actor,
    permissionRows: params.permissionRows,
    ...(afterDocument && afterDocument.documentId === updatedRow.documentId
      ? { documentSummary: afterDocument }
      : {}),
  });
}

export async function updateRecord(
  db: Db,
  companyId: string,
  recordId: string,
  input: UpdateCompanyRecordInput,
  actor?: RecordServiceActor,
): Promise<CompanyRecordDetail> {
  return runRecordWriteWithCoordinationFlush(db, companyId, async (tx, _rawTx, newlySatisfiedIds) => {
    const prelim = await findRecordWithDatabaseByIdOrThrow(
      tx,
      companyId,
      recordId,
      { includeArchived: input.archived === false },
    );
    const databaseRow = await lockDatabaseForRecordWriteInTx(
      tx,
      companyId,
      prelim.databaseRow.id,
      { includeArchived: input.archived === false },
    );
    const { recordRow } = await findRecordWithDatabaseByIdOrThrow(
      tx,
      companyId,
      recordId,
      { includeArchived: input.archived === false, forUpdate: true },
    );

    const touchesArchive = input.archived !== undefined;
    const touchesOtherFields = Object.entries(input).some(
      ([k, v]) => v !== undefined && k !== "archived" && k !== "expectedGeneration",
    );
    const permissionRows = await loadDatabasePermissionRows(tx, companyId, databaseRow.id);
    if (touchesArchive) {
      await assertDatabasePermission(tx, databaseRow, actor, "delete", permissionRows);
    }
    if (touchesOtherFields || !touchesArchive) {
      await assertDatabasePermission(tx, databaseRow, actor, "update", permissionRows);
    }

    const allColumns = await loadAllColumnsForDatabase(tx, companyId, databaseRow.id);
    const activeColumns = allColumns.filter((c) => c.archivedAt === null);

    return applyRecordPatchToExistingInTx({
      tx,
      companyId,
      database: databaseRow,
      existingRecord: recordRow,
      allColumns,
      activeColumns,
      patch: input,
      actor,
      newlySatisfiedIds,
      permissionRows,
    });
  });
}

async function findExistingRecordForUpsertInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: RecordDatabaseRow;
  input: UpsertCompanyRecordInput;
  candidateNaturalKeyHash: string | null;
  actor?: RecordServiceActor;
}): Promise<CompanyRecordRow | null> {
  const { tx, companyId, database, input, candidateNaturalKeyHash, actor } = params;
  const nonQuarantinedLookup = isHigherTrustAgentForQuarantineRedaction(actor)
    ? [sql`coalesce(${records.sourceTrust}->>'disposition', '') <> 'quarantined'`]
    : [];

  // Tier 1: explicit id (strictly scoped to caller's company and target database)
  if (input.id) {
    const [byId] = await tx
      .select()
      .from(records)
      .where(
        and(
          eq(records.companyId, companyId),
          eq(records.databaseId, database.id),
          eq(records.id, input.id),
          isNull(records.archivedAt),
        ),
      )
      .for("update")
      .limit(1);
    if (!byId) {
      throw notFound("Record not found");
    }
    return byId;
  }

  // Tier 2: explicit recordKey
  if (input.recordKey) {
    const [byKey] = await tx
      .select()
      .from(records)
      .where(
        and(
          eq(records.companyId, companyId),
          eq(records.databaseId, database.id),
          eq(records.recordKey, input.recordKey),
          isNull(records.archivedAt),
          ...nonQuarantinedLookup,
        ),
      )
      .for("update")
      .limit(1);
    if (byKey) return byKey;
  }

  // Tier 3: externalRef (provider + objectType + externalId)
  if (input.externalRef) {
    const provider = input.externalRef.provider.trim();
    const objectType = input.externalRef.objectType ? input.externalRef.objectType.trim() : null;
    const externalId = input.externalRef.externalId.trim();

    const [byExt] = await tx
      .select()
      .from(records)
      .where(
        and(
          eq(records.companyId, companyId),
          eq(records.databaseId, database.id),
          eq(records.externalProvider, provider),
          objectType !== null
            ? eq(records.externalObjectType, objectType)
            : isNull(records.externalObjectType),
          eq(records.externalId, externalId),
          isNull(records.archivedAt),
          ...nonQuarantinedLookup,
        ),
      )
      .for("update")
      .limit(1);
    if (byExt) return byExt;
  }

  // Tier 4: computed naturalKeyHash
  if (candidateNaturalKeyHash) {
    const [byNatural] = await tx
      .select()
      .from(records)
      .where(
        and(
          eq(records.companyId, companyId),
          eq(records.databaseId, database.id),
          eq(records.naturalKeyHash, candidateNaturalKeyHash),
          isNull(records.archivedAt),
          ...nonQuarantinedLookup,
        ),
      )
      .for("update")
      .limit(1);
    if (byNatural) return byNatural;
  }

  return null;
}

export async function upsertRecord(
  db: Db,
  companyId: string,
  dbRef: string,
  input: UpsertCompanyRecordInput,
  actor?: RecordServiceActor,
): Promise<UpsertCompanyRecordResponse> {
  return runRecordWriteWithCoordinationFlush(db, companyId, async (tx, rawTx, newlySatisfiedIds) => {
    const prelimDb = await resolveDatabaseOrThrow(tx, companyId, dbRef);
    const database = await lockDatabaseForRecordWriteInTx(tx, companyId, prelimDb.id);
    // Loaded once per write and reused for every permission check and the
    // response hydration; nothing in this transaction changes the grants.
    const permRows = await loadDatabasePermissionRows(tx, companyId, database.id);
    if (actor) {
      const effective = await evaluateEffectivePermissionsForActor(tx, actor, database, permRows);
      if (!effective.create && !effective.update) {
        await assertDatabasePermission(tx, database, actor, "update", permRows);
      }
    }
    const allColumns = await loadAllColumnsForDatabase(tx, companyId, database.id);
    const activeColumns = allColumns.filter((c) => c.archivedAt === null);

    // If externalRef omits objectType, partial unique index doesn't cover NULL objectType;
    // take a transaction-scoped advisory lock on (database.id, externalRef) so concurrent NULL-objectType upserts serialize cleanly.
    if (input.externalRef && !input.externalRef.objectType) {
      const lockSeed = `${input.externalRef.provider.trim()}:${input.externalRef.externalId.trim()}`;
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${database.id}), hashtext(${lockSeed}))`,
      );
    }

    // Pre-compute candidate naturalKeyHash for tier-4 lookup using patch/create normalized properties
    const patchPreview = normalizeRecordPropertiesInput(
      allColumns,
      input.properties ?? {},
      { mode: "patch" },
    );
    if (!patchPreview.ok) {
      throw new RecordPropertiesValidationError(patchPreview.errors);
    }

    const title = input.title.trim();
    const candidateNaturalKeyHash = computeRecordNaturalKeyHash({
      useTitleInNaturalKey: database.useTitleInNaturalKey,
      naturalKeyColumnIds: database.naturalKeyColumnIds ?? [],
      title,
      values: patchPreview.values,
      columns: activeColumns,
    });

    const updateMatchedRecord = async (matched: CompanyRecordRow): Promise<UpsertCompanyRecordResponse> => {
      await assertDatabasePermission(tx, database, actor, "update", permRows);
      const detail = await applyRecordPatchToExistingInTx({
        tx,
        companyId,
        database,
        existingRecord: matched,
        allColumns,
        activeColumns,
        patch: {
          title,
          properties: input.properties,
          ...(input.recordKey !== undefined ? { recordKey: input.recordKey } : {}),
          ...(input.body !== undefined ? { body: input.body } : {}),
          ...(input.externalRef !== undefined ? { externalRef: input.externalRef } : {}),
          ...(input.position !== undefined ? { position: input.position } : {}),
          ...(input.expectedGeneration !== undefined
            ? { expectedGeneration: input.expectedGeneration }
            : {}),
          ...(input.issueIds !== undefined ? { issueIds: input.issueIds } : {}),
        },
        actor,
        newlySatisfiedIds,
        permissionRows: permRows,
      });
      return { record: detail, created: false };
    };

    const existing = await findExistingRecordForUpsertInTx({
      tx,
      companyId,
      database,
      input,
      candidateNaturalKeyHash,
      actor,
    });
    if (existing) {
      return updateMatchedRecord(existing);
    }

    const createNormalized = normalizeRecordPropertiesInput(
      allColumns,
      input.properties ?? {},
      { mode: "create" },
    );
    const precomputedCreateNaturalKeyHash = createNormalized.ok
      ? computeRecordNaturalKeyHash({
          useTitleInNaturalKey: database.useTitleInNaturalKey,
          naturalKeyColumnIds: database.naturalKeyColumnIds ?? [],
          title,
          values: createNormalized.values,
          columns: activeColumns,
        })
      : null;

    if (
      precomputedCreateNaturalKeyHash &&
      precomputedCreateNaturalKeyHash !== candidateNaturalKeyHash
    ) {
      const existingByDefaultedNaturalKey = await findExistingRecordForUpsertInTx({
        tx,
        companyId,
        database,
        input: { ...input, id: undefined, recordKey: undefined, externalRef: undefined },
        candidateNaturalKeyHash: precomputedCreateNaturalKeyHash,
        actor,
      });
      if (existingByDefaultedNaturalKey) {
        return updateMatchedRecord(existingByDefaultedNaturalKey);
      }
    }

    // Unmatched -> validate full create rules and attempt insert inside a savepoint so concurrent 23505 races retry as update
    await assertDatabasePermission(tx, database, actor, "create", permRows);

    if (!createNormalized.ok) {
      throw new RecordPropertiesValidationError(createNormalized.errors);
    }

    await validateCompanyPrincipalsInValues({
      tx,
      companyId,
      activeColumns,
      values: createNormalized.values,
      actor,
    });

    const createNaturalKeyHash = precomputedCreateNaturalKeyHash;

    await ensureNullObjectTypeExternalRefUniqueInTx({
      tx,
      companyId,
      database,
      externalRef: input.externalRef,
    });

    try {
      return await rawTx.transaction(async (rawSp) => {
        const sp = rawSp as unknown as DbOrTx;
        const detail = await insertAndFinalizeRecordInTx({
          tx: sp,
          companyId,
          database,
          activeColumns,
          title,
          normalized: createNormalized,
          recordKey: input.recordKey,
          naturalKeyHash: createNaturalKeyHash,
          body: input.body,
          position: input.position,
          externalRef: input.externalRef,
          issueIds: input.issueIds,
          actor,
          newlySatisfiedIds,
          permissionRows: permRows,
        });
        return { record: detail, created: true };
      });
    } catch (err) {
      if (!isUniqueViolation(err)) {
        throw err;
      }

      const racedRecord = await findExistingRecordForUpsertInTx({
        tx,
        companyId,
        database,
        input,
        candidateNaturalKeyHash: createNaturalKeyHash ?? candidateNaturalKeyHash,
        actor,
      });
      if (!racedRecord) {
        translateRecordUniqueViolation(err, database.path);
      }
      return updateMatchedRecord(racedRecord);
    }
  });
}
