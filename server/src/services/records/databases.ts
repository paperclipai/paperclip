import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  recordColumns,
  recordDatabasePermissions,
  recordDatabases,
  records,
  recordViews,
  teams,
  type Db,
  type RecordColumnRow,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import {
  computeRecordNaturalKeyHash,
  deriveRecordDatabaseJsonSchema,
  findRecordDatabasePathCollision,
  matchesRecordDatabasePrefix,
  normalizeRecordDatabasePath,
  type CreateRecordColumnInput,
  type CreateRecordDatabaseInput,
  type GetRecordDatabaseQueryInput,
  type RecordColumn,
  type RecordDatabaseDetail,
  type RenameRecordDatabaseFolderInput,
  type RenameRecordDatabaseFolderResponse,
  type UpdateRecordColumnInput,
  type UpdateRecordDatabaseInput,
} from "@paperclipai/shared";
import { badRequest, conflict, forbidden, notFound, unprocessable } from "../../errors.js";
import { isUniqueViolation } from "../../db-errors.js";
import {
  hasStandardTrustAgentReaderOnDatabase,
  teamContainsStandardTrustAgents,
} from "../low-trust-privacy.js";
import {
  evaluateLowTrustRecordDatabasePermissions,
  isLowTrustRecordActor,
} from "./trust-policy.js";
import { resolveActorResponsibleUserIds } from "../authorization-read-scope.js";
import { teamService } from "../teams.js";
import {
  assertCanCreateRecordDatabase,
  assertDatabasePermission,
  evaluateEffectivePermissionsForActor,
  isUuid,
  loadDatabasePermissionRows,
  mapDatabaseRow,
  mapPermissionRow,
  mapViewRow,
  resolveInitialRecordViewSettings,
  toAuthorizationActorForRecords,
  type DbOrTx,
  type RecordServiceActor,
} from "./common.js";
import {
  enrichColumnRows,
  findDatabaseRowInTx,
  insertColumnInTx,
  updateColumnInTx,
} from "./columns.js";

import { hydrateDatabaseSummariesInTx, listDatabases } from "./databases-list.js";
import { findNearestNamespacePolicyInTx } from "./namespaces.js";
import {
  assertFolderRenameNamespacePermissionsInTx,
  renameNamespacePoliciesInTx,
  resolveNearestNamespacePolicyIdByDatabaseId,
  tightenMovedDatabasesToDestinationNamespacesInTx,
} from "./namespace-moves.js";

export { listDatabases };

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

export function assembleRecordDatabaseDetail(params: {
  databaseRow: RecordDatabaseRow;
  activeColRows: readonly RecordColumnRow[];
  enrichedActive: import("@paperclipai/shared").RecordColumn[];
  enrichedArchived?: import("@paperclipai/shared").RecordColumn[];
  viewRows: readonly (typeof recordViews.$inferSelect)[];
  recordCount: number;
  permRows: readonly (typeof recordDatabasePermissions.$inferSelect)[];
  effectivePermissions: Record<import("@paperclipai/shared").RecordPermissionAction, boolean>;
}): RecordDatabaseDetail {
  const {
    databaseRow,
    activeColRows,
    enrichedActive,
    enrichedArchived,
    viewRows,
    recordCount,
    permRows,
    effectivePermissions,
  } = params;
  const views = viewRows.map((row) => mapViewRow(row, activeColRows));
  const defaultViewId = views.find((v) => v.isDefault)?.id ?? views[0]?.id ?? null;
  const derivedJsonSchema = deriveRecordDatabaseJsonSchema(databaseRow, activeColRows);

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

export async function buildDatabaseDetailInTx(
  tx: DbOrTx,
  databaseRow: RecordDatabaseRow,
  opts?: {
    includeArchivedColumns?: boolean;
    preloadedPermissions?: {
      permRows: readonly (typeof recordDatabasePermissions.$inferSelect)[];
      effectivePermissions: Record<import("@paperclipai/shared").RecordPermissionAction, boolean>;
    };
  },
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
    opts?.preloadedPermissions
      ? Promise.resolve(opts.preloadedPermissions.permRows)
      : loadDatabasePermissionRows(tx, companyId, databaseRow.id),
  ]);

  const activeColRows = allColumnRows.filter((c) => c.archivedAt === null);
  const rowsToEnrich = opts?.includeArchivedColumns ? allColumnRows : activeColRows;
  const enrichedRows = await enrichColumnRows(tx, companyId, rowsToEnrich);
  const enrichedActive = opts?.includeArchivedColumns
    ? enrichedRows.filter((c) => c.archivedAt === null)
    : enrichedRows;
  const enrichedArchived = opts?.includeArchivedColumns
    ? enrichedRows.filter((c) => c.archivedAt !== null)
    : undefined;

  return assembleRecordDatabaseDetail({
    databaseRow,
    activeColRows,
    enrichedActive,
    enrichedArchived,
    viewRows,
    recordCount: countRows[0]?.cnt ?? 0,
    permRows,
    effectivePermissions:
      opts?.preloadedPermissions?.effectivePermissions ??
      (await evaluateEffectivePermissionsForActor(tx, actor, databaseRow, permRows)),
  });
}

