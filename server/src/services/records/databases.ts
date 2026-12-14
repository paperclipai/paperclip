import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  recordColumns,
  recordDatabasePermissions,
  recordDatabases,
  records,
  recordViews,
  type Db,
  type RecordColumnRow,
  type RecordDatabasePermissionRow,
  type RecordDatabaseRow,
  type RecordViewRow,
} from "@paperclipai/db";
import {
  computeRecordNaturalKeyHash,
  deriveRecordDatabaseFolders,
  deriveRecordDatabaseJsonSchema,
  findRecordDatabasePathCollision,
  matchesRecordDatabasePrefix,
  normalizeRecordDatabasePath,
  type CreateRecordColumnInput,
  type CreateRecordDatabaseInput,
  type GetRecordDatabaseQueryInput,
  type ListRecordDatabasesQueryInput,
  type ListRecordDatabasesResponse,
  type RecordColumn,
  type RecordDatabase,
  type RecordDatabaseDetail,
  type RecordPermissionAction,
  type RenameRecordDatabaseFolderInput,
  type RenameRecordDatabaseFolderResponse,
  type UpdateRecordColumnInput,
  type UpdateRecordDatabaseInput,
} from "@paperclipai/shared";
import { badRequest, conflict, notFound } from "../../errors.js";
import { isUniqueViolation } from "../../db-errors.js";
import {
  assertCanCreateRecordDatabase,
  assertDatabasePermission,
  evaluateEffectivePermissions,
  isUuid,
  loadDatabasePermissionRows,
  mapDatabaseRow,
  mapPermissionRow,
  mapViewRow,
  type DbOrTx,
  type RecordServiceActor,
} from "./common.js";
import {
  enrichColumnRows,
  findDatabaseRowInTx,
  insertColumnInTx,
  updateColumnInTx,
} from "./columns.js";

export async function resolveDatabaseOrThrow(
  tx: DbOrTx,
  companyId: string,
  dbRef: string,
  opts?: { includeArchived?: boolean },
): Promise<RecordDatabaseRow> {
  const found = await findDatabaseRowInTx(tx, companyId, dbRef, opts);
  if (!found) {
    throw notFound(`Record database "${dbRef}" not found`);
  }
  return found;
}

function resolveNaturalKeySpec(params: {
  activeColumns: readonly RecordColumnRow[];
  currentUseTitle: boolean;
  currentColumnIds: readonly string[];
  inputUseTitle?: boolean;
  inputNaturalKeyColumns?: readonly string[];
  inputNaturalKeyColumnIds?: readonly string[];
}): { useTitleInNaturalKey: boolean; naturalKeyColumnIds: string[] } {
  const {
    activeColumns,
    currentUseTitle,
    currentColumnIds,
    inputUseTitle,
    inputNaturalKeyColumns,
    inputNaturalKeyColumnIds,
  } = params;

  let useTitle = inputUseTitle ?? currentUseTitle;

  if (inputNaturalKeyColumns === undefined && inputNaturalKeyColumnIds === undefined) {
    return {
      useTitleInNaturalKey: useTitle,
      naturalKeyColumnIds: [...currentColumnIds],
    };
  }

  const rawRefs = [
    ...(inputNaturalKeyColumnIds ?? []),
    ...(inputNaturalKeyColumns ?? []),
  ];

  const resolvedIds: string[] = [];
  const seen = new Set<string>();

  for (const rawRef of rawRefs) {
    const trimmed = rawRef.trim();
    if (trimmed.toLowerCase() === "title") {
      useTitle = true;
      continue;
    }
    const col = activeColumns.find(
      (c) => (isUuid(trimmed) && c.id === trimmed) || c.key === trimmed.toLowerCase(),
    );
    if (!col) {
      throw badRequest(`Unknown natural key column "${rawRef}"`);
    }
    if (col.kind === "relation" || col.kind === "files") {
      throw badRequest(
        `Column "${col.name}" (${col.key}) of kind "${col.kind}" cannot be used in a database natural key`,
      );
    }
    if (!seen.has(col.id)) {
      seen.add(col.id);
      resolvedIds.push(col.id);
    }
  }

  return {
    useTitleInNaturalKey: useTitle,
    naturalKeyColumnIds: resolvedIds,
  };
}

