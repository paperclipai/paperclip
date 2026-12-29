import { and, asc, eq, exists, inArray, isNull, max, or, sql } from "drizzle-orm";
import {
  recordColumns,
  recordDatabaseNamespaces,
  recordDatabasePermissions,
  recordDatabases,
  records,
  recordViews,
  type Db,
  type RecordColumnRow,
  type RecordDatabaseNamespaceRow,
  type RecordDatabasePermissionRow,
  type RecordDatabaseRow,
  type RecordViewRow,
} from "@paperclipai/db";
import {
  deriveRecordDatabaseFolders,
  matchesRecordDatabasePrefix,
  type ListRecordDatabasesQueryInput,
  type ListRecordDatabasesResponse,
  type RecordColumn,
  type RecordDatabase,
  type RecordPermissionAction,
} from "@paperclipai/shared";
import {
  computeHasStandardTrustReadersByDatabaseId,
  evaluateEffectivePermissions,
  mapDatabaseRow,
  mapViewRow,
  type DbOrTx,
  type RecordServiceActor,
} from "./common.js";
import { isLowTrustRecordActor } from "./trust-policy.js";
import { enrichColumnRows } from "./columns.js";
import { annotateFolderNodesWithNamespaceAccess } from "./namespaces.js";

type DatabaseCountRow = {
  databaseId: string;
  cnt: number;
  lastRecordAt: Date | null;
};

async function assembleDatabaseSummariesInTx(
  tx: DbOrTx,
  companyId: string,
  dbRows: readonly RecordDatabaseRow[],
  activeColRows: readonly RecordColumnRow[],
  viewRows: readonly RecordViewRow[],
  countRows: ReadonlyArray<DatabaseCountRow>,
  opts?: {
    effectivePermsByDbId?: ReadonlyMap<string, Record<RecordPermissionAction, boolean>>;
    preloadedTargetDbById?: ReadonlyMap<string, { path: string; name: string }>;
    preloadedColumnKeyById?: ReadonlyMap<string, string>;
  },
): Promise<RecordDatabase[]> {
  if (dbRows.length === 0) return [];

  const targetDbById = new Map(opts?.preloadedTargetDbById);
  for (const dbRow of dbRows) {
    targetDbById.set(dbRow.id, { path: dbRow.path, name: dbRow.name });
  }

  const enrichedCols = await enrichColumnRows(tx, companyId, activeColRows, {
    targetDbById,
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
  const lastRecordByDb = new Map<string, string>();
  for (const row of countRows) {
    countsByDb.set(row.databaseId, row.cnt);
    if (row.lastRecordAt) {
      lastRecordByDb.set(row.databaseId, new Date(row.lastRecordAt).toISOString());
    }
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
      lastRecordAt: lastRecordByDb.get(dbRow.id) ?? null,
      columnCount: cols.length,
      effectivePermissions: opts?.effectivePermsByDbId?.get(dbRow.id),
    });
  });
}