export async function getDatabase(
  db: Db,
  companyId: string,
  dbRef: string,
  query?: Partial<GetRecordDatabaseQueryInput>,
  actor?: RecordServiceActor,
): Promise<RecordDatabaseDetail> {
  const databaseRow = await resolveDatabaseOrThrow(db, companyId, dbRef);
  const permRows = await loadDatabasePermissionRows(db, companyId, databaseRow.id);
  const effectivePermissions = await assertDatabasePermission(
    db,
    databaseRow,
    actor,
    "read",
    permRows,
  );
  return buildDatabaseDetailInTx(
    db,
    databaseRow,
    {
      includeArchivedColumns: query?.includeArchivedColumns ?? false,
      preloadedPermissions: { permRows, effectivePermissions },
    },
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

    const lowTrustCreator = isLowTrustRecordActor(actor);
    if (lowTrustCreator && input.accessMode === "company_open") {
      throw forbidden("Low-trust agents can only create restricted record databases", {
        code: "record_database_permission_denied",
        action: "create",
      });
    }

    let resolvedAccessMode = input.accessMode;
    const ownerTeamId = input.ownerTeamId ?? null;
    let ownerTeamDefaultVisibility: string | null = null;
    if (ownerTeamId) {
      const [ownerTeam] = await tx
        .select({ id: teams.id, defaultResourceVisibility: teams.defaultResourceVisibility })
        .from(teams)
        .where(
          and(
            eq(teams.companyId, companyId),
            eq(teams.id, ownerTeamId),
            isNull(teams.archivedAt),
          ),
        )
        .limit(1);
      if (!ownerTeam) {
        throw unprocessable("Owner team must be an active team in this company");
      }
      if (actor) {
        await teamService(tx as unknown as Db).assertTeamGrantAllowed({
          companyId,
          teamId: ownerTeamId,
          actor: toAuthorizationActorForRecords(actor, companyId),
          target: { resourceType: "record_database", via: "owner_team" },
        });
      }
      if (lowTrustCreator && (await teamContainsStandardTrustAgents(tx, companyId, [ownerTeamId]))) {
        throw forbidden(
          "Low-trust agents cannot create a record database owned by a team with standard-trust agents",
          {
            code: "low_trust_mixed_trust_db_write_blocked",
            action: "create",
          },
        );
      }
      ownerTeamDefaultVisibility = ownerTeam.defaultResourceVisibility;
    }

    // Resolve nearest ancestor namespace policy before falling back to team defaults,
    // so creating a team-owned database inside a private namespace without an explicit
    // accessMode override inherits the namespace's privacy policy and grants.
    let inheritedNamespacePolicy =
      resolvedAccessMode === undefined || lowTrustCreator
        ? await findNearestNamespacePolicyInTx(tx, companyId, input.path)
        : null;
    if (lowTrustCreator) {
      if (inheritedNamespacePolicy?.namespace.accessMode === "restricted") {
        const nsHasStandardReaders = await hasStandardTrustAgentReaderOnDatabase(
          tx,
          companyId,
          { accessMode: "restricted", ownerTeamId },
          inheritedNamespacePolicy.permissions,
        );
        if (nsHasStandardReaders) {
          throw forbidden(
            `Low-trust agents cannot create a record database inside namespace "${inheritedNamespacePolicy.namespace.path}" while it is readable by standard-trust agents`,
            {
              code: "low_trust_mixed_trust_db_write_blocked",
              action: "create",
            },
          );
        }
        const nsPerms = evaluateLowTrustRecordDatabasePermissions(
          actor!,
          inheritedNamespacePolicy.permissions,
          {
            accessMode: "restricted",
            ownerTeamId,
            hasStandardTrustReaders: false,
          },
        );
        if (!nsPerms.manage_schema) {
          throw forbidden(
            `Permission denied: missing "manage_schema" permission on restricted namespace "${inheritedNamespacePolicy.namespace.path}"`,
            {
              code: "record_database_permission_denied",
              action: "create",
            },
          );
        }
      } else {
        inheritedNamespacePolicy = null;
      }
      resolvedAccessMode = "restricted";
    } else {
      if (resolvedAccessMode === undefined && inheritedNamespacePolicy) {
        resolvedAccessMode = inheritedNamespacePolicy.namespace.accessMode;
      }
      if (resolvedAccessMode === undefined && ownerTeamDefaultVisibility !== null) {
        resolvedAccessMode =
          ownerTeamDefaultVisibility === "team_private" ? "restricted" : "company_open";
      }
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
          accessMode: resolvedAccessMode ?? "company_open",
          ownerTeamId,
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

    if (inheritedNamespacePolicy && inheritedNamespacePolicy.permissions.length > 0) {
      await tx
        .insert(recordDatabasePermissions)
        .values(
          inheritedNamespacePolicy.permissions.map((perm) => ({
            companyId,
            databaseId: createdDb.id,
            principalType: perm.principalType,
            principalId: perm.principalId,
            canRead: perm.canRead,
            canCreate: perm.canCreate,
            canUpdate: perm.canUpdate,
            canDelete: perm.canDelete,
            canManageSchema: perm.canManageSchema,
            createdAt: now,
            updatedAt: now,
          })),
        )
        .onConflictDoNothing();
    }

    if (
      createdDb.accessMode === "restricted" &&
      actor?.actorType === "agent" &&
      actor.agentId
    ) {
      const responsibleUserIds = resolveActorResponsibleUserIds(
        toAuthorizationActorForRecords(actor, companyId),
      );
      const creatorGrants: Array<typeof recordDatabasePermissions.$inferInsert> = [
        {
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
        },
        ...responsibleUserIds.map((userId) => ({
          companyId,
          databaseId: createdDb.id,
          principalType: "user" as const,
          principalId: userId,
          canRead: true,
          canCreate: true,
          canUpdate: true,
          canDelete: true,
          canManageSchema: true,
          createdAt: now,
          updatedAt: now,
        })),
      ];
      await tx
        .insert(recordDatabasePermissions)
        .values(creatorGrants)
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
        settings: resolveInitialRecordViewSettings({
          layout: "board",
          columns: createdColumns,
        }),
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
    if (isLowTrustRecordActor(actor) && input.accessMode === "company_open") {
      throw forbidden(
        "Low-trust agents cannot open a record database to company-wide access",
        {
          code: "low_trust_mixed_trust_db_write_blocked",
          databaseId: existing.id,
          databasePath: existing.path,
          action: "manage_schema",
        },
      );
    }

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

    if (input.ownerTeamId !== undefined && input.ownerTeamId !== null) {
      const [ownerTeam] = await tx
        .select({ id: teams.id })
        .from(teams)
        .where(
          and(
            eq(teams.companyId, companyId),
            eq(teams.id, input.ownerTeamId),
            isNull(teams.archivedAt),
          ),
        )
        .limit(1);
      if (!ownerTeam) {
        throw unprocessable("Owner team must be an active team in this company");
      }
      if (actor && input.ownerTeamId !== (existing.ownerTeamId ?? null)) {
        await teamService(tx as unknown as Db).assertTeamGrantAllowed({
          companyId,
          teamId: input.ownerTeamId,
          actor: toAuthorizationActorForRecords(actor, companyId),
          target: { resourceType: "record_database", resourceId: existing.id, via: "owner_team" },
        });
        if (
          isLowTrustRecordActor(actor) &&
          (await teamContainsStandardTrustAgents(tx, companyId, [input.ownerTeamId]))
        ) {
          throw forbidden(
            "Low-trust agents cannot assign a record database to a team with standard-trust agents",
            {
              code: "low_trust_mixed_trust_db_write_blocked",
              databaseId: existing.id,
              databasePath: existing.path,
              action: "manage_schema",
            },
          );
        }
      }
    }

    // If moving an open database into a private namespace (or restoring an archived
    // open database into a private namespace) without an explicit accessMode override,
    // tighten it to match the target namespace policy.
    const isRestoring = existing.archivedAt !== null && input.archived === false;
    const targetNamespacePolicy =
      (nextPath !== existing.path || isRestoring) &&
      input.accessMode === undefined &&
      existing.accessMode === "company_open"
        ? await findNearestNamespacePolicyInTx(tx, companyId, nextPath)
        : null;
    const tightenToNamespacePolicy =
      targetNamespacePolicy?.namespace.accessMode === "restricted"
        ? targetNamespacePolicy
        : null;
    const effectiveNextAccessMode =
      input.accessMode ?? (tightenToNamespacePolicy ? "restricted" : undefined);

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
        ...(effectiveNextAccessMode !== undefined ? { accessMode: effectiveNextAccessMode } : {}),
        ...(input.ownerTeamId !== undefined ? { ownerTeamId: input.ownerTeamId } : {}),
        archivedAt: nextArchivedAt,
        updatedAt: now,
      })
      .where(eq(recordDatabases.id, existing.id))
      .returning();

    if (tightenToNamespacePolicy) {
      await tx
        .delete(recordDatabasePermissions)
        .where(
          and(
            eq(recordDatabasePermissions.companyId, companyId),
            eq(recordDatabasePermissions.databaseId, existing.id),
          ),
        );
      if (tightenToNamespacePolicy.permissions.length > 0) {
        await tx
          .insert(recordDatabasePermissions)
          .values(
            tightenToNamespacePolicy.permissions.map((perm) => ({
              companyId,
              databaseId: existing.id,
              principalType: perm.principalType,
              principalId: perm.principalId,
              canRead: perm.canRead,
              canCreate: perm.canCreate,
              canUpdate: perm.canUpdate,
              canDelete: perm.canDelete,
              canManageSchema: perm.canManageSchema,
              createdAt: now,
              updatedAt: now,
            })),
          )
          .onConflictDoNothing();
      }
    }

    if (
      existing.accessMode !== "restricted" &&
      effectiveNextAccessMode === "restricted" &&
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
  if (isLowTrustRecordActor(actor)) {
    throw forbidden("Permission denied: low-trust agents cannot rename record database folders", {
      code: "record_database_permission_denied",
      action: "manage_schema",
    });
  }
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
    const staticDbs = allActive.filter((d) => !movingIds.has(d.id));
    const existingNamespaces = await assertFolderRenameNamespacePermissionsInTx(
      tx,
      companyId,
      input.fromPrefix,
      input.toPrefix,
      staticDbs,
      actor,
    );
    const sourcePolicyIdByDbId = resolveNearestNamespacePolicyIdByDatabaseId(
      moving,
      existingNamespaces,
    );

    const staticPaths = staticDbs.map((d) => d.path);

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

    await renameNamespacePoliciesInTx(
      tx,
      companyId,
      input.fromPrefix,
      input.toPrefix,
      now,
      existingNamespaces,
    );
    const tightenedRows = await tightenMovedDatabasesToDestinationNamespacesInTx(
      tx,
      companyId,
      updatedRows,
      sourcePolicyIdByDbId,
      actor,
      now,
    );

    tightenedRows.sort((a, b) => a.path.localeCompare(b.path));
    const databases = await hydrateDatabaseSummariesInTx(tx, companyId, tightenedRows);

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