export async function buildDatabaseDetailInTx(
  tx: DbOrTx,
  databaseRow: RecordDatabaseRow,
  opts?: { includeArchivedColumns?: boolean },
  actor?: RecordServiceActor,
): Promise<RecordDatabaseDetail> {
  const companyId = databaseRow.companyId;

  const [allColumnRows, viewRows, countRows, permRows] = await Promise.all([
    tx
      .select()
      .from(recordColumns)
      .where(
        and(
          eq(recordColumns.companyId, companyId),
          eq(recordColumns.databaseId, databaseRow.id),
        ),
      )
      .orderBy(asc(recordColumns.position), asc(recordColumns.createdAt)),
    tx
      .select()
      .from(recordViews)
      .where(
        and(
          eq(recordViews.companyId, companyId),
          eq(recordViews.databaseId, databaseRow.id),
        ),
      )
      .orderBy(asc(recordViews.position), asc(recordViews.createdAt)),
    tx
      .select({ cnt: sql<number>`count(*)::int` })
      .from(records)
      .where(
        and(
          eq(records.companyId, companyId),
          eq(records.databaseId, databaseRow.id),
          isNull(records.archivedAt),
        ),
      ),
    loadDatabasePermissionRows(tx, companyId, databaseRow.id),
  ]);

  const activeColRows = allColumnRows.filter((c) => c.archivedAt === null);
  const archivedColRows = allColumnRows.filter((c) => c.archivedAt !== null);

  const enrichedActive = await enrichColumnRows(tx, companyId, activeColRows);
  const enrichedArchived = opts?.includeArchivedColumns
    ? await enrichColumnRows(tx, companyId, archivedColRows)
    : undefined;

  const views = viewRows.map((row) => mapViewRow(row, activeColRows));
  const defaultViewId = views.find((v) => v.isDefault)?.id ?? views[0]?.id ?? null;
  const recordCount = countRows[0]?.cnt ?? 0;
  const derivedJsonSchema = deriveRecordDatabaseJsonSchema(databaseRow, activeColRows);
  const effectivePermissions = evaluateEffectivePermissions(actor, databaseRow, permRows);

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
    ...(enrichedArchived !== undefined ? { archivedColumns: enrichedArchived } : {}),
    views,
    derivedJsonSchema,
    recordCount,
    permissions: permRows.map(mapPermissionRow),
    effectivePermissions,
  };
}

async function assembleDatabaseSummariesInTx(
  tx: DbOrTx,
  companyId: string,
  dbRows: readonly RecordDatabaseRow[],
  activeColRows: readonly RecordColumnRow[],
  viewRows: readonly RecordViewRow[],
  countRows: ReadonlyArray<{ databaseId: string; cnt: number }>,
  opts?: {
    effectivePermsByDbId?: ReadonlyMap<string, Record<RecordPermissionAction, boolean>>;
    preloadedTargetDbById?: ReadonlyMap<string, { path: string; name: string }>;
    preloadedColumnKeyById?: ReadonlyMap<string, string>;
  },
): Promise<RecordDatabase[]> {
  if (dbRows.length === 0) return [];

  const enrichedCols = await enrichColumnRows(tx, companyId, activeColRows, {
    targetDbById: opts?.preloadedTargetDbById,
    columnKeyById: opts?.preloadedColumnKeyById,
  });

  const colsByDb = new Map<string, RecordColumn[]>();
  for (const col of enrichedCols) {
    const list = colsByDb.get(col.databaseId) ?? [];
    list.push(col);
    colsByDb.set(col.databaseId, list);
  }

  const viewsByDb = new Map<string, RecordViewRow[]>();
  for (const v of viewRows) {
    const list = viewsByDb.get(v.databaseId) ?? [];
    list.push(v);
    viewsByDb.set(v.databaseId, list);
  }

  const countsByDb = new Map<string, number>();
  for (const row of countRows) {
    countsByDb.set(row.databaseId, row.cnt);
  }

  return dbRows.map((dbRow) => {
    const cols = colsByDb.get(dbRow.id) ?? [];
    const views = (viewsByDb.get(dbRow.id) ?? []).map((row) => mapViewRow(row, cols));
    const defaultViewId = views.find((v) => v.isDefault)?.id ?? views[0]?.id ?? null;
    const recordCount = countsByDb.get(dbRow.id) ?? 0;

    return mapDatabaseRow(dbRow, {
      columns: cols,
      views,
      defaultViewId,
      recordCount,
      columnCount: cols.length,
      effectivePermissions: opts?.effectivePermsByDbId?.get(dbRow.id),
    });
  });
}

