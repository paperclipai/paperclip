import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  recordDatabaseNamespacePermissions,
  recordDatabaseNamespaces,
  recordDatabasePermissions,
  recordDatabases,
  teams,
  type Db,
  type RecordDatabaseNamespacePermissionRow,
  type RecordDatabaseNamespaceRow,
  type RecordDatabasePermissionRow,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import type {
  PutRecordDatabaseFolderPermissionsInput,
  RecordDatabaseAccessMode,
  RecordDatabaseFolderNode,
  RecordDatabaseFolderPermissionsResponse,
  RecordDatabaseLowTrustWriteLockWarning,
  RecordDatabaseNamespacePermission,
  RecordPermissionAction,
} from "@paperclipai/shared";
import { badRequest, forbidden, notFound, unprocessable } from "../../errors.js";
import { teamService } from "../teams.js";
import {
  assertCanCreateRecordDatabase,
  assertDatabasePermission,
  computeLowTrustWriteLockWarning,
  evaluateEffectivePermissions,
  evaluateEffectivePermissionsForActor,
  loadDatabasePermissionRowsByDatabaseIds,
  toAuthorizationActorForRecords,
  type DbOrTx,
  type EvaluableRecordDatabasePermission,
  type RecordServiceActor,
} from "./common.js";
import { isLowTrustRecordActor } from "./trust-policy.js";

export interface ResolvedNamespacePolicy {
  namespace: RecordDatabaseNamespaceRow;
  permissions: RecordDatabaseNamespacePermissionRow[];
}

/**
 * Returns ancestor folder prefixes for a database or folder path, ordered
 * nearest-ancestor first.
 * E.g. `"f500/exec/deals"` -> `["f500/exec", "f500"]`; `"deals"` -> `[]`.
 */
export function getAncestorFolderPrefixes(path: string): string[] {
  const segments = path.split("/").filter(Boolean);
  if (segments.length <= 1) return [];
  const prefixes: string[] = [];
  for (let i = segments.length - 1; i >= 1; i -= 1) {
    prefixes.push(segments.slice(0, i).join("/"));
  }
  return prefixes;
}