export async function hydrateDatabaseSummariesInTx(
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
        lastRecordAt: max(records.updatedAt),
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

function buildEligibleDatabaseConditions(
  db: Db,
  companyId: string,
  includeArchived: boolean,
  actor?: RecordServiceActor,
) {
  const conditions = [
    eq(recordDatabases.companyId, companyId),
    ...(includeArchived ? [] : [isNull(recordDatabases.archivedAt)]),
  ];

  const actorTeamIds = actor?.actorTeamIds ?? [];
  const isCompanyWidePrivilegedUser =
    !actor ||
    (actor.actorType === "user" &&
      (Boolean(actor.isLocalImplicit) || Boolean(actor.isInstanceAdmin)));

  if (isLowTrustRecordActor(actor)) {
    if (!actor?.agentId || actor.trustDeniedDetail) {
      conditions.push(sql`false`);
      return conditions;
    }
    const lowTrustOr = [
      exists(
        db
          .select({ id: recordDatabasePermissions.id })
          .from(recordDatabasePermissions)
          .where(
            and(
              eq(recordDatabasePermissions.companyId, companyId),
              eq(recordDatabasePermissions.databaseId, recordDatabases.id),
              eq(recordDatabasePermissions.principalType, "agent"),
              eq(recordDatabasePermissions.principalId, actor.agentId),
              eq(recordDatabasePermissions.canRead, true),
            ),
          ),
      ),
    ];
    if (actorTeamIds.length > 0) {
      lowTrustOr.push(inArray(recordDatabases.ownerTeamId, [...actorTeamIds]));
      lowTrustOr.push(
        exists(
          db
            .select({ id: recordDatabasePermissions.id })
            .from(recordDatabasePermissions)
            .where(
              and(
                eq(recordDatabasePermissions.companyId, companyId),
                eq(recordDatabasePermissions.databaseId, recordDatabases.id),
                eq(recordDatabasePermissions.principalType, "team"),
                inArray(recordDatabasePermissions.principalId, [...actorTeamIds]),
                eq(recordDatabasePermissions.canRead, true),
              ),
            ),
        ),
      );
    }
    conditions.push(or(...lowTrustOr)!);
    return conditions;
  }

  if (!isCompanyWidePrivilegedUser) {
    const restrictedReadableGrant = exists(
      db
        .select({ id: recordDatabasePermissions.id })
        .from(recordDatabasePermissions)
        .where(
          and(
            eq(recordDatabasePermissions.companyId, companyId),
            eq(recordDatabasePermissions.databaseId, recordDatabases.id),
            eq(recordDatabasePermissions.canRead, true),
          ),
        ),
    );
    const eligibleOr = [
      eq(recordDatabases.accessMode, "company_open"),
      restrictedReadableGrant,
      ...(actorTeamIds.length > 0 ? [inArray(recordDatabases.ownerTeamId, [...actorTeamIds])] : []),
      ...(actor.actorType === "user" && actor.userId
        ? [eq(recordDatabases.createdByUserId, actor.userId)]
        : []),
      ...(actor.actorType === "user" && actor.membershipRole === "owner"
        ? [isNull(recordDatabases.ownerTeamId)]
        : []),
    ];
    conditions.push(or(...eligibleOr)!);
  }

  return conditions;
}

export async function listDatabases(
  db: Db,
  companyId: string,
  query: ListRecordDatabasesQueryInput,
  actor?: RecordServiceActor,
): Promise<ListRecordDatabasesResponse> {
  const includeArchived = Boolean(query.includeArchived);
  const databaseConditions = [
    eq(recordDatabases.companyId, companyId),
    ...(includeArchived ? [] : [isNull(recordDatabases.archivedAt)]),
  ];
  const eligibleDatabaseConditions = buildEligibleDatabaseConditions(
    db,
    companyId,
    includeArchived,
    actor,
  );

  const searchTerm = query.search?.trim().toLowerCase();
  const hasFilter = Boolean(query.prefix || searchTerm);

  const databasesQuery = db
    .select()
    .from(recordDatabases)
    .where(and(...databaseConditions))
    .orderBy(asc(recordDatabases.path));

  const permissionsQuery = actor
    ? db
        .select({ perm: recordDatabasePermissions })
        .from(recordDatabasePermissions)
        .innerJoin(recordDatabases, eq(recordDatabasePermissions.databaseId, recordDatabases.id))
        .where(and(eq(recordDatabasePermissions.companyId, companyId), ...databaseConditions))
        .then((rows) => rows.map((r) => r.perm))
    : Promise.resolve<RecordDatabasePermissionRow[]>([]);

  const namespacesQuery = db
    .select()
    .from(recordDatabaseNamespaces)
    .where(eq(recordDatabaseNamespaces.companyId, companyId));

  let allRows: RecordDatabaseRow[];
  let permRows: RecordDatabasePermissionRow[];
  let namespaceRows: RecordDatabaseNamespaceRow[] = [];
  let preloadedActiveColRows: RecordColumnRow[] | null = null;
  let preloadedViewRows: RecordViewRow[] | null = null;
  let preloadedCountRows: Array<DatabaseCountRow> | null = null;

  if (hasFilter) {
    [allRows, permRows] = await Promise.all([databasesQuery, permissionsQuery]);
  } else {
    [
      allRows,
      permRows,
      namespaceRows,
      preloadedActiveColRows,
      preloadedViewRows,
      preloadedCountRows,
    ] = await Promise.all([
      databasesQuery,
      permissionsQuery,
      namespacesQuery,
      db
        .select({ col: recordColumns })
        .from(recordColumns)
        .innerJoin(recordDatabases, eq(recordColumns.databaseId, recordDatabases.id))
        .where(
          and(
            eq(recordColumns.companyId, companyId),
            isNull(recordColumns.archivedAt),
            ...eligibleDatabaseConditions,
          ),
        )
        .orderBy(asc(recordColumns.position), asc(recordColumns.createdAt))
        .then((rows) => rows.map((r) => r.col)),
      db
        .select({ view: recordViews })
        .from(recordViews)
        .innerJoin(recordDatabases, eq(recordViews.databaseId, recordDatabases.id))
        .where(and(eq(recordViews.companyId, companyId), ...eligibleDatabaseConditions))
        .orderBy(asc(recordViews.position), asc(recordViews.createdAt))
        .then((rows) => rows.map((r) => r.view)),
      db
        .select({
          databaseId: records.databaseId,
          cnt: sql<number>`count(*)::int`,
          lastRecordAt: max(records.updatedAt),
        })
        .from(records)
        .innerJoin(recordDatabases, eq(records.databaseId, recordDatabases.id))
        .where(
          and(
            eq(records.companyId, companyId),
            isNull(records.archivedAt),
            ...eligibleDatabaseConditions,
          ),
        )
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

  if (actor && isLowTrustRecordActor(actor) && readableRows.length > 0) {
    const hasStdReadersByDbId = await computeHasStandardTrustReadersByDatabaseId(
      db,
      companyId,
      readableRows,
      permByDbId,
    );
    for (const dbRow of readableRows) {
      effectivePermsByDbId.set(
        dbRow.id,
        evaluateEffectivePermissions(actor, dbRow, permByDbId.get(dbRow.id) ?? [], {
          hasStandardTrustReaders: hasStdReadersByDbId.get(dbRow.id) ?? true,
        }),
      );
    }
  }

  const prefixFilteredRows = query.prefix
    ? readableRows.filter((dbRow) => matchesRecordDatabasePrefix(dbRow.path, query.prefix!))
    : readableRows;

  const filteredRows = searchTerm
    ? prefixFilteredRows.filter((dbRow) => {
        const haystacks = [dbRow.path, dbRow.name, dbRow.singularName, dbRow.description];
        return haystacks.some(
          (val) => typeof val === "string" && val.toLowerCase().includes(searchTerm),
        );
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
    [databases, namespaceRows] = await Promise.all([
      hydrateDatabaseSummariesInTx(
        db,
        companyId,
        filteredRows,
        actor ? effectivePermsByDbId : undefined,
        preloadedTargetDbById,
      ),
      namespacesQuery,
    ]);
  }
  const folders = annotateFolderNodesWithNamespaceAccess(
    deriveRecordDatabaseFolders(databases),
    namespaceRows,
    databases,
    actor,
  );

  return { databases, folders };
}
