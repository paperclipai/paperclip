import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  recordColumns,
  recordDatabases,
  records,
  type CompanyRecordRow,
  type Db,
  type RecordColumnRow,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import {
  computeRecordNaturalKeyHash,
  mergeNormalizedRecordValues,
  normalizeRecordPropertiesInput,
  type CompanyRecordDetail,
  type CreateCompanyRecordInput,
  type PutRecordDocumentBodyInput,
  type PutRecordDocumentBodyResponse,
  type RecordExternalRef,
  type UpdateCompanyRecordInput,
  type UpsertCompanyRecordInput,
  type UpsertCompanyRecordResponse,
} from "@paperclipai/shared";
import { conflict, notFound } from "../../errors.js";
import { isUniqueViolation } from "../../db-errors.js";
import {
  assertDatabasePermission,
  decodeRefParam,
  isUuid,
  RecordGenerationConflictError,
  RecordPropertiesValidationError,
  type DbOrTx,
  type RecordServiceActor,
} from "./common.js";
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
  opts?: { includeArchived?: boolean },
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

  const [found] = await tx
    .select({
      record: records,
      database: recordDatabases,
    })
    .from(records)
    .innerJoin(recordDatabases, eq(recordDatabases.id, records.databaseId))
    .where(and(...conditions))
    .limit(1);

  if (!found || (!opts?.includeArchived && found.database.archivedAt !== null)) {
    throw notFound("Record not found");
  }

  return {
    recordRow: found.record,
    databaseRow: found.database,
  };
}

export async function findRecordInDatabaseByRefOrThrow(
  tx: DbOrTx,
  companyId: string,
  database: RecordDatabaseRow,
  recordRef: string,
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
          isNull(records.archivedAt),
        ),
      )
      .limit(1);
    if (byId) return byId;
  }

  const [byKey] = await tx
    .select()
    .from(records)
    .where(
      and(
        eq(records.companyId, companyId),
        eq(records.databaseId, database.id),
        eq(records.recordKey, decoded),
        isNull(records.archivedAt),
      ),
    )
    .limit(1);

  if (!byKey) {
    throw notFound(`Record "${recordRef}" not found in database "${database.path}"`);
  }
  return byKey;
}

export async function getRecordById(
  db: Db,
  companyId: string,
  recordId: string,
  actor?: RecordServiceActor,
): Promise<CompanyRecordDetail> {
  const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
    db,
    companyId,
    recordId,
  );
  await assertDatabasePermission(db, databaseRow, actor, "read");
  return hydrateCompanyRecordDetailInTx({
    tx: db,
    companyId,
    database: databaseRow,
    recordRow,
    actor,
  });
}

