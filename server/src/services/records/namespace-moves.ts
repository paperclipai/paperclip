import { and, eq, sql } from "drizzle-orm";
import {
  recordDatabaseNamespacePermissions,
  recordDatabaseNamespaces,
  recordDatabasePermissions,
  recordDatabases,
  type RecordDatabaseNamespacePermissionRow,
  type RecordDatabaseNamespaceRow,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import { inTextArray, inUuidArray } from "../../database-id-filter.js";
import { forbidden } from "../../errors.js";
import {
  evaluateEffectivePermissions,
  loadDatabasePermissionRowsByDatabaseIds,
  type DbOrTx,
  type RecordServiceActor,
} from "./common.js";
import {
  getAncestorFolderPrefixes,
  PERMISSION_INSERT_BATCH_SIZE,
} from "./namespaces.js";

/**
 * Finds the nearest ancestor namespace policy ID for each database path
 * from a preloaded set of company namespaces.
 */
export function resolveNearestNamespacePolicyIdByDatabaseId(
  databases: ReadonlyArray<Pick<RecordDatabaseRow, "id" | "path">>,
  namespaces: readonly RecordDatabaseNamespaceRow[],
): Map<string, string | null> {
  const nsByPath = new Map(namespaces.map((ns) => [ns.path, ns]));
  const result = new Map<string, string | null>();
  for (const dbRow of databases) {
    let foundId: string | null = null;
    for (const prefix of getAncestorFolderPrefixes(dbRow.path)) {
      const ns = nsByPath.get(prefix);
      if (ns) {
        foundId = ns.id;
        break;
      }
    }
    result.set(dbRow.id, foundId);
  }
  return result;
}

/**
 * Verifies that `actor` holds `manage_schema` on any moving namespace policies
 * under `fromPrefix`, any existing destination namespace policy at or above
 * `toPrefix` (or colliding with a moved nested policy path), and—when moving
 * namespace policies—any existing active databases under `toPrefix/`.
 */
export async function assertFolderRenameNamespacePermissionsInTx(
  tx: DbOrTx,
  companyId: string,
  fromPrefix: string,
  toPrefix: string,
  staticActiveDbs: readonly RecordDatabaseRow[],
  actor: RecordServiceActor | undefined,
): Promise<RecordDatabaseNamespaceRow[]> {
  const allNamespaces = await tx
    .select()
    .from(recordDatabaseNamespaces)
    .where(eq(recordDatabaseNamespaces.companyId, companyId));

  if (
    !actor ||
    (actor.actorType === "user" && Boolean(actor.isLocalImplicit)) ||
    allNamespaces.length === 0
  ) {
    return allNamespaces;
  }

  const fromSlash = `${fromPrefix}/`;
  const toSlash = `${toPrefix}/`;
  const moving = allNamespaces.filter(
    (ns) => ns.path === fromPrefix || ns.path.startsWith(fromSlash),
  );
  const movingIds = new Set(moving.map((ns) => ns.id));
  const staticByPath = new Map(
    allNamespaces.filter((ns) => !movingIds.has(ns.id)).map((ns) => [ns.path, ns]),
  );

  const policiesToAuthorize = new Map<string, RecordDatabaseNamespaceRow>();
  const postMoveNsByPath = new Map<string, RecordDatabaseNamespaceRow>(staticByPath);
  for (const ns of moving) {
    policiesToAuthorize.set(ns.id, ns);
    const suffix = ns.path.slice(fromPrefix.length);
    const nextPath = `${toPrefix}${suffix}`;
    const collidingDest = staticByPath.get(nextPath);
    if (collidingDest) {
      policiesToAuthorize.set(collidingDest.id, collidingDest);
    } else {
      postMoveNsByPath.set(nextPath, ns);
    }
  }

  // Check nearest static destination namespace at `toPrefix` or its ancestors.
  for (const candidate of [toPrefix, ...getAncestorFolderPrefixes(toPrefix)]) {
    const destNs = staticByPath.get(candidate);
    if (destNs) {
      policiesToAuthorize.set(destNs.id, destNs);
      break;
    }
  }

  // When relocating namespace policies, require `manage_schema` ONLY on existing
  // static databases whose post-move nearest governing namespace policy would
  // actually be one of the relocated policies (excluding databases governed by
  // independent static/nested policies or outside every moved policy's subtree).
  const destSubtreeDbs =
    moving.length > 0
      ? staticActiveDbs.filter((d) => {
          if (!d.path.startsWith(toSlash)) return false;
          for (const ancestor of getAncestorFolderPrefixes(d.path)) {
            const governing = postMoveNsByPath.get(ancestor);
            if (governing) {
              return movingIds.has(governing.id);
            }
          }
          return false;
        })
      : [];

  if (policiesToAuthorize.size === 0 && destSubtreeDbs.length === 0) {
    return allNamespaces;
  }

  const policyIds = [...policiesToAuthorize.keys()];
  const [permRows, destDbPermsById] = await Promise.all([
    policyIds.length > 0
      ? tx
          .select()
          .from(recordDatabaseNamespacePermissions)
          .where(
            and(
              eq(recordDatabaseNamespacePermissions.companyId, companyId),
              inUuidArray(recordDatabaseNamespacePermissions.namespaceId, policyIds),
            ),
          )
      : Promise.resolve<RecordDatabaseNamespacePermissionRow[]>([]),
    destSubtreeDbs.length > 0
      ? loadDatabasePermissionRowsByDatabaseIds(
          tx,
          companyId,
          destSubtreeDbs.map((d) => d.id),
        )
      : Promise.resolve(new Map()),
  ]);
  const permsByNsId = new Map<string, RecordDatabaseNamespacePermissionRow[]>();
  for (const perm of permRows) {
    const list = permsByNsId.get(perm.namespaceId);
    if (list) list.push(perm);
    else permsByNsId.set(perm.namespaceId, [perm]);
  }

  for (const ns of policiesToAuthorize.values()) {
    const effective = evaluateEffectivePermissions(actor, ns, permsByNsId.get(ns.id) ?? [], {
      allowOrphanRecovery: false,
    });
    if (!effective.manage_schema) {
      throw forbidden(
        `Permission denied: missing "manage_schema" permission on namespace "${ns.path}"`,
        {
          code: "record_database_permission_denied",
          action: "manage_schema",
        },
      );
    }
  }

  for (const dbRow of destSubtreeDbs) {
    const effective = evaluateEffectivePermissions(
      actor,
      dbRow,
      destDbPermsById.get(dbRow.id) ?? [],
    );
    if (!effective.manage_schema) {
      throw forbidden(
        `Permission denied: missing "manage_schema" permission on record database "${dbRow.path}"`,
        {
          code: "record_database_permission_denied",
          databaseId: dbRow.id,
          action: "manage_schema",
        },
      );
    }
  }

  return allNamespaces;
}

export async function renameNamespacePoliciesInTx(
  tx: DbOrTx,
  companyId: string,
  fromPrefix: string,
  toPrefix: string,
  now: Date,
  preloadedNamespaces?: readonly RecordDatabaseNamespaceRow[],
): Promise<void> {
  const allNamespaces =
    preloadedNamespaces ??
    (await tx
      .select()
      .from(recordDatabaseNamespaces)
      .where(eq(recordDatabaseNamespaces.companyId, companyId)));

  const fromSlash = `${fromPrefix}/`;
  const moving = allNamespaces.filter(
    (ns) => ns.path === fromPrefix || ns.path.startsWith(fromSlash),
  );
  if (moving.length === 0) return;

  const movingIds = new Set(moving.map((ns) => ns.id));
  const staticPaths = new Set(
    allNamespaces.filter((ns) => !movingIds.has(ns.id)).map((ns) => ns.path),
  );

  const toDeleteIds: string[] = [];
  const toRename: Array<{ id: string; nextPath: string }> = [];
  for (const ns of moving) {
    const suffix = ns.path.slice(fromPrefix.length);
    const nextPath = `${toPrefix}${suffix}`;
    if (staticPaths.has(nextPath)) {
      // Destination folder already has its own explicit namespace policy; drop the moved duplicate.
      toDeleteIds.push(ns.id);
      continue;
    }
    toRename.push({ id: ns.id, nextPath });
    staticPaths.add(nextPath);
  }

  if (toDeleteIds.length > 0) {
    await tx
      .delete(recordDatabaseNamespaces)
      .where(
        and(
          eq(recordDatabaseNamespaces.companyId, companyId),
          inUuidArray(recordDatabaseNamespaces.id, toDeleteIds),
        ),
      );
  }

  if (toRename.length > 0) {
    const renameIds = toRename.map((item) => item.id);
    // Two-phase batched update avoids unique (company_id, path) collisions when
    // moving a namespace tree into a descendant prefix (e.g. `a` + `a/b` -> `a/b` + `a/b/b`).
    await tx
      .update(recordDatabaseNamespaces)
      .set({
        path: sql`'z-tmp-rename-' || ${recordDatabaseNamespaces.id}::text`,
        updatedAt: now,
      })
      .where(
        and(
          eq(recordDatabaseNamespaces.companyId, companyId),
          inUuidArray(recordDatabaseNamespaces.id, renameIds),
        ),
      );

    const caseWhenClauses = toRename.map(
      (item) =>
        sql`WHEN ${recordDatabaseNamespaces.id} = ${item.id}::uuid THEN ${item.nextPath}::text`,
    );
    await tx
      .update(recordDatabaseNamespaces)
      .set({
        path: sql`CASE ${sql.join(caseWhenClauses, sql` `)} ELSE ${recordDatabaseNamespaces.path} END`,
        updatedAt: now,
      })
      .where(
        and(
          eq(recordDatabaseNamespaces.companyId, companyId),
          inUuidArray(recordDatabaseNamespaces.id, renameIds),
        ),
      );
  }
}

/**
 * After renaming a folder prefix and moving any source namespace policies,
 * tightens moved `company_open` databases whose nearest ancestor namespace
 * policy at the destination is a DIFFERENT `restricted` policy.
 * Preserves per-database `company_open` overrides when the same namespace
 * policy simply moved with the folder.
 */
export async function tightenMovedDatabasesToDestinationNamespacesInTx(
  tx: DbOrTx,
  companyId: string,
  movedRows: RecordDatabaseRow[],
  sourcePolicyIdByDbId: ReadonlyMap<string, string | null>,
  actor: RecordServiceActor | undefined,
  now: Date,
): Promise<RecordDatabaseRow[]> {
  const openMoved = movedRows.filter((row) => row.accessMode === "company_open");
  if (openMoved.length === 0) return movedRows;

  const allAncestorPrefixes = new Set<string>();
  for (const row of openMoved) {
    for (const prefix of getAncestorFolderPrefixes(row.path)) {
      allAncestorPrefixes.add(prefix);
    }
  }
  if (allAncestorPrefixes.size === 0) return movedRows;

  const matchingNamespaces = await tx
    .select()
    .from(recordDatabaseNamespaces)
    .where(
      and(
        eq(recordDatabaseNamespaces.companyId, companyId),
        inTextArray(recordDatabaseNamespaces.path, [...allAncestorPrefixes]),
      ),
    );
  if (matchingNamespaces.length === 0) return movedRows;

  const nsByPath = new Map(matchingNamespaces.map((ns) => [ns.path, ns]));
  const tightenByDbId = new Map<string, RecordDatabaseNamespaceRow>();
  const neededNsIds = new Set<string>();
  for (const row of openMoved) {
    const sourcePolicyId = sourcePolicyIdByDbId.get(row.id) ?? null;
    for (const prefix of getAncestorFolderPrefixes(row.path)) {
      const found = nsByPath.get(prefix);
      if (found) {
        if (found.accessMode === "restricted" && found.id !== sourcePolicyId) {
          tightenByDbId.set(row.id, found);
          neededNsIds.add(found.id);
        }
        break;
      }
    }
  }
  if (tightenByDbId.size === 0) return movedRows;

  const tightenDbIds = [...tightenByDbId.keys()];
  const nsPermRows = await tx
    .select()
    .from(recordDatabaseNamespacePermissions)
    .where(
      and(
        eq(recordDatabaseNamespacePermissions.companyId, companyId),
        inUuidArray(recordDatabaseNamespacePermissions.namespaceId, [...neededNsIds]),
      ),
    );
  const permsByNsId = new Map<string, RecordDatabaseNamespacePermissionRow[]>();
  for (const perm of nsPermRows) {
    const list = permsByNsId.get(perm.namespaceId);
    if (list) list.push(perm);
    else permsByNsId.set(perm.namespaceId, [perm]);
  }

  await tx
    .update(recordDatabases)
    .set({ accessMode: "restricted", updatedAt: now })
    .where(
      and(
        eq(recordDatabases.companyId, companyId),
        inUuidArray(recordDatabases.id, tightenDbIds),
      ),
    );

  await tx
    .delete(recordDatabasePermissions)
    .where(
      and(
        eq(recordDatabasePermissions.companyId, companyId),
        inUuidArray(recordDatabasePermissions.databaseId, tightenDbIds),
      ),
    );

  const movedRowById = new Map(movedRows.map((row) => [row.id, row]));
  const dbGrantRows: Array<typeof recordDatabasePermissions.$inferInsert> = [];
  for (const [databaseId, nsRow] of tightenByDbId.entries()) {
    const movedRow = movedRowById.get(databaseId);
    const grants = permsByNsId.get(nsRow.id) ?? [];
    const seen = new Set<string>();
    for (const grant of grants) {
      seen.add(`${grant.principalType}:${grant.principalId}`);
      dbGrantRows.push({
        companyId,
        databaseId,
        principalType: grant.principalType,
        principalId: grant.principalId,
        canRead: grant.canRead,
        canCreate: grant.canCreate,
        canUpdate: grant.canUpdate,
        canDelete: grant.canDelete,
        canManageSchema: grant.canManageSchema,
        createdAt: now,
        updatedAt: now,
      });
    }
    if (actor?.actorType === "agent" && actor.agentId && !seen.has(`agent:${actor.agentId}`)) {
      dbGrantRows.push({
        companyId,
        databaseId,
        principalType: "agent",
        principalId: actor.agentId,
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canManageSchema: true,
        createdAt: now,
        updatedAt: now,
      });
    } else if (
      actor?.actorType === "user" &&
      actor.userId &&
      !actor.isLocalImplicit &&
      !seen.has(`user:${actor.userId}`) &&
      (!movedRow ||
        !evaluateEffectivePermissions(
          actor,
          {
            accessMode: "restricted",
            createdByUserId: movedRow.createdByUserId,
            ownerTeamId: movedRow.ownerTeamId,
          },
          grants,
        ).manage_schema)
    ) {
      dbGrantRows.push({
        companyId,
        databaseId,
        principalType: "user",
        principalId: actor.userId,
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canManageSchema: true,
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  for (let i = 0; i < dbGrantRows.length; i += PERMISSION_INSERT_BATCH_SIZE) {
    await tx
      .insert(recordDatabasePermissions)
      .values(dbGrantRows.slice(i, i + PERMISSION_INSERT_BATCH_SIZE))
      .onConflictDoNothing();
  }

  return movedRows.map((row) =>
    tightenByDbId.has(row.id)
      ? { ...row, accessMode: "restricted" as const, updatedAt: now }
      : row,
  );
}