async function hydrateDatabaseSummariesInTx(
  tx: DbOrTx,
  companyId: string,
  dbRows: readonly RecordDatabaseRow[],
  effectivePermsByDbId?: ReadonlyMap<string, Record<RecordPermissionAction, boolean>>,
  preloadedTargetDbById?: ReadonlyMap<string, { path: string; name: string }>,
): Promise<RecordDatabase[]> {
  if (dbRows.length === 0) return [];
  const dbIds = dbRows.map((d) => d.id);

  const [activeColRows, viewRows, countRows] = await Promise.all([
    tx
      .select()
      .from(recordColumns)
      .where(
        and(
          eq(recordColumns.companyId, companyId),
          inArray(recordColumns.databaseId, dbIds),
          isNull(recordColumns.archivedAt),
        ),
      )
      .orderBy(asc(recordColumns.position), asc(recordColumns.createdAt)),
    tx
      .select()
      .from(recordViews)
      .where(
        and(
          eq(recordViews.companyId, companyId),
          inArray(recordViews.databaseId, dbIds),
        ),
      )
      .orderBy(asc(recordViews.position), asc(recordViews.createdAt)),
    tx
      .select({
        databaseId: records.databaseId,
        cnt: sql<number>`count(*)::int`,
      })
      .from(records)
      .where(
        and(
          eq(records.companyId, companyId),
          inArray(records.databaseId, dbIds),
          isNull(records.archivedAt),
        ),
      )
      .groupBy(records.databaseId),
  ]);

  return assembleDatabaseSummariesInTx(tx, companyId, dbRows, activeColRows, viewRows, countRows, {
    effectivePermsByDbId,
    preloadedTargetDbById,
  });
}