export async function getRecordByDatabaseRef(
  db: Db,
  companyId: string,
  dbRef: string,
  recordRef: string,
  actor?: RecordServiceActor,
): Promise<CompanyRecordDetail> {
  const databaseRow = await resolveDatabaseOrThrow(db, companyId, dbRef);
  await assertDatabasePermission(db, databaseRow, actor, "read");
  const recordRow = await findRecordInDatabaseByRefOrThrow(
    db,
    companyId,
    databaseRow,
    recordRef,
  );
  return hydrateCompanyRecordDetailInTx({
    tx: db,
    companyId,
    database: databaseRow,
    recordRow,
    actor,
  });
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

export async function createRecord(
  db: Db,
  companyId: string,
  dbRef: string,
  input: CreateCompanyRecordInput,
  actor?: RecordServiceActor,
): Promise<CompanyRecordDetail> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const database = await resolveDatabaseOrThrow(tx, companyId, dbRef);
    await assertDatabasePermission(tx, database, actor, "create");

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

    let documentId: string | null = null;
    if (typeof input.body === "string" && input.body.length > 0) {
      const createdDoc = await upsertRecordDocumentInTx({
        tx,
        companyId,
        existingDocumentId: null,
        title,
        body: input.body,
        actor,
      });
      documentId = createdDoc.documentId;
    }

    const position =
      input.position ?? (await computeNextRecordPosition(tx, companyId, database.id));
    const ext = externalRefColumns(input.externalRef);
    const now = new Date();

    let createdRow: CompanyRecordRow;
    try {
      const [inserted] = await tx
        .insert(records)
        .values({
          companyId,
          databaseId: database.id,
          title,
          values: normalized.values,
          recordKey: input.recordKey ?? null,
          naturalKeyHash,
          documentId,
          ...ext,
          generation: 1,
          position,
          createdByUserId: actor?.userId ?? null,
          createdByAgentId: actor?.agentId ?? null,
          updatedByUserId: actor?.userId ?? null,
          updatedByAgentId: actor?.agentId ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      createdRow = inserted!;
    } catch (err) {
      translateRecordUniqueViolation(err, database.path);
    }

    await validateAndSyncRecordFileColumnsInTx({
      tx,
      companyId,
      database,
      recordId: createdRow.id,
      activeColumns,
      touchedValues: normalized.values,
      finalValues: normalized.values,
      clearedColumnIds: normalized.clearedColumnIds,
      actor,
    });

    if (Object.keys(normalized.relations).length > 0) {
      await applyRelationOperationsInTx({
        tx,
        companyId,
        sourceRecordId: createdRow.id,
        activeColumns,
        relations: normalized.relations,
        actor,
      });
    }

    if (input.issueIds && input.issueIds.length > 0) {
      await linkIssuesToRecordInTx({
        tx,
        companyId,
        recordId: createdRow.id,
        items: input.issueIds.map((issueRef) => ({ issueRef })),
        actor,
      });
    }

    return hydrateCompanyRecordDetailInTx({
      tx,
      companyId,
      database,
      recordRow: createdRow,
      activeColumns,
      actor,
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

  let nextDocumentId = existingRecord.documentId;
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
        generation: existingRecord.generation + 1,
        updatedByUserId: actor?.userId ?? null,
        updatedByAgentId: actor?.agentId ?? null,
        updatedAt: now,
      })
      .where(eq(records.id, existingRecord.id))
      .returning();
    updatedRow = saved!;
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

  if (Object.keys(relationOps).length > 0) {
    await applyRelationOperationsInTx({
      tx,
      companyId,
      sourceRecordId: updatedRow.id,
      activeColumns,
      relations: relationOps,
      actor,
    });
  }

  if (patch.issueIds && patch.issueIds.length > 0) {
    await linkIssuesToRecordInTx({
      tx,
      companyId,
      recordId: updatedRow.id,
      items: patch.issueIds.map((issueRef) => ({ issueRef })),
      actor,
    });
  }

  return hydrateCompanyRecordDetailInTx({
    tx,
    companyId,
    database,
    recordRow: updatedRow,
    activeColumns,
    actor,
  });
}

export async function updateRecord(
  db: Db,
  companyId: string,
  recordId: string,
  input: UpdateCompanyRecordInput,
  actor?: RecordServiceActor,
): Promise<CompanyRecordDetail> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
      tx,
      companyId,
      recordId,
      { includeArchived: input.archived === false },
    );

    const requiredAction =
      input.archived === true && Object.keys(input).every((k) => k === "archived" || k === "expectedGeneration")
        ? "delete"
        : "update";
    await assertDatabasePermission(tx, databaseRow, actor, requiredAction);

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
    });
  });
}

export async function putRecordDocumentBody(
  db: Db,
  companyId: string,
  recordId: string,
  input: PutRecordDocumentBodyInput,
  actor?: RecordServiceActor,
): Promise<PutRecordDocumentBodyResponse> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
      tx,
      companyId,
      recordId,
    );
    await assertDatabasePermission(tx, databaseRow, actor, "update");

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

    const { documentId, document } = await upsertRecordDocumentInTx({
      tx,
      companyId,
      existingDocumentId: recordRow.documentId,
      title: recordRow.title,
      body: input.body,
      changeSummary: input.changeSummary ?? null,
      actor,
    });

    const now = new Date();
    const [updatedRow] = await tx
      .update(records)
      .set({
        documentId,
        generation: recordRow.generation + 1,
        updatedByUserId: actor?.userId ?? null,
        updatedByAgentId: actor?.agentId ?? null,
        updatedAt: now,
      })
      .where(eq(records.id, recordRow.id))
      .returning();

    const recordDetail = await hydrateCompanyRecordDetailInTx({
      tx,
      companyId,
      database: databaseRow,
      recordRow: updatedRow!,
      activeColumns,
      actor,
    });

    return {
      record: recordDetail,
      document,
    };
  });
}

async function findExistingRecordForUpsertInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: RecordDatabaseRow;
  input: UpsertCompanyRecordInput;
  candidateNaturalKeyHash: string | null;
}): Promise<CompanyRecordRow | null> {
  const { tx, companyId, database, input, candidateNaturalKeyHash } = params;

  // Tier 1: explicit id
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
    if (byId) return byId;

    // Ensure id does not belong to another database or company
    const [crossScope] = await tx
      .select({ id: records.id })
      .from(records)
      .where(eq(records.id, input.id))
      .limit(1);
    if (crossScope) {
      throw conflict(`Record ID "${input.id}" already exists outside active database "${database.path}"`, {
        code: "record_id_conflict",
      });
    }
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
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const database = await resolveDatabaseOrThrow(tx, companyId, dbRef);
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
      await assertDatabasePermission(tx, database, actor, "update");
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
      });
      return { record: detail, created: false };
    };

    const existing = await findExistingRecordForUpsertInTx({
      tx,
      companyId,
      database,
      input,
      candidateNaturalKeyHash,
    });
    if (existing) {
      return updateMatchedRecord(existing);
    }

    // Unmatched -> validate full create rules and attempt insert inside a savepoint so concurrent 23505 races retry as update
    await assertDatabasePermission(tx, database, actor, "create");

    const createNormalized = normalizeRecordPropertiesInput(
      allColumns,
      input.properties ?? {},
      { mode: "create" },
    );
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

    const createNaturalKeyHash = computeRecordNaturalKeyHash({
      useTitleInNaturalKey: database.useTitleInNaturalKey,
      naturalKeyColumnIds: database.naturalKeyColumnIds ?? [],
      title,
      values: createNormalized.values,
      columns: activeColumns,
    });

    try {
      return await rawTx.transaction(async (rawSp) => {
        const sp = rawSp as unknown as DbOrTx;
        let documentId: string | null = null;
        if (typeof input.body === "string" && input.body.length > 0) {
          const createdDoc = await upsertRecordDocumentInTx({
            tx: sp,
            companyId,
            existingDocumentId: null,
            title,
            body: input.body,
            actor,
          });
          documentId = createdDoc.documentId;
        }

        const position =
          input.position ?? (await computeNextRecordPosition(sp, companyId, database.id));
        const ext = externalRefColumns(input.externalRef);
        const now = new Date();

        const [inserted] = await sp
          .insert(records)
          .values({
            ...(input.id ? { id: input.id } : {}),
            companyId,
            databaseId: database.id,
            title,
            values: createNormalized.values,
            recordKey: input.recordKey ?? null,
            naturalKeyHash: createNaturalKeyHash,
            documentId,
            ...ext,
            generation: 1,
            position,
            createdByUserId: actor?.userId ?? null,
            createdByAgentId: actor?.agentId ?? null,
            updatedByUserId: actor?.userId ?? null,
            updatedByAgentId: actor?.agentId ?? null,
            createdAt: now,
            updatedAt: now,
          })
          .returning();

        await validateAndSyncRecordFileColumnsInTx({
          tx: sp,
          companyId,
          database,
          recordId: inserted!.id,
          activeColumns,
          touchedValues: createNormalized.values,
          finalValues: createNormalized.values,
          clearedColumnIds: createNormalized.clearedColumnIds,
          actor,
        });

        if (Object.keys(createNormalized.relations).length > 0) {
          await applyRelationOperationsInTx({
            tx: sp,
            companyId,
            sourceRecordId: inserted!.id,
            activeColumns,
            relations: createNormalized.relations,
            actor,
          });
        }

        if (input.issueIds && input.issueIds.length > 0) {
          await linkIssuesToRecordInTx({
            tx: sp,
            companyId,
            recordId: inserted!.id,
            items: input.issueIds.map((issueRef) => ({ issueRef })),
            actor,
          });
        }

        const detail = await hydrateCompanyRecordDetailInTx({
          tx: sp,
          companyId,
          database,
          recordRow: inserted!,
          activeColumns,
          actor,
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
      });
      if (!racedRecord) {
        translateRecordUniqueViolation(err, database.path);
      }
      return updateMatchedRecord(racedRecord);
    }
  });
}
