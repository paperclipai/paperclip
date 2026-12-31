import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import {
  recordColumns,
  recordDatabases,
  recordRelations,
  records,
  recordViews,
  type Db,
  type RecordColumnRow,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import {
  canonicalizeRecordViewFilters,
  canonicalizeRecordViewSorts,
  pruneArchivedColumnsFromRecordView,
  slugifyRecordColumnKey,
  type CreateRecordColumnInput,
  type CreateRecordViewInput,
  type RecordColumn,
  type RecordView,
  type RecordViewLayout,
  type UpdateRecordColumnInput,
  type UpdateRecordViewInput,
} from "@paperclipai/shared";
import { badRequest, conflict, notFound, unprocessable } from "../../errors.js";
import { isUniqueViolation } from "../../db-errors.js";
import {
  assertDatabasePermission,
  decodeRefParam,
  deriveReverseRelationColumnMeta,
  deriveUniqueColumnKey,
  isUuid,
  mapColumnRow,
  mapViewRow,
  normalizeColumnConfigInput,
  resolveInitialRecordViewSettings,
  tryNormalizeDatabasePath,
  type DbOrTx,
  type RecordServiceActor,
} from "./common.js";

export async function findDatabaseRowInTx(
  tx: DbOrTx,
  companyId: string,
  dbRef: string,
  opts?: { includeArchived?: boolean },
): Promise<RecordDatabaseRow | null> {
  const decoded = decodeRefParam(dbRef);
  if (!decoded) return null;

  if (isUuid(decoded)) {
    const conditions = [
      eq(recordDatabases.companyId, companyId),
      eq(recordDatabases.id, decoded),
      ...(opts?.includeArchived ? [] : [isNull(recordDatabases.archivedAt)]),
    ];
    const [row] = await tx
      .select()
      .from(recordDatabases)
      .where(and(...conditions))
      .limit(1);
    return row ?? null;
  }

  const normalizedPath = tryNormalizeDatabasePath(decoded);
  if (!normalizedPath) return null;

  const conditions = [
    eq(recordDatabases.companyId, companyId),
    eq(recordDatabases.path, normalizedPath),
    ...(opts?.includeArchived ? [] : [isNull(recordDatabases.archivedAt)]),
  ];
  const [row] = await tx
    .select()
    .from(recordDatabases)
    .where(and(...conditions))
    .limit(1);
  return row ?? null;
}

export async function enrichColumnRows(
  tx: DbOrTx,
  companyId: string,
  rows: readonly RecordColumnRow[],
  preloaded?: {
    targetDbById?: ReadonlyMap<string, { path: string; name: string }>;
    columnKeyById?: ReadonlyMap<string, string>;
    scheduleQuery?: <T>(task: () => Promise<T>) => Promise<T>;
  },
): Promise<RecordColumn[]> {
  if (rows.length === 0) return [];
  const scheduleQuery = preloaded?.scheduleQuery ?? (<T>(task: () => Promise<T>) => task());

  const targetDbById = new Map<string, { path: string; name: string }>(preloaded?.targetDbById);
  const missingTargetDbIds = [
    ...new Set(
      rows
        .map((r) => r.relationTargetDatabaseId)
        .filter((id): id is string => id !== null && id !== "" && !targetDbById.has(id)),
    ),
  ];

  const columnKeyById = new Map<string, string>(preloaded?.columnKeyById);
  for (const row of rows) {
    columnKeyById.set(row.id, row.key);
  }
  const missingPairedIds = [
    ...new Set(
      rows
        .map((r) => r.pairedColumnId)
        .filter((id): id is string => id !== null && id !== "" && !columnKeyById.has(id)),
    ),
  ];

  if (missingTargetDbIds.length > 0 || missingPairedIds.length > 0) {
    const [targetDbs, pairedCols] = await Promise.all([
      missingTargetDbIds.length > 0
        ? scheduleQuery(() =>
            tx
              .select({
                id: recordDatabases.id,
                path: recordDatabases.path,
                name: recordDatabases.name,
              })
              .from(recordDatabases)
              .where(
                and(
                  eq(recordDatabases.companyId, companyId),
                  inArray(recordDatabases.id, missingTargetDbIds),
                ),
              ),
          )
        : Promise.resolve([]),
      missingPairedIds.length > 0
        ? scheduleQuery(() =>
            tx
              .select({ id: recordColumns.id, key: recordColumns.key })
              .from(recordColumns)
              .where(
                and(
                  eq(recordColumns.companyId, companyId),
                  inArray(recordColumns.id, missingPairedIds),
                ),
              ),
          )
        : Promise.resolve([]),
    ]);
    for (const dbRow of targetDbs) {
      targetDbById.set(dbRow.id, { path: dbRow.path, name: dbRow.name });
    }
    for (const col of pairedCols) {
      columnKeyById.set(col.id, col.key);
    }
  }

  return rows.map((row) => mapColumnRow(row, { targetDbById, columnKeyById }));
}

export async function insertColumnInTx(params: {
  tx: DbOrTx;
  sourceDatabase: RecordDatabaseRow;
  input: CreateRecordColumnInput;
  actor?: RecordServiceActor;
  bumpSourceSchemaVersion?: boolean;
}): Promise<{ columnRow: RecordColumnRow; pairedColumnRow: RecordColumnRow | null }> {
  const { tx, sourceDatabase, input, actor, bumpSourceSchemaVersion = true } = params;
  const companyId = sourceDatabase.companyId;
  const now = new Date();

  const existingSourceCols = await tx
    .select()
    .from(recordColumns)
    .where(
      and(
        eq(recordColumns.companyId, companyId),
        eq(recordColumns.databaseId, sourceDatabase.id),
        isNull(recordColumns.archivedAt),
      ),
    )
    .orderBy(asc(recordColumns.position), asc(recordColumns.createdAt));

  const activeSourceKeys = new Set(existingSourceCols.map((c) => c.key));
  const desiredKey = input.key
    ? input.key.trim().toLowerCase()
    : slugifyRecordColumnKey(input.name);

  if (input.key && activeSourceKeys.has(desiredKey)) {
    throw conflict(
      `Column key "${desiredKey}" already exists in record database "${sourceDatabase.path}"`,
      { code: "record_column_key_conflict", key: desiredKey },
    );
  }
  const forwardKey = input.key ? desiredKey : deriveUniqueColumnKey(desiredKey, activeSourceKeys);

  const maxSourcePosition = existingSourceCols.reduce(
    (max, col) => Math.max(max, col.position),
    -1,
  );
  const forwardPosition = input.position ?? maxSourcePosition + 1;
  const normalizedConfig = normalizeColumnConfigInput(input.kind, input.config);

  if (input.kind !== "relation") {
    let createdRow: RecordColumnRow;
    try {
      const [inserted] = await tx
        .insert(recordColumns)
        .values({
          companyId,
          databaseId: sourceDatabase.id,
          key: forwardKey,
          name: input.name.trim(),
          description: input.description ?? null,
          kind: input.kind,
          config: normalizedConfig,
          required: input.required ?? false,
          position: forwardPosition,
          relationTargetDatabaseId: null,
          pairedColumnId: null,
          isCanonicalEdgeOwner: false,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      createdRow = inserted!;
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw conflict(
          `Column key "${forwardKey}" already exists in record database "${sourceDatabase.path}"`,
          { code: "record_column_key_conflict", key: forwardKey },
        );
      }
      throw err;
    }

    if (bumpSourceSchemaVersion) {
      await tx
        .update(recordDatabases)
        .set({
          schemaVersion: sql`${recordDatabases.schemaVersion} + 1`,
          updatedAt: now,
        })
        .where(eq(recordDatabases.id, sourceDatabase.id));
    }

    return { columnRow: createdRow, pairedColumnRow: null };
  }

  // Bidirectional relation column creation
  const targetRef = input.relationTargetDatabaseId ?? input.relationTargetDatabase;
  if (!targetRef) {
    throw badRequest("Relation columns require relationTargetDatabase or relationTargetDatabaseId");
  }

  const targetDatabase =
    targetRef === sourceDatabase.id || targetRef === sourceDatabase.path
      ? sourceDatabase
      : await findDatabaseRowInTx(tx, companyId, targetRef);

  if (!targetDatabase) {
    throw notFound(`Target record database "${targetRef}" not found`);
  }

  if (targetDatabase.id !== sourceDatabase.id) {
    await assertDatabasePermission(tx, targetDatabase, actor, "manage_schema");
  }

  const existingTargetCols =
    targetDatabase.id === sourceDatabase.id
      ? existingSourceCols
      : await tx
          .select()
          .from(recordColumns)
          .where(
            and(
              eq(recordColumns.companyId, companyId),
              eq(recordColumns.databaseId, targetDatabase.id),
              isNull(recordColumns.archivedAt),
            ),
          )
          .orderBy(asc(recordColumns.position), asc(recordColumns.createdAt));

  const activeTargetKeys = new Set(existingTargetCols.map((c) => c.key));
  const { reverseName, reverseKey, explicitReverseKeyCollision } = deriveReverseRelationColumnMeta({
    sourceDatabase,
    targetDatabase,
    forwardName: input.name.trim(),
    forwardKey,
    reverseColumnName: input.reverseColumnName,
    reverseColumnKey: input.reverseColumnKey,
    existingTargetActiveKeys: activeTargetKeys,
  });

  if (explicitReverseKeyCollision) {
    throw conflict(
      `Reverse column key "${reverseKey}" already exists in target database "${targetDatabase.path}"`,
      { code: "record_column_key_conflict", key: reverseKey },
    );
  }

  const maxTargetPosition = existingTargetCols.reduce(
    (max, col) => Math.max(max, col.position),
    -1,
  );
  const reversePosition =
    targetDatabase.id === sourceDatabase.id
      ? Math.max(maxTargetPosition, forwardPosition) + 1
      : maxTargetPosition + 1;

  const forwardId = randomUUID();
  const reverseId = randomUUID();
  const reverseConfig = normalizeColumnConfigInput("relation", {
    cardinality: input.reverseCardinality ?? "many",
  });

  await tx.insert(recordColumns).values({
    id: forwardId,
    companyId,
    databaseId: sourceDatabase.id,
    key: forwardKey,
    name: input.name.trim(),
    description: input.description ?? null,
    kind: "relation",
    config: normalizedConfig,
    required: input.required ?? false,
    position: forwardPosition,
    relationTargetDatabaseId: targetDatabase.id,
    pairedColumnId: null,
    isCanonicalEdgeOwner: true,
    createdAt: now,
    updatedAt: now,
  });

  const [insertedReverse] = await tx
    .insert(recordColumns)
    .values({
      id: reverseId,
      companyId,
      databaseId: targetDatabase.id,
      key: reverseKey,
      name: reverseName,
      description: null,
      kind: "relation",
      config: reverseConfig,
      required: false,
      position: reversePosition,
      relationTargetDatabaseId: sourceDatabase.id,
      pairedColumnId: forwardId,
      isCanonicalEdgeOwner: false,
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  const [updatedForward] = await tx
    .update(recordColumns)
    .set({ pairedColumnId: reverseId })
    .where(eq(recordColumns.id, forwardId))
    .returning();

  if (bumpSourceSchemaVersion) {
    await tx
      .update(recordDatabases)
      .set({
        schemaVersion: sql`${recordDatabases.schemaVersion} + 1`,
        updatedAt: now,
      })
      .where(eq(recordDatabases.id, sourceDatabase.id));
  }

  if (targetDatabase.id !== sourceDatabase.id) {
    await tx
      .update(recordDatabases)
      .set({
        schemaVersion: sql`${recordDatabases.schemaVersion} + 1`,
        updatedAt: now,
      })
      .where(eq(recordDatabases.id, targetDatabase.id));
  }

  return {
    columnRow: updatedForward!,
    pairedColumnRow: insertedReverse!,
  };
}

async function assertRelationCardinalityOneSatisfiable(
  tx: DbOrTx,
  companyId: string,
  column: RecordColumnRow,
): Promise<void> {
  const canonicalId = column.isCanonicalEdgeOwner ? column.id : column.pairedColumnId;
  if (!canonicalId) return;

  if (column.isCanonicalEdgeOwner) {
    const violations = await tx
      .select({
        recordId: recordRelations.fromRecordId,
        cnt: sql<number>`count(*)::int`,
      })
      .from(recordRelations)
      .innerJoin(
        records,
        and(
          eq(records.id, recordRelations.toRecordId),
          isNull(records.archivedAt),
        ),
      )
      .where(
        and(
          eq(recordRelations.companyId, companyId),
          eq(recordRelations.canonicalColumnId, canonicalId),
        ),
      )
      .groupBy(recordRelations.fromRecordId)
      .having(sql`count(*) > 1`)
      .limit(1);

    if (violations.length > 0) {
      throw unprocessable(
        `Cannot change relation column "${column.name}" (${column.key}) to cardinality "one" while records have multiple active links`,
      );
    }
  } else {
    const violations = await tx
      .select({
        recordId: recordRelations.toRecordId,
        cnt: sql<number>`count(*)::int`,
      })
      .from(recordRelations)
      .innerJoin(
        records,
        and(
          eq(records.id, recordRelations.fromRecordId),
          isNull(records.archivedAt),
        ),
      )
      .where(
        and(
          eq(recordRelations.companyId, companyId),
          eq(recordRelations.canonicalColumnId, canonicalId),
        ),
      )
      .groupBy(recordRelations.toRecordId)
      .having(sql`count(*) > 1`)
      .limit(1);

    if (violations.length > 0) {
      throw unprocessable(
        `Cannot change relation column "${column.name}" (${column.key}) to cardinality "one" while records have multiple active links`,
      );
    }
  }
}

export async function updateColumnInTx(params: {
  tx: DbOrTx;
  database: RecordDatabaseRow;
  colRef: string;
  input: UpdateRecordColumnInput;
  actor?: RecordServiceActor;
}): Promise<RecordColumnRow> {
  const { tx, database, colRef, input, actor } = params;
  const companyId = database.companyId;
  const decoded = decodeRefParam(colRef);

  const allCols = await tx
    .select()
    .from(recordColumns)
    .where(
      and(eq(recordColumns.companyId, companyId), eq(recordColumns.databaseId, database.id)),
    )
    .orderBy(asc(recordColumns.position), asc(recordColumns.createdAt));

  const targetCol =
    (isUuid(decoded) ? allCols.find((c) => c.id === decoded) : undefined) ??
    allCols.find((c) => c.archivedAt === null && c.key === decoded.toLowerCase()) ??
    allCols.find((c) => c.key === decoded.toLowerCase());

  if (!targetCol) {
    throw notFound(`Column "${colRef}" not found in record database "${database.path}"`);
  }

  const nextKey = input.key ? input.key.trim().toLowerCase() : targetCol.key;
  const willBeActive =
    input.archived === true ? false : input.archived === false ? true : targetCol.archivedAt === null;

  if (willBeActive) {
    const colliding = allCols.find(
      (c) => c.id !== targetCol.id && c.archivedAt === null && c.key === nextKey,
    );
    if (colliding) {
      throw conflict(
        `Column key "${nextKey}" is already used by active column "${colliding.name}" in database "${database.path}"`,
        { code: "record_column_key_conflict", key: nextKey },
      );
    }
  }

  const nextConfig =
    input.config !== undefined
      ? normalizeColumnConfigInput(targetCol.kind, input.config, targetCol.config)
      : targetCol.config;

  if (
    targetCol.kind === "relation" &&
    input.config?.cardinality === "one" &&
    targetCol.config?.cardinality !== "one"
  ) {
    await assertRelationCardinalityOneSatisfiable(tx, companyId, targetCol);
  }

  const now = new Date();
  let nextArchivedAt = targetCol.archivedAt;
  if (input.archived === true && targetCol.archivedAt === null) {
    nextArchivedAt = now;
  } else if (input.archived === false && targetCol.archivedAt !== null) {
    nextArchivedAt = null;
  }

  const [updatedCol] = await tx
    .update(recordColumns)
    .set({
      key: nextKey,
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      config: nextConfig,
      ...(input.required !== undefined ? { required: input.required } : {}),
      ...(input.position !== undefined ? { position: input.position } : {}),
      archivedAt: nextArchivedAt,
      updatedAt: now,
    })
    .where(eq(recordColumns.id, targetCol.id))
    .returning();

  const affectedDatabaseIds = new Set<string>([database.id]);
  const newlyArchivedByDb = new Map<string, Array<{ id: string; key: string }>>();
  if (input.archived === true && targetCol.archivedAt === null) {
    newlyArchivedByDb.set(database.id, [{ id: targetCol.id, key: targetCol.key }]);
  }

  // Synchronously archive or restore paired bidirectional relation column
  if (
    targetCol.kind === "relation" &&
    targetCol.pairedColumnId &&
    input.archived !== undefined
  ) {
    const [pairedCol] = await tx
      .select()
      .from(recordColumns)
      .where(
        and(
          eq(recordColumns.companyId, companyId),
          eq(recordColumns.id, targetCol.pairedColumnId),
        ),
      )
      .limit(1);

    if (pairedCol) {
      if (pairedCol.databaseId !== database.id) {
        const pairedDb = await findDatabaseRowInTx(tx, companyId, pairedCol.databaseId, {
          includeArchived: true,
        });
        if (pairedDb) {
          await assertDatabasePermission(tx, pairedDb, actor, "manage_schema");
        }
      }

      if (input.archived === true && pairedCol.archivedAt === null) {
        await tx
          .update(recordColumns)
          .set({ archivedAt: now, updatedAt: now })
          .where(eq(recordColumns.id, pairedCol.id));
        affectedDatabaseIds.add(pairedCol.databaseId);
        const list = newlyArchivedByDb.get(pairedCol.databaseId) ?? [];
        list.push({ id: pairedCol.id, key: pairedCol.key });
        newlyArchivedByDb.set(pairedCol.databaseId, list);
      } else if (input.archived === false && pairedCol.archivedAt !== null) {
        const pairedDbActiveCols = await tx
          .select()
          .from(recordColumns)
          .where(
            and(
              eq(recordColumns.companyId, companyId),
              eq(recordColumns.databaseId, pairedCol.databaseId),
              isNull(recordColumns.archivedAt),
            ),
          );
        const activePairedKeys = new Set(
          pairedDbActiveCols.filter((c) => c.id !== pairedCol.id).map((c) => c.key),
        );
        const restoredPairedKey = activePairedKeys.has(pairedCol.key)
          ? deriveUniqueColumnKey(pairedCol.key, activePairedKeys)
          : pairedCol.key;

        await tx
          .update(recordColumns)
          .set({ key: restoredPairedKey, archivedAt: null, updatedAt: now })
          .where(eq(recordColumns.id, pairedCol.id));
        affectedDatabaseIds.add(pairedCol.databaseId);
      }
    }
  }

  for (const [dbId, archivedCols] of newlyArchivedByDb.entries()) {
    const remainingCols = await loadActiveColumnsForViews(tx, companyId, dbId);
    const dbViews = await tx
      .select()
      .from(recordViews)
      .where(and(eq(recordViews.companyId, companyId), eq(recordViews.databaseId, dbId)));
    for (const v of dbViews) {
      const pruned = pruneArchivedColumnsFromRecordView({
        layout: v.layout,
        groupByColumnId: v.groupByColumnId ?? null,
        filters: Array.isArray(v.filters) ? v.filters : [],
        sorts: Array.isArray(v.sorts) ? v.sorts : [],
        visibleColumnIds: v.visibleColumnIds ?? null,
        archivedColumns: archivedCols,
        remainingActiveColumns: remainingCols,
      });
      if (pruned.changed) {
        await tx
          .update(recordViews)
          .set({
            layout: pruned.layout,
            groupByColumnId: pruned.groupByColumnId,
            filters: pruned.filters,
            sorts: pruned.sorts,
            visibleColumnIds: pruned.visibleColumnIds,
            updatedAt: now,
          })
          .where(eq(recordViews.id, v.id));
      }
    }
  }

  await tx
    .update(recordDatabases)
    .set({
      schemaVersion: sql`${recordDatabases.schemaVersion} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(recordDatabases.companyId, companyId),
        inArray(recordDatabases.id, [...affectedDatabaseIds]),
      ),
    );

  return updatedCol!;
}

async function loadActiveColumnsForViews(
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

function resolveGroupByColumnId(params: {
  layout: RecordViewLayout;
  groupByColumn?: string | null;
  groupByColumnId?: string | null;
  existingGroupByColumnId?: string | null;
  activeColumns: readonly RecordColumnRow[];
}): string | null {
  const { layout, groupByColumn, groupByColumnId, existingGroupByColumnId, activeColumns } = params;
  const rawRef =
    groupByColumnId !== undefined
      ? groupByColumnId
      : groupByColumn !== undefined
        ? groupByColumn
        : undefined;

  if (rawRef === null) {
    if (layout === "board") {
      throw badRequest("Board views require a 'status' or 'select' groupByColumn");
    }
    return null;
  }

  if (rawRef !== undefined) {
    const decoded = decodeRefParam(rawRef);
    const col = activeColumns.find(
      (c) => (isUuid(decoded) && c.id === decoded) || c.key === decoded.toLowerCase(),
    );
    if (!col) {
      throw badRequest(`Unknown groupByColumn "${rawRef}"`);
    }
    if (col.kind !== "status" && col.kind !== "select") {
      throw badRequest(
        `Column "${col.name}" (${col.key}) has kind "${col.kind}"; board grouping requires a "status" or "select" column`,
      );
    }
    return col.id;
  }

  if (layout === "board") {
    if (existingGroupByColumnId) {
      const existingCol = activeColumns.find((c) => c.id === existingGroupByColumnId);
      if (existingCol && (existingCol.kind === "status" || existingCol.kind === "select")) {
        return existingCol.id;
      }
    }
    const fallback = activeColumns.find((c) => c.kind === "status" || c.kind === "select");
    if (!fallback) {
      throw badRequest(
        "Board views require at least one active 'status' or 'select' column to group by",
      );
    }
    return fallback.id;
  }

  return existingGroupByColumnId ?? null;
}

function validateVisibleColumnIds(
  visibleColumnIds: readonly string[] | null | undefined,
  activeColumns: readonly RecordColumnRow[],
): string[] | null | undefined {
  if (visibleColumnIds === undefined || visibleColumnIds === null) {
    return visibleColumnIds;
  }
  const activeIds = new Set(activeColumns.map((c) => c.id));
  for (const colId of visibleColumnIds) {
    if (!activeIds.has(colId)) {
      throw badRequest(`visibleColumnIds contains unknown or archived column ID "${colId}"`);
    }
  }
  return [...visibleColumnIds];
}

export async function listViewsForDatabase(
  db: Db,
  database: RecordDatabaseRow,
  actor?: RecordServiceActor,
): Promise<{ views: RecordView[] }> {
  await assertDatabasePermission(db, database, actor, "read");
  const [rows, activeColumns] = await Promise.all([
    db
      .select()
      .from(recordViews)
      .where(
        and(eq(recordViews.companyId, database.companyId), eq(recordViews.databaseId, database.id)),
      )
      .orderBy(asc(recordViews.position), asc(recordViews.createdAt)),
    loadActiveColumnsForViews(db, database.companyId, database.id),
  ]);
  return { views: rows.map((row) => mapViewRow(row, activeColumns)) };
}

export async function createViewForDatabase(
  db: Db,
  database: RecordDatabaseRow,
  input: CreateRecordViewInput,
  actor?: RecordServiceActor,
): Promise<RecordView> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    await assertDatabasePermission(tx, database, actor, "manage_schema");

    const activeColumns = await loadActiveColumnsForViews(tx, database.companyId, database.id);
    const existingViews = await tx
      .select()
      .from(recordViews)
      .where(
        and(eq(recordViews.companyId, database.companyId), eq(recordViews.databaseId, database.id)),
      )
      .orderBy(asc(recordViews.position), asc(recordViews.createdAt));

    const layout: RecordViewLayout = input.layout ?? "table";
    const groupByColumnId = resolveGroupByColumnId({
      layout,
      groupByColumn: input.groupByColumn,
      groupByColumnId: input.groupByColumnId,
      activeColumns,
    });
    const visibleColumnIds = validateVisibleColumnIds(input.visibleColumnIds, activeColumns) ?? null;
    const canonFilters = canonicalizeRecordViewFilters(input.filters ?? [], activeColumns);
    if (!canonFilters.ok) throw badRequest(canonFilters.message);
    const canonSorts = canonicalizeRecordViewSorts(input.sorts ?? [], activeColumns);
    if (!canonSorts.ok) throw badRequest(canonSorts.message);

    const maxPos = existingViews.reduce((acc, v) => Math.max(acc, v.position), -1);
    const position = input.position ?? maxPos + 1;
    const isDefault = input.isDefault ?? existingViews.length === 0;
    const now = new Date();

    if (isDefault && existingViews.some((v) => v.isDefault)) {
      await tx
        .update(recordViews)
        .set({ isDefault: false, updatedAt: now })
        .where(
          and(
            eq(recordViews.companyId, database.companyId),
            eq(recordViews.databaseId, database.id),
          ),
        );
    }

    const [created] = await tx
      .insert(recordViews)
      .values({
        companyId: database.companyId,
        databaseId: database.id,
        name: input.name.trim(),
        layout,
        groupByColumnId,
        filters: canonFilters.filters,
        sorts: canonSorts.sorts,
        visibleColumnIds,
        settings: resolveInitialRecordViewSettings({
          layout,
          columns: activeColumns,
          settings: input.settings,
        }),
        position,
        isDefault,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return mapViewRow(created!, activeColumns);
  });
}

export async function updateViewForDatabase(
  db: Db,
  database: RecordDatabaseRow,
  viewId: string,
  input: UpdateRecordViewInput,
  actor?: RecordServiceActor,
): Promise<RecordView> {
  if (!isUuid(viewId)) {
    throw notFound("Record view not found");
  }
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    await assertDatabasePermission(tx, database, actor, "manage_schema");

    const [existing] = await tx
      .select()
      .from(recordViews)
      .where(
        and(
          eq(recordViews.companyId, database.companyId),
          eq(recordViews.databaseId, database.id),
          eq(recordViews.id, viewId),
        ),
      )
      .limit(1);

    if (!existing) {
      throw notFound("Record view not found");
    }

    const activeColumns = await loadActiveColumnsForViews(tx, database.companyId, database.id);
    const nextLayout: RecordViewLayout = input.layout ?? existing.layout;
    const nextGroupByColumnId = resolveGroupByColumnId({
      layout: nextLayout,
      groupByColumn: input.groupByColumn,
      groupByColumnId: input.groupByColumnId,
      existingGroupByColumnId: existing.groupByColumnId,
      activeColumns,
    });
    const nextVisibleColumnIds =
      input.visibleColumnIds !== undefined
        ? (validateVisibleColumnIds(input.visibleColumnIds, activeColumns) ?? null)
        : existing.visibleColumnIds;
    const nextFilters =
      input.filters !== undefined
        ? (() => {
            const res = canonicalizeRecordViewFilters(input.filters, activeColumns);
            if (!res.ok) throw badRequest(res.message);
            return res.filters;
          })()
        : undefined;
    const nextSorts =
      input.sorts !== undefined
        ? (() => {
            const res = canonicalizeRecordViewSorts(input.sorts, activeColumns);
            if (!res.ok) throw badRequest(res.message);
            return res.sorts;
          })()
        : undefined;

    const now = new Date();
    if (input.isDefault === true) {
      await tx
        .update(recordViews)
        .set({ isDefault: false, updatedAt: now })
        .where(
          and(
            eq(recordViews.companyId, database.companyId),
            eq(recordViews.databaseId, database.id),
            ne(recordViews.id, existing.id),
          ),
        );
    }

    const nextSettings =
      input.settings !== undefined
        ? {
            ...(existing.settings && typeof existing.settings === "object" && !Array.isArray(existing.settings)
              ? existing.settings
              : {}),
            ...input.settings,
          }
        : undefined;

    const [updated] = await tx
      .update(recordViews)
      .set({
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        layout: nextLayout,
        groupByColumnId: nextGroupByColumnId,
        ...(nextFilters !== undefined ? { filters: nextFilters } : {}),
        ...(nextSorts !== undefined ? { sorts: nextSorts } : {}),
        visibleColumnIds: nextVisibleColumnIds,
        ...(nextSettings !== undefined ? { settings: nextSettings } : {}),
        ...(input.position !== undefined ? { position: input.position } : {}),
        ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
        updatedAt: now,
      })
      .where(eq(recordViews.id, existing.id))
      .returning();

    return mapViewRow(updated!, activeColumns);
  });
}

export async function deleteViewForDatabase(
  db: Db,
  database: RecordDatabaseRow,
  viewId: string,
  actor?: RecordServiceActor,
): Promise<{ deleted: boolean; id: string }> {
  if (!isUuid(viewId)) {
    throw notFound("Record view not found");
  }
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    await assertDatabasePermission(tx, database, actor, "manage_schema");

    const [existing] = await tx
      .select()
      .from(recordViews)
      .where(
        and(
          eq(recordViews.companyId, database.companyId),
          eq(recordViews.databaseId, database.id),
          eq(recordViews.id, viewId),
        ),
      )
      .limit(1);

    if (!existing) {
      throw notFound("Record view not found");
    }

    await tx.delete(recordViews).where(eq(recordViews.id, existing.id));

    if (existing.isDefault) {
      const [replacement] = await tx
        .select()
        .from(recordViews)
        .where(
          and(
            eq(recordViews.companyId, database.companyId),
            eq(recordViews.databaseId, database.id),
          ),
        )
        .orderBy(asc(recordViews.position), asc(recordViews.createdAt))
        .limit(1);
      if (replacement) {
        await tx
          .update(recordViews)
          .set({ isDefault: true, updatedAt: new Date() })
          .where(eq(recordViews.id, replacement.id));
      }
    }

    return { deleted: true, id: existing.id };
  });
}