export async function listDatabases(
  db: Db,
  companyId: string,
  query: ListRecordDatabasesQueryInput,
  actor?: RecordServiceActor,
): Promise<ListRecordDatabasesResponse> {
  const conditions = [
    eq(recordDatabases.companyId, companyId),
    ...(query.includeArchived ? [] : [isNull(recordDatabases.archivedAt)]),
  ];

  const searchTerm = query.search?.trim().toLowerCase();
  const hasFilter = Boolean(query.prefix || searchTerm);

  const databasesQuery = db
    .select()
    .from(recordDatabases)
    .where(and(...conditions))
    .orderBy(asc(recordDatabases.path));

  const permissionsQuery = actor
    ? db
        .select()
        .from(recordDatabasePermissions)
        .where(eq(recordDatabasePermissions.companyId, companyId))
    : Promise.resolve<RecordDatabasePermissionRow[]>([]);

  let allRows: RecordDatabaseRow[];
  let permRows: RecordDatabasePermissionRow[];
  let preloadedActiveColRows: RecordColumnRow[] | null = null;
  let preloadedViewRows: RecordViewRow[] | null = null;
  let preloadedCountRows: Array<{ databaseId: string; cnt: number }> | null = null;

  if (hasFilter) {
    [allRows, permRows] = await Promise.all([databasesQuery, permissionsQuery]);
  } else {
    [allRows, permRows, preloadedActiveColRows, preloadedViewRows, preloadedCountRows] =
      await Promise.all([
        databasesQuery,
        permissionsQuery,
        db
          .select()
          .from(recordColumns)
          .where(and(eq(recordColumns.companyId, companyId), isNull(recordColumns.archivedAt)))
          .orderBy(asc(recordColumns.position), asc(recordColumns.createdAt)),
        db
          .select()
          .from(recordViews)
          .where(eq(recordViews.companyId, companyId))
          .orderBy(asc(recordViews.position), asc(recordViews.createdAt)),
        db
          .select({
            databaseId: records.databaseId,
            cnt: sql<number>`count(*)::int`,
          })
          .from(records)
          .where(and(eq(records.companyId, companyId), isNull(records.archivedAt)))
          .groupBy(records.databaseId),
      ]);
  }

  const permByDbId = new Map<string, RecordDatabasePermissionRow[]>();
  for (const p of permRows) {
    const list = permByDbId.get(p.databaseId) ?? [];
    list.push(p);
    permByDbId.set(p.databaseId, list);
  }

  const effectivePermsByDbId = new Map<string, Record<RecordPermissionAction, boolean>>();
  const readableRows = actor
    ? allRows.filter((dbRow) => {
        const eff = evaluateEffectivePermissions(
          actor,
          dbRow,
          permByDbId.get(dbRow.id) ?? [],
        );
        effectivePermsByDbId.set(dbRow.id, eff);
        return eff.read;
      })
    : allRows;

  const prefixFilteredRows = query.prefix
    ? readableRows.filter((dbRow) => matchesRecordDatabasePrefix(dbRow.path, query.prefix!))
    : readableRows;

  const filteredRows = searchTerm
    ? prefixFilteredRows.filter((dbRow) => {
        const haystacks = [dbRow.path, dbRow.name, dbRow.singularName, dbRow.description];
        return haystacks.some((val) => typeof val === "string" && val.toLowerCase().includes(searchTerm));
      })
    : prefixFilteredRows;

  const preloadedTargetDbById = new Map<string, { path: string; name: string }>();
  for (const dbRow of allRows) {
    preloadedTargetDbById.set(dbRow.id, { path: dbRow.path, name: dbRow.name });
  }

  let databases: RecordDatabase[];
  if (filteredRows.length === 0) {
    databases = [];
  } else if (preloadedActiveColRows && preloadedViewRows && preloadedCountRows) {
    const filteredDbIdSet = new Set(filteredRows.map((d) => d.id));
    const filteredColRows = preloadedActiveColRows.filter((c) => filteredDbIdSet.has(c.databaseId));
    const filteredViewRows = preloadedViewRows.filter((v) => filteredDbIdSet.has(v.databaseId));
    const preloadedColumnKeyById = new Map<string, string>();
    for (const c of preloadedActiveColRows) {
      preloadedColumnKeyById.set(c.id, c.key);
    }
    databases = await assembleDatabaseSummariesInTx(
      db,
      companyId,
      filteredRows,
      filteredColRows,
      filteredViewRows,
      preloadedCountRows,
      {
        effectivePermsByDbId: actor ? effectivePermsByDbId : undefined,
        preloadedTargetDbById,
        preloadedColumnKeyById,
      },
    );
  } else {
    databases = await hydrateDatabaseSummariesInTx(
      db,
      companyId,
      filteredRows,
      actor ? effectivePermsByDbId : undefined,
      preloadedTargetDbById,
    );
  }
  const folders = deriveRecordDatabaseFolders(databases);

  return { databases, folders };
}