export function mapNamespacePermissionRow(
  row: RecordDatabaseNamespacePermissionRow,
): RecordDatabaseNamespacePermission {
  return {
    id: row.id,
    companyId: row.companyId,
    namespaceId: row.namespaceId,
    principalType: row.principalType,
    principalId: row.principalId,
    canRead: row.canRead,
    canCreate: row.canCreate,
    canUpdate: row.canUpdate,
    canDelete: row.canDelete,
    canManageSchema: row.canManageSchema,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function findNearestNamespacePolicyInTx(
  tx: DbOrTx,
  companyId: string,
  targetPath: string,
): Promise<ResolvedNamespacePolicy | null> {
  const ancestorPrefixes = getAncestorFolderPrefixes(targetPath);
  if (ancestorPrefixes.length === 0) return null;

  const matchingNamespaces = await tx
    .select()
    .from(recordDatabaseNamespaces)
    .where(
      and(
        eq(recordDatabaseNamespaces.companyId, companyId),
        inArray(recordDatabaseNamespaces.path, ancestorPrefixes),
      ),
    );
  if (matchingNamespaces.length === 0) return null;

  const byPath = new Map(matchingNamespaces.map((row) => [row.path, row]));
  let nearest: RecordDatabaseNamespaceRow | undefined;
  for (const prefix of ancestorPrefixes) {
    const found = byPath.get(prefix);
    if (found) {
      nearest = found;
      break;
    }
  }
  if (!nearest) return null;

  const permissions = await tx
    .select()
    .from(recordDatabaseNamespacePermissions)
    .where(
      and(
        eq(recordDatabaseNamespacePermissions.companyId, companyId),
        eq(recordDatabaseNamespacePermissions.namespaceId, nearest.id),
      ),
    )
    .orderBy(
      asc(recordDatabaseNamespacePermissions.principalType),
      asc(recordDatabaseNamespacePermissions.principalId),
    );

  return { namespace: nearest, permissions };
}

export async function renameNamespacePoliciesInTx(
  tx: DbOrTx,
  companyId: string,
  fromPrefix: string,
  toPrefix: string,
  now: Date,
): Promise<void> {
  const allNamespaces = await tx
    .select()
    .from(recordDatabaseNamespaces)
    .where(eq(recordDatabaseNamespaces.companyId, companyId));

  const fromSlash = `${fromPrefix}/`;
  const moving = allNamespaces.filter(
    (ns) => ns.path === fromPrefix || ns.path.startsWith(fromSlash),
  );
  if (moving.length === 0) return;

  const movingIds = new Set(moving.map((ns) => ns.id));
  const staticPaths = new Set(
    allNamespaces.filter((ns) => !movingIds.has(ns.id)).map((ns) => ns.path),
  );

  for (const ns of moving) {
    const suffix = ns.path.slice(fromPrefix.length);
    const nextPath = `${toPrefix}${suffix}`;
    if (staticPaths.has(nextPath)) {
      // Destination folder already has its own explicit namespace policy; drop the moved duplicate.
      await tx
        .delete(recordDatabaseNamespaces)
        .where(eq(recordDatabaseNamespaces.id, ns.id));
      continue;
    }
    await tx
      .update(recordDatabaseNamespaces)
      .set({ path: nextPath, updatedAt: now })
      .where(eq(recordDatabaseNamespaces.id, ns.id));
    staticPaths.add(nextPath);
  }
}

function findManagedDatabasesForNamespace(
  prefix: string,
  allActiveDbs: readonly RecordDatabaseRow[],
  allNamespaces: readonly RecordDatabaseNamespaceRow[],
): RecordDatabaseRow[] {
  const prefixSlash = `${prefix}/`;
  const nestedPolicyPrefixes = allNamespaces
    .filter((ns) => ns.path.startsWith(prefixSlash))
    .map((ns) => `${ns.path}/`);

  return allActiveDbs.filter(
    (dbRow) =>
      dbRow.path.startsWith(prefixSlash) &&
      !nestedPolicyPrefixes.some((nestedSlash) => dbRow.path.startsWith(nestedSlash)),
  );
}

function canonicalizePermissionRows(
  rows: ReadonlyArray<EvaluableRecordDatabasePermission>,
): string {
  return rows
    .map(
      (r) =>
        `${r.principalType}:${r.principalId.trim()}:${r.canRead ? 1 : 0}:${r.canCreate ? 1 : 0}:${r.canUpdate ? 1 : 0}:${r.canDelete ? 1 : 0}:${r.canManageSchema ? 1 : 0}`,
    )
    .sort()
    .join("|");
}

function countCustomDatabases(
  managedDbs: readonly RecordDatabaseRow[],
  permsByDbId: ReadonlyMap<string, readonly RecordDatabasePermissionRow[]>,
  policyAccessMode: RecordDatabaseAccessMode,
  policyPerms: readonly EvaluableRecordDatabasePermission[],
): number {
  const policySig = canonicalizePermissionRows(policyPerms);
  let customCount = 0;
  for (const dbRow of managedDbs) {
    if (dbRow.accessMode !== policyAccessMode) {
      customCount += 1;
      continue;
    }
    const dbSig = canonicalizePermissionRows(permsByDbId.get(dbRow.id) ?? []);
    if (dbSig !== policySig) {
      customCount += 1;
    }
  }
  return customCount;
}

async function aggregateLowTrustWriteLockWarning(
  tx: DbOrTx,
  managedDbs: readonly Pick<RecordDatabaseRow, "id" | "companyId" | "accessMode">[],
  permsByDbId: ReadonlyMap<string, readonly EvaluableRecordDatabasePermission[]>,
): Promise<RecordDatabaseLowTrustWriteLockWarning> {
  if (managedDbs.length === 0) {
    return {
      affectedLowTrustAgentIds: [],
      affectedLowTrustAgentNames: [],
      blockedByStandardTrustReaders: false,
    };
  }
  const warnings = await Promise.all(
    managedDbs.map((dbRow) =>
      computeLowTrustWriteLockWarning(tx, dbRow, permsByDbId.get(dbRow.id) ?? []),
    ),
  );
  const idToName = new Map<string, string>();
  let blockedByStandardTrustReaders = false;
  for (const warning of warnings) {
    if (warning.blockedByStandardTrustReaders) {
      blockedByStandardTrustReaders = true;
    }
    warning.affectedLowTrustAgentIds.forEach((id, idx) => {
      if (!idToName.has(id)) {
        idToName.set(id, warning.affectedLowTrustAgentNames[idx] ?? id);
      }
    });
  }
  const affectedLowTrustAgentIds = [...idToName.keys()];
  const affectedLowTrustAgentNames = affectedLowTrustAgentIds.map(
    (id) => idToName.get(id) ?? id,
  );
  return {
    affectedLowTrustAgentIds,
    affectedLowTrustAgentNames,
    blockedByStandardTrustReaders,
  };
}

export async function getFolderPermissions(
  db: Db,
  companyId: string,
  prefix: string,
  actor?: RecordServiceActor,
): Promise<RecordDatabaseFolderPermissionsResponse> {
  const prefixSlash = `${prefix}/`;
  const [allActiveDbs, allNamespaces] = await Promise.all([
    db
      .select()
      .from(recordDatabases)
      .where(
        and(eq(recordDatabases.companyId, companyId), isNull(recordDatabases.archivedAt)),
      )
      .orderBy(asc(recordDatabases.path)),
    db
      .select()
      .from(recordDatabaseNamespaces)
      .where(eq(recordDatabaseNamespaces.companyId, companyId)),
  ]);

  const subtreeDbs = allActiveDbs.filter((d) => d.path.startsWith(prefixSlash));
  const nsByPath = new Map(allNamespaces.map((ns) => [ns.path, ns]));
  const explicitNs = nsByPath.get(prefix) ?? null;

  if (subtreeDbs.length === 0 && !explicitNs) {
    throw notFound(`Record database namespace "${prefix}" not found`);
  }

  let effectiveNs: RecordDatabaseNamespaceRow | null = explicitNs;
  if (!effectiveNs) {
    for (const ancestor of getAncestorFolderPrefixes(prefix)) {
      const found = nsByPath.get(ancestor);
      if (found) {
        effectiveNs = found;
        break;
      }
    }
  }

  const [permsByDbId, nsPermRows] = await Promise.all([
    loadDatabasePermissionRowsByDatabaseIds(
      db,
      companyId,
      subtreeDbs.map((d) => d.id),
    ),
    effectiveNs
      ? db
          .select()
          .from(recordDatabaseNamespacePermissions)
          .where(
            and(
              eq(recordDatabaseNamespacePermissions.companyId, companyId),
              eq(recordDatabaseNamespacePermissions.namespaceId, effectiveNs.id),
            ),
          )
          .orderBy(
            asc(recordDatabaseNamespacePermissions.principalType),
            asc(recordDatabaseNamespacePermissions.principalId),
          )
      : Promise.resolve<RecordDatabaseNamespacePermissionRow[]>([]),
  ]);

  const effectivePermsByDbId = new Map<string, Record<RecordPermissionAction, boolean>>();
  if (actor && subtreeDbs.length > 0) {
    const evals = await Promise.all(
      subtreeDbs.map(async (dbRow) => ({
        id: dbRow.id,
        perms: await evaluateEffectivePermissionsForActor(
          db,
          actor,
          dbRow,
          permsByDbId.get(dbRow.id) ?? [],
        ),
      })),
    );
    for (const item of evals) {
      effectivePermsByDbId.set(item.id, item.perms);
    }
  }

  const isPrivilegedUser =
    !actor ||
    (actor.actorType === "user" &&
      (Boolean(actor.isLocalImplicit) ||
        Boolean(actor.isInstanceAdmin) ||
        actor.membershipRole === "owner" ||
        Boolean(actor.userId && explicitNs?.createdByUserId === actor.userId)));

  const hasReadableSubtreeDb =
    !actor || subtreeDbs.some((d) => effectivePermsByDbId.get(d.id)?.read === true);
  if (subtreeDbs.length > 0 && !hasReadableSubtreeDb && !isPrivilegedUser) {
    throw forbidden(`Permission denied: missing "read" permission on namespace "${prefix}"`, {
      code: "record_database_permission_denied",
      action: "read",
    });
  }

  const managedDbs = findManagedDatabasesForNamespace(prefix, subtreeDbs, allNamespaces);
  const canManage =
    !isLowTrustRecordActor(actor) &&
    !(
      actor?.actorType === "user" &&
      actor.membershipRole === "viewer" &&
      !actor.isInstanceAdmin &&
      !actor.isLocalImplicit
    ) &&
    (!actor ||
      (managedDbs.length > 0
        ? managedDbs.every((d) => effectivePermsByDbId.get(d.id)?.manage_schema === true)
        : isPrivilegedUser));

  const accessMode: RecordDatabaseAccessMode = effectiveNs?.accessMode ?? "company_open";
  const customDatabaseCount = countCustomDatabases(
    managedDbs,
    permsByDbId,
    accessMode,
    nsPermRows,
  );
  const lowTrustWriteLockWarning = await aggregateLowTrustWriteLockWarning(
    db,
    managedDbs,
    permsByDbId,
  );

  return {
    prefix,
    namespaceId: explicitNs?.id ?? null,
    accessMode,
    ownerTeamId: effectiveNs?.ownerTeamId ?? null,
    createdByUserId: explicitNs?.createdByUserId ?? null,
    permissions: nsPermRows.map(mapNamespacePermissionRow),
    canManage,
    managedDatabaseCount: managedDbs.length,
    customDatabaseCount,
    lowTrustWriteLockWarning,
  };
}

export async function putFolderPermissions(
  db: Db,
  companyId: string,
  input: PutRecordDatabaseFolderPermissionsInput,
  actor?: RecordServiceActor,
): Promise<RecordDatabaseFolderPermissionsResponse> {
  if (isLowTrustRecordActor(actor)) {
    throw forbidden(
      "Permission denied: low-trust agents cannot manage record database namespace access",
      {
        code: "record_database_permission_denied",
        action: "manage_schema",
      },
    );
  }
  assertCanCreateRecordDatabase(actor);

  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('record_db_paths'), hashtext(${companyId}))`,
    );

    const seenPrincipals = new Set<string>();
    const teamGrantIds: string[] = [];
    for (const grant of input.permissions) {
      const principalId = grant.principalId.trim();
      const key = `${grant.principalType}:${principalId}`;
      if (seenPrincipals.has(key)) {
        throw badRequest(
          `Duplicate permission grant for ${grant.principalType} "${grant.principalId}"`,
        );
      }
      seenPrincipals.add(key);
      if (grant.principalType === "team") {
        teamGrantIds.push(principalId);
      }
    }

    if (teamGrantIds.length > 0) {
      const activeTeams = await tx
        .select({ id: teams.id })
        .from(teams)
        .where(
          and(
            eq(teams.companyId, companyId),
            inArray(teams.id, teamGrantIds),
            isNull(teams.archivedAt),
          ),
        );
      const activeTeamIdSet = new Set(activeTeams.map((row) => row.id));
      for (const teamId of teamGrantIds) {
        if (!activeTeamIdSet.has(teamId)) {
          throw unprocessable(`Active team "${teamId}" not found in this company`);
        }
      }
      if (actor) {
        await teamService(tx as unknown as Db).assertTeamGrantsAllowed({
          companyId,
          teamIds: teamGrantIds,
          actor: toAuthorizationActorForRecords(actor, companyId),
          target: { resourceType: "record_database" },
        });
      }
    }

    const prefixSlash = `${input.prefix}/`;
    const [allActiveDbs, allNamespaces] = await Promise.all([
      tx
        .select()
        .from(recordDatabases)
        .where(
          and(eq(recordDatabases.companyId, companyId), isNull(recordDatabases.archivedAt)),
        )
        .orderBy(asc(recordDatabases.path))
        .for("update"),
      tx
        .select()
        .from(recordDatabaseNamespaces)
        .where(eq(recordDatabaseNamespaces.companyId, companyId)),
    ]);

    const subtreeDbs = allActiveDbs.filter((d) => d.path.startsWith(prefixSlash));
    const managedDbs = findManagedDatabasesForNamespace(input.prefix, subtreeDbs, allNamespaces);

    for (const dbRow of managedDbs) {
      await assertDatabasePermission(tx, dbRow, actor, "manage_schema");
    }

    const existingNs = allNamespaces.find((ns) => ns.path === input.prefix) ?? null;
    const prevAccessMode: RecordDatabaseAccessMode = existingNs?.accessMode ?? "company_open";
    const nextAccessMode: RecordDatabaseAccessMode = input.accessMode ?? prevAccessMode;
    const now = new Date();

    let savedNs: RecordDatabaseNamespaceRow;
    if (existingNs) {
      const [updated] = await tx
        .update(recordDatabaseNamespaces)
        .set({
          accessMode: nextAccessMode,
          updatedAt: now,
        })
        .where(eq(recordDatabaseNamespaces.id, existingNs.id))
        .returning();
      savedNs = updated!;
    } else {
      const [inserted] = await tx
        .insert(recordDatabaseNamespaces)
        .values({
          companyId,
          path: input.prefix,
          accessMode: nextAccessMode,
          ownerTeamId: null,
          createdByUserId: actor?.userId ?? null,
          createdByAgentId: actor?.agentId ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      savedNs = inserted!;
    }

    await tx
      .delete(recordDatabaseNamespacePermissions)
      .where(
        and(
          eq(recordDatabaseNamespacePermissions.companyId, companyId),
          eq(recordDatabaseNamespacePermissions.namespaceId, savedNs.id),
        ),
      );

    const grantsToInsert = [...input.permissions];
    if (
      prevAccessMode !== "restricted" &&
      nextAccessMode === "restricted" &&
      actor?.actorType === "agent" &&
      actor.agentId &&
      !seenPrincipals.has(`agent:${actor.agentId}`)
    ) {
      grantsToInsert.push({
        principalType: "agent",
        principalId: actor.agentId,
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canManageSchema: true,
      });
    }

    let insertedNsPerms: RecordDatabaseNamespacePermissionRow[] = [];
    if (grantsToInsert.length > 0) {
      insertedNsPerms = await tx
        .insert(recordDatabaseNamespacePermissions)
        .values(
          grantsToInsert.map((grant) => ({
            companyId,
            namespaceId: savedNs.id,
            principalType: grant.principalType,
            principalId: grant.principalId.trim(),
            canRead: grant.canRead ?? true,
            canCreate: grant.canCreate ?? true,
            canUpdate: grant.canUpdate ?? true,
            canDelete: grant.canDelete ?? true,
            canManageSchema: grant.canManageSchema ?? false,
            createdAt: now,
            updatedAt: now,
          })),
        )
        .returning();
    }

    // Atomically sync accessMode + grants down to all managed databases in this namespace.
    const managedDbIds = managedDbs.map((d) => d.id);
    if (managedDbIds.length > 0) {
      await tx
        .update(recordDatabases)
        .set({ accessMode: nextAccessMode, updatedAt: now })
        .where(
          and(
            eq(recordDatabases.companyId, companyId),
            inArray(recordDatabases.id, managedDbIds),
          ),
        );

      await tx
        .delete(recordDatabasePermissions)
        .where(
          and(
            eq(recordDatabasePermissions.companyId, companyId),
            inArray(recordDatabasePermissions.databaseId, managedDbIds),
          ),
        );

      if (grantsToInsert.length > 0) {
        const dbGrantRows = managedDbIds.flatMap((databaseId) =>
          grantsToInsert.map((grant) => ({
            companyId,
            databaseId,
            principalType: grant.principalType,
            principalId: grant.principalId.trim(),
            canRead: grant.canRead ?? true,
            canCreate: grant.canCreate ?? true,
            canUpdate: grant.canUpdate ?? true,
            canDelete: grant.canDelete ?? true,
            canManageSchema: grant.canManageSchema ?? false,
            createdAt: now,
            updatedAt: now,
          })),
        );
        await tx.insert(recordDatabasePermissions).values(dbGrantRows);
      }
    }

    const updatedManagedDbs = managedDbs.map((d) => ({
      ...d,
      accessMode: nextAccessMode,
      updatedAt: now,
    }));
    const syncedPermsByDbId = new Map<string, readonly EvaluableRecordDatabasePermission[]>();
    for (const dbId of managedDbIds) {
      syncedPermsByDbId.set(dbId, insertedNsPerms);
    }
    const lowTrustWriteLockWarning = await aggregateLowTrustWriteLockWarning(
      tx,
      updatedManagedDbs,
      syncedPermsByDbId,
    );

    return {
      prefix: input.prefix,
      namespaceId: savedNs.id,
      accessMode: nextAccessMode,
      ownerTeamId: savedNs.ownerTeamId ?? null,
      createdByUserId: savedNs.createdByUserId ?? null,
      permissions: insertedNsPerms.map(mapNamespacePermissionRow),
      canManage: true,
      managedDatabaseCount: managedDbs.length,
      customDatabaseCount: 0,
      lowTrustWriteLockWarning,
    };
  });
}

export function annotateFolderNodesWithNamespaceAccess(
  folders: readonly RecordDatabaseFolderNode[],
  namespaces: readonly RecordDatabaseNamespaceRow[],
  readableDatabases: ReadonlyArray<{
    path: string;
    effectivePermissions?: Record<RecordPermissionAction, boolean>;
  }>,
  actor?: RecordServiceActor,
): RecordDatabaseFolderNode[] {
  const nsByPath = new Map(namespaces.map((ns) => [ns.path, ns]));
  const isViewerOrLowTrust =
    isLowTrustRecordActor(actor) ||
    Boolean(
      actor?.actorType === "user" &&
        actor.membershipRole === "viewer" &&
        !actor.isInstanceAdmin &&
        !actor.isLocalImplicit,
    );

  const annotate = (
    node: RecordDatabaseFolderNode,
    inheritedAccessMode: RecordDatabaseAccessMode,
  ): RecordDatabaseFolderNode => {
    const explicitNs = nsByPath.get(node.path);
    const accessMode: RecordDatabaseAccessMode = explicitNs?.accessMode ?? inheritedAccessMode;
    const prefixSlash = `${node.path}/`;
    const matchingDbs = readableDatabases.filter((db) => db.path.startsWith(prefixSlash));
    const canManageAccess =
      !isViewerOrLowTrust &&
      (!actor ||
        (matchingDbs.length > 0 &&
          matchingDbs.every((db) => db.effectivePermissions?.manage_schema !== false)));

    return {
      ...node,
      accessMode,
      hasExplicitAccessPolicy: Boolean(explicitNs),
      canManageAccess,
      children: node.children.map((child) => annotate(child, accessMode)),
    };
  };

  return folders.map((root) => annotate(root, "company_open"));
}

/**
 * Helper to check if an actor can manage a single database synchronously (used by tests/helpers).
 */
export function canActorManageDatabase(
  actor: RecordServiceActor | undefined,
  database: Pick<RecordDatabaseRow, "accessMode" | "createdByUserId"> & {
    ownerTeamId?: string | null;
  },
  permissionRows: readonly EvaluableRecordDatabasePermission[],
): boolean {
  return evaluateEffectivePermissions(actor, database, permissionRows).manage_schema;
}