export async function getDatabase(
  db: Db,
  companyId: string,
  dbRef: string,
  query?: Partial<GetRecordDatabaseQueryInput>,
  actor?: RecordServiceActor,
): Promise<RecordDatabaseDetail> {
  const databaseRow = await resolveDatabaseOrThrow(db, companyId, dbRef);
  await assertDatabasePermission(db, databaseRow, actor, "read");
  return buildDatabaseDetailInTx(
    db,
    databaseRow,
    { includeArchivedColumns: query?.includeArchivedColumns ?? false },
    actor,
  );
}

async function acquireCompanyDatabasePathLockInTx(tx: DbOrTx, companyId: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('record_db_paths'), hashtext(${companyId}))`,
  );
}

export async function createDatabase(
  db: Db,
  companyId: string,
  input: CreateRecordDatabaseInput,
  actor?: RecordServiceActor,
): Promise<RecordDatabaseDetail> {
  assertCanCreateRecordDatabase(actor);
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    await acquireCompanyDatabasePathLockInTx(tx, companyId);
    const existingActive = await tx
      .select({ path: recordDatabases.path })
      .from(recordDatabases)
      .where(
        and(eq(recordDatabases.companyId, companyId), isNull(recordDatabases.archivedAt)),
      );

    const collision = findRecordDatabasePathCollision(
      existingActive.map((r) => r.path),
      input.path,
    );
    if (collision) {
      throw conflict(
        `Record database path "${input.path}" collides with existing active path "${collision}"`,
        { code: "record_database_path_collision", path: input.path, collidingPath: collision },
      );
    }

    const now = new Date();
    let createdDb: RecordDatabaseRow;
    try {
      const [inserted] = await tx
        .insert(recordDatabases)
        .values({
          companyId,
          path: input.path,
          name: input.name.trim(),
          singularName: input.singularName ?? null,
          description: input.description ?? null,
          icon: input.icon ?? null,
          instructions: input.instructions ?? null,
          useTitleInNaturalKey: input.useTitleInNaturalKey ?? false,
          naturalKeyColumnIds: [],
          accessMode: input.accessMode ?? "company_open",
          schemaVersion: 1,
          createdByUserId: actor?.userId ?? null,
          createdByAgentId: actor?.agentId ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      createdDb = inserted!;
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw conflict(`Record database path "${input.path}" already exists`, {
          code: "record_database_path_collision",
          path: input.path,
        });
      }
      throw err;
    }

    if (
      createdDb.accessMode === "restricted" &&
      actor?.actorType === "agent" &&
      actor.agentId
    ) {
      await tx
        .insert(recordDatabasePermissions)
        .values({
          companyId,
          databaseId: createdDb.id,
          principalType: "agent",
          principalId: actor.agentId,
          canRead: true,
          canCreate: true,
          canUpdate: true,
          canDelete: true,
          canManageSchema: true,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing();
    }

    const createdColumns: RecordColumnRow[] = [];
    for (const colInput of input.columns ?? []) {
      const { columnRow, pairedColumnRow } = await insertColumnInTx({
        tx,
        sourceDatabase: createdDb,
        input: colInput,
        actor,
        bumpSourceSchemaVersion: false,
      });
      createdColumns.push(columnRow);
      if (pairedColumnRow && pairedColumnRow.databaseId === createdDb.id) {
        createdColumns.push(pairedColumnRow);
      }
    }

    const naturalSpec = resolveNaturalKeySpec({
      activeColumns: createdColumns,
      currentUseTitle: createdDb.useTitleInNaturalKey,
      currentColumnIds: [],
      inputUseTitle: input.useTitleInNaturalKey,
      inputNaturalKeyColumns: input.naturalKeyColumns,
      inputNaturalKeyColumnIds: input.naturalKeyColumnIds,
    });

    if (
      naturalSpec.useTitleInNaturalKey !== createdDb.useTitleInNaturalKey ||
      naturalSpec.naturalKeyColumnIds.length > 0
    ) {
      const [updatedDb] = await tx
        .update(recordDatabases)
        .set({
          useTitleInNaturalKey: naturalSpec.useTitleInNaturalKey,
          naturalKeyColumnIds: naturalSpec.naturalKeyColumnIds,
          updatedAt: now,
        })
        .where(eq(recordDatabases.id, createdDb.id))
        .returning();
      createdDb = updatedDb!;
    }

    // Auto-seed default "All Records" Table view + optional "By Status" Board view
    await tx.insert(recordViews).values({
      companyId,
      databaseId: createdDb.id,
      name: "All Records",
      layout: "table",
      groupByColumnId: null,
      filters: [],
      sorts: [],
      visibleColumnIds: null,
      position: 0,
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    });

    const firstStatusColumn = createdColumns.find((c) => c.kind === "status");
    if (firstStatusColumn) {
      await tx.insert(recordViews).values({
        companyId,
        databaseId: createdDb.id,
        name: "By Status",
        layout: "board",
        groupByColumnId: firstStatusColumn.id,
        filters: [],
        sorts: [],
        visibleColumnIds: null,
        position: 1,
        isDefault: false,
        createdAt: now,
        updatedAt: now,
      });
    }

    return buildDatabaseDetailInTx(tx, createdDb, {}, actor);
  });
}

export async function updateDatabase(
  db: Db,
  companyId: string,
  dbRef: string,
  input: UpdateRecordDatabaseInput,
  actor?: RecordServiceActor,
): Promise<RecordDatabaseDetail> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    await acquireCompanyDatabasePathLockInTx(tx, companyId);
    const prelim = await resolveDatabaseOrThrow(tx, companyId, dbRef, {
      includeArchived: input.archived === false,
    });
    const [existing] = await tx
      .select()
      .from(recordDatabases)
      .where(and(eq(recordDatabases.companyId, companyId), eq(recordDatabases.id, prelim.id)))
      .for("update")
      .limit(1);
    if (!existing || (existing.archivedAt !== null && input.archived !== false)) {
      throw notFound(`Record database "${dbRef}" not found`);
    }
    await assertDatabasePermission(tx, existing, actor, "manage_schema");

    const nextPath = input.path ?? existing.path;
    const willBeActive =
      input.archived === true ? false : input.archived === false ? true : existing.archivedAt === null;

    if (willBeActive && (input.path !== undefined || existing.archivedAt !== null)) {
      const existingActive = await tx
        .select({ id: recordDatabases.id, path: recordDatabases.path })
        .from(recordDatabases)
        .where(
          and(eq(recordDatabases.companyId, companyId), isNull(recordDatabases.archivedAt)),
        );
      const otherPaths = existingActive
        .filter((r) => r.id !== existing.id)
        .map((r) => r.path);
      const collision = findRecordDatabasePathCollision(otherPaths, nextPath);
      if (collision) {
        throw conflict(
          `Record database path "${nextPath}" collides with existing active path "${collision}"`,
          { code: "record_database_path_collision", path: nextPath, collidingPath: collision },
        );
      }
    }

    const activeCols = await tx
      .select()
      .from(recordColumns)
      .where(
        and(
          eq(recordColumns.companyId, companyId),
          eq(recordColumns.databaseId, existing.id),
          isNull(recordColumns.archivedAt),
        ),
      )
      .orderBy(asc(recordColumns.position), asc(recordColumns.createdAt));

    const naturalSpec = resolveNaturalKeySpec({
      activeColumns: activeCols,
      currentUseTitle: existing.useTitleInNaturalKey,
      currentColumnIds: existing.naturalKeyColumnIds ?? [],
      inputUseTitle: input.useTitleInNaturalKey,
      inputNaturalKeyColumns: input.naturalKeyColumns,
      inputNaturalKeyColumnIds: input.naturalKeyColumnIds,
    });

    const naturalKeyChanged =
      naturalSpec.useTitleInNaturalKey !== existing.useTitleInNaturalKey ||
      JSON.stringify(naturalSpec.naturalKeyColumnIds) !==
        JSON.stringify(existing.naturalKeyColumnIds ?? []);

    const now = new Date();
    let nextArchivedAt = existing.archivedAt;
    if (input.archived === true && existing.archivedAt === null) {
      nextArchivedAt = now;
    } else if (input.archived === false && existing.archivedAt !== null) {
      nextArchivedAt = null;
    }

    const [updatedDb] = await tx
      .update(recordDatabases)
      .set({
        path: nextPath,
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.singularName !== undefined ? { singularName: input.singularName } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.icon !== undefined ? { icon: input.icon } : {}),
        ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
        useTitleInNaturalKey: naturalSpec.useTitleInNaturalKey,
        naturalKeyColumnIds: naturalSpec.naturalKeyColumnIds,
        ...(input.accessMode !== undefined ? { accessMode: input.accessMode } : {}),
        archivedAt: nextArchivedAt,
        updatedAt: now,
      })
      .where(eq(recordDatabases.id, existing.id))
      .returning();

    if (
      existing.accessMode !== "restricted" &&
      input.accessMode === "restricted" &&
      actor?.actorType === "agent" &&
      actor.agentId
    ) {
      await tx
        .insert(recordDatabasePermissions)
        .values({
          companyId,
          databaseId: existing.id,
          principalType: "agent",
          principalId: actor.agentId,
          canRead: true,
          canCreate: true,
          canUpdate: true,
          canDelete: true,
          canManageSchema: true,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing();
    }

    if (naturalKeyChanged) {
      const activeRecords = await tx
        .select({
          id: records.id,
          title: records.title,
          values: records.values,
        })
        .from(records)
        .where(
          and(
            eq(records.companyId, companyId),
            eq(records.databaseId, existing.id),
            isNull(records.archivedAt),
          ),
        )
        .for("update");

      try {
        if (activeRecords.length > 0) {
          const valueRows = activeRecords.map((rec) => {
            const nextHash = computeRecordNaturalKeyHash({
              useTitleInNaturalKey: naturalSpec.useTitleInNaturalKey,
              naturalKeyColumnIds: naturalSpec.naturalKeyColumnIds,
              title: rec.title,
              values: rec.values ?? {},
              columns: activeCols,
            });
            return sql`(${rec.id}::uuid, ${nextHash}::text)`;
          });
          await tx.execute(
            sql`UPDATE ${records} AS r
                SET natural_key_hash = v.hash,
                    generation = r.generation + 1,
                    updated_at = ${now}
                FROM (VALUES ${sql.join(valueRows, sql`, `)}) AS v(id, hash)
                WHERE r.id = v.id`,
          );
        }
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw conflict(
            "Cannot update natural key: existing active records contain duplicate values for the new natural key",
            { code: "record_natural_key_conflict" },
          );
        }
        throw err;
      }
    }

    return buildDatabaseDetailInTx(tx, updatedDb!, {}, actor);
  });
}

export async function renameFolder(
  db: Db,
  companyId: string,
  input: RenameRecordDatabaseFolderInput,
  actor?: RecordServiceActor,
): Promise<RenameRecordDatabaseFolderResponse> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    await acquireCompanyDatabasePathLockInTx(tx, companyId);
    const allActive = await tx
      .select()
      .from(recordDatabases)
      .where(
        and(eq(recordDatabases.companyId, companyId), isNull(recordDatabases.archivedAt)),
      )
      .orderBy(asc(recordDatabases.path));

    const fromSlash = `${input.fromPrefix}/`;
    const moving = allActive.filter((d) => d.path.startsWith(fromSlash));
    if (moving.length === 0) {
      return {
        fromPrefix: input.fromPrefix,
        toPrefix: input.toPrefix,
        movedCount: 0,
        databases: [],
      };
    }

    for (const dbRow of moving) {
      await assertDatabasePermission(tx, dbRow, actor, "manage_schema");
    }

    const movingIds = new Set(moving.map((d) => d.id));
    const staticPaths = allActive.filter((d) => !movingIds.has(d.id)).map((d) => d.path);

    const plannedMoves: Array<{ row: RecordDatabaseRow; nextPath: string }> = [];
    const accumulatedPaths = [...staticPaths];

    for (const dbRow of moving) {
      const suffix = dbRow.path.slice(input.fromPrefix.length);
      let nextPath: string;
      try {
        nextPath = normalizeRecordDatabasePath(`${input.toPrefix}${suffix}`, {
          allowSubtreePrefix: false,
        }).path;
      } catch (err) {
        throw badRequest(
          err instanceof Error ? err.message : `Invalid renamed path for "${dbRow.path}"`,
        );
      }

      const collision = findRecordDatabasePathCollision(accumulatedPaths, nextPath);
      if (collision) {
        throw conflict(
          `Folder rename would cause "${nextPath}" to collide with "${collision}"`,
          {
            code: "record_database_path_collision",
            path: nextPath,
            collidingPath: collision,
          },
        );
      }
      accumulatedPaths.push(nextPath);
      plannedMoves.push({ row: dbRow, nextPath });
    }

    const now = new Date();
    const updatedRows: RecordDatabaseRow[] = [];
    for (const move of plannedMoves) {
      const [updated] = await tx
        .update(recordDatabases)
        .set({ path: move.nextPath, updatedAt: now })
        .where(eq(recordDatabases.id, move.row.id))
        .returning();
      updatedRows.push(updated!);
    }

    updatedRows.sort((a, b) => a.path.localeCompare(b.path));
    const databases = await hydrateDatabaseSummariesInTx(tx, companyId, updatedRows);

    return {
      fromPrefix: input.fromPrefix,
      toPrefix: input.toPrefix,
      movedCount: updatedRows.length,
      databases,
    };
  });
}

export async function addColumnToDatabase(
  db: Db,
  companyId: string,
  dbRef: string,
  input: CreateRecordColumnInput,
  actor?: RecordServiceActor,
): Promise<{
  column: RecordColumn;
  pairedColumn: RecordColumn | null;
  database: RecordDatabaseDetail;
}> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const sourceDatabase = await resolveDatabaseOrThrow(tx, companyId, dbRef);
    await assertDatabasePermission(tx, sourceDatabase, actor, "manage_schema");

    const { columnRow, pairedColumnRow } = await insertColumnInTx({
      tx,
      sourceDatabase,
      input,
      actor,
      bumpSourceSchemaVersion: true,
    });

    const refreshedSource = await resolveDatabaseOrThrow(tx, companyId, sourceDatabase.id);
    const enriched = await enrichColumnRows(
      tx,
      companyId,
      pairedColumnRow ? [columnRow, pairedColumnRow] : [columnRow],
    );
    const database = await buildDatabaseDetailInTx(tx, refreshedSource, {}, actor);

    return {
      column: enriched[0]!,
      pairedColumn: pairedColumnRow ? enriched[1]! : null,
      database,
    };
  });
}

export async function updateColumnOnDatabase(
  db: Db,
  companyId: string,
  dbRef: string,
  colRef: string,
  input: UpdateRecordColumnInput,
  actor?: RecordServiceActor,
): Promise<{
  column: RecordColumn;
  database: RecordDatabaseDetail;
}> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const sourceDatabase = await resolveDatabaseOrThrow(tx, companyId, dbRef);
    await assertDatabasePermission(tx, sourceDatabase, actor, "manage_schema");

    const updatedCol = await updateColumnInTx({
      tx,
      database: sourceDatabase,
      colRef,
      input,
      actor,
    });

    const refreshedSource = await resolveDatabaseOrThrow(tx, companyId, sourceDatabase.id);
    const [enrichedCol] = await enrichColumnRows(tx, companyId, [updatedCol]);
    const database = await buildDatabaseDetailInTx(tx, refreshedSource, {}, actor);

    return {
      column: enrichedCol!,
      database,
    };
  });
}
