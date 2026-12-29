import type { Request } from "express";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import {
  recordDatabaseNamespacePermissions,
  recordDatabaseNamespaces,
  recordDatabasePermissions,
  recordDatabases,
  records,
  type Db,
  type RecordDatabaseNamespacePermissionRow,
  type RecordDatabasePermissionRow,
} from "@paperclipai/db";
import { inTextArray, inUuidArray } from "../../database-id-filter.js";
import { authorizationService } from "../authorization.js";
import {
  evaluateEffectivePermissions,
  isUuid,
  resolveRecordServiceActorFromAuthorizationActor,
  sanitizeAuthorizationActorForRecords,
  type RecordServiceActor,
} from "./common.js";
import { isLowTrustRecordScopeAllowed } from "./trust-policy.js";

const RECORD_ACTIVITY_ENTITY_TYPES = new Set([
  "record",
  "record_database",
  "record_database_folder",
  "record_column",
  "record_view",
]);

function redactRecordActivityDetails(
  details: Record<string, unknown> | null,
): Record<string, unknown> {
  const sourceIssueId =
    details && typeof details.sourceIssueId === "string"
      ? details.sourceIssueId
      : undefined;
  return sourceIssueId
    ? { sourceIssueId, redacted: true }
    : { redacted: true };
}

/**
 * Redacts restricted record metadata from record-related activity rows
 * (`record`, `record_database`, `record_column`, `record_view`) whenever the
 * requesting actor lacks `company_scope:read` or `"read"` permission on the
 * record's database. Preserves only `sourceIssueId` and `redacted: true`.
 */
export async function redactUnauthorizedRecordActivityRows<
  T extends {
    entityType: string;
    entityId: string;
    details: Record<string, unknown> | null;
  },
>(
  db: Db,
  actor: Request["actor"],
  companyId: string,
  rows: T[],
): Promise<T[]> {
  const recordRows = rows.filter((row) => RECORD_ACTIVITY_ENTITY_TYPES.has(row.entityType));
  if (recordRows.length === 0) return rows;

  const isRestrictedKeyScope =
    actor.type === "agent" &&
    Boolean(actor.keyScope) &&
    actor.keyScope?.kind !== "standard";

  let recordActor: RecordServiceActor | null = null;
  if (!isRestrictedKeyScope) {
    const [resolved, scopeDecision] = await Promise.all([
      resolveRecordServiceActorFromAuthorizationActor(db, actor, companyId),
      authorizationService(db).decide({
        actor: sanitizeAuthorizationActorForRecords(actor),
        action: "company_scope:read",
        resource: { type: "company", companyId },
      }),
    ]);
    if (isLowTrustRecordScopeAllowed(resolved, scopeDecision)) {
      recordActor = resolved;
    }
  }

  if (!recordActor) {
    return rows.map((row) =>
      RECORD_ACTIVITY_ENTITY_TYPES.has(row.entityType)
        ? { ...row, details: redactRecordActivityDetails(row.details) }
        : row,
    );
  }

  const dbIdByRow = new Map<T, string>();
  const recordIdsToLookup = new Set<string>();
  for (const row of recordRows) {
    const rawDbId = row.details?.databaseId;
    if (typeof rawDbId === "string" && isUuid(rawDbId)) {
      dbIdByRow.set(row, rawDbId);
    } else if (row.entityType === "record_database" && isUuid(row.entityId)) {
      dbIdByRow.set(row, row.entityId);
    } else if (row.entityType === "record" && isUuid(row.entityId)) {
      recordIdsToLookup.add(row.entityId);
    }
  }

  if (recordIdsToLookup.size > 0) {
    const lookedUp = await db
      .select({
        id: records.id,
        databaseId: records.databaseId,
      })
      .from(records)
      .where(
        and(
          eq(records.companyId, companyId),
          inUuidArray(records.id, Array.from(recordIdsToLookup)),
        ),
      );
    const dbByRecordId = new Map(lookedUp.map((r) => [r.id, r.databaseId]));
    for (const row of recordRows) {
      if (!dbIdByRow.has(row)) {
        const foundDbId = dbByRecordId.get(row.entityId);
        if (foundDbId) dbIdByRow.set(row, foundDbId);
      }
    }
  }

  const databaseIds = Array.from(new Set(dbIdByRow.values()));
  const canReadByDbId = new Map<string, boolean>();
  if (databaseIds.length > 0) {
    const [dbRows, permRows] = await Promise.all([
      db
        .select({
          id: recordDatabases.id,
          accessMode: recordDatabases.accessMode,
          createdByUserId: recordDatabases.createdByUserId,
          ownerTeamId: recordDatabases.ownerTeamId,
        })
        .from(recordDatabases)
        .where(
          and(
            eq(recordDatabases.companyId, companyId),
            inUuidArray(recordDatabases.id, databaseIds),
          ),
        ),
      db
        .select()
        .from(recordDatabasePermissions)
        .where(
          and(
            eq(recordDatabasePermissions.companyId, companyId),
            inUuidArray(recordDatabasePermissions.databaseId, databaseIds),
          ),
        ),
    ]);
    const permsByDbId = new Map<string, RecordDatabasePermissionRow[]>();
    for (const perm of permRows) {
      const list = permsByDbId.get(perm.databaseId);
      if (list) list.push(perm);
      else permsByDbId.set(perm.databaseId, [perm]);
    }
    for (const dbRow of dbRows) {
      const effective = evaluateEffectivePermissions(
        recordActor,
        dbRow,
        permsByDbId.get(dbRow.id) ?? [],
      );
      canReadByDbId.set(dbRow.id, effective.read);
    }
  }

  const folderPrefixByRow = new Map<T, string>();
  const folderPrefixes = new Set<string>();
  for (const row of recordRows) {
    if (row.entityType !== "record_database_folder") continue;
    const rawPrefix =
      typeof row.details?.prefix === "string" && row.details.prefix.trim().length > 0
        ? row.details.prefix.trim()
        : typeof row.details?.toPrefix === "string" && row.details.toPrefix.trim().length > 0
          ? row.details.toPrefix.trim()
          : row.entityId.trim();
    if (rawPrefix) {
      folderPrefixByRow.set(row, rawPrefix);
      folderPrefixes.add(rawPrefix);
    }
  }

  const canReadByFolderPrefix = new Map<string, boolean>();
  if (folderPrefixes.size > 0) {
    const isPrivilegedFolderReader =
      recordActor.actorType === "user" &&
      (Boolean(recordActor.isLocalImplicit) ||
        Boolean(recordActor.isInstanceAdmin) ||
        recordActor.membershipRole === "owner");

    if (isPrivilegedFolderReader) {
      for (const prefix of folderPrefixes) {
        canReadByFolderPrefix.set(prefix, true);
      }
    } else {
      const prefixList = [...folderPrefixes];
      const prefixConditions = prefixList.map((prefix) => {
        const prefixSlash = `${prefix}/`;
        return sql`left(${recordDatabases.path}, ${prefixSlash.length}) = ${prefixSlash}`;
      });
      const [matchingSubtreeDbs, matchingNamespaces] = await Promise.all([
        db
          .select({
            id: recordDatabases.id,
            path: recordDatabases.path,
            accessMode: recordDatabases.accessMode,
            createdByUserId: recordDatabases.createdByUserId,
            ownerTeamId: recordDatabases.ownerTeamId,
          })
          .from(recordDatabases)
          .where(
            and(
              eq(recordDatabases.companyId, companyId),
              isNull(recordDatabases.archivedAt),
              or(...prefixConditions),
            ),
          ),
        db
          .select({
            id: recordDatabaseNamespaces.id,
            path: recordDatabaseNamespaces.path,
            accessMode: recordDatabaseNamespaces.accessMode,
            createdByUserId: recordDatabaseNamespaces.createdByUserId,
            ownerTeamId: recordDatabaseNamespaces.ownerTeamId,
          })
          .from(recordDatabaseNamespaces)
          .where(
            and(
              eq(recordDatabaseNamespaces.companyId, companyId),
              inTextArray(recordDatabaseNamespaces.path, prefixList),
            ),
          ),
      ]);
      const nsByPath = new Map(matchingNamespaces.map((ns) => [ns.path, ns]));
      const matchingNsIds = matchingNamespaces.map((ns) => ns.id);

      const [nsPermRows, subtreePermRows] = await Promise.all([
        matchingNsIds.length > 0
          ? db
              .select()
              .from(recordDatabaseNamespacePermissions)
              .where(
                and(
                  eq(recordDatabaseNamespacePermissions.companyId, companyId),
                  inUuidArray(recordDatabaseNamespacePermissions.namespaceId, matchingNsIds),
                ),
              )
          : Promise.resolve<RecordDatabaseNamespacePermissionRow[]>([]),
        matchingSubtreeDbs.length > 0
          ? db
              .select()
              .from(recordDatabasePermissions)
              .where(
                and(
                  eq(recordDatabasePermissions.companyId, companyId),
                  inUuidArray(
                    recordDatabasePermissions.databaseId,
                    matchingSubtreeDbs.map((d) => d.id),
                  ),
                ),
              )
          : Promise.resolve<RecordDatabasePermissionRow[]>([]),
      ]);

      const nsPermsById = new Map<string, RecordDatabaseNamespacePermissionRow[]>();
      for (const perm of nsPermRows) {
        const list = nsPermsById.get(perm.namespaceId);
        if (list) list.push(perm);
        else nsPermsById.set(perm.namespaceId, [perm]);
      }
      const dbPermsById = new Map<string, RecordDatabasePermissionRow[]>();
      for (const perm of subtreePermRows) {
        const list = dbPermsById.get(perm.databaseId);
        if (list) list.push(perm);
        else dbPermsById.set(perm.databaseId, [perm]);
      }

      for (const prefix of folderPrefixes) {
        const prefixSlash = `${prefix}/`;
        const subtree = matchingSubtreeDbs.filter((d) => d.path.startsWith(prefixSlash));
        const nsRow = nsByPath.get(prefix) ?? null;
        if (subtree.length > 0) {
          const readableSubtree = subtree.some(
            (dbRow) =>
              evaluateEffectivePermissions(
                recordActor,
                dbRow,
                dbPermsById.get(dbRow.id) ?? [],
              ).read,
          );
          const readableViaExplicitRestrictedNs = Boolean(
            nsRow &&
              nsRow.accessMode === "restricted" &&
              evaluateEffectivePermissions(
                recordActor,
                nsRow,
                nsPermsById.get(nsRow.id) ?? [],
              ).read,
          );
          canReadByFolderPrefix.set(prefix, readableSubtree || readableViaExplicitRestrictedNs);
        } else if (nsRow) {
          canReadByFolderPrefix.set(
            prefix,
            evaluateEffectivePermissions(
              recordActor,
              nsRow,
              nsPermsById.get(nsRow.id) ?? [],
            ).read,
          );
        } else {
          canReadByFolderPrefix.set(prefix, false);
        }
      }
    }
  }

  let changed = false;
  const result = rows.map((row) => {
    if (!RECORD_ACTIVITY_ENTITY_TYPES.has(row.entityType)) return row;
    if (row.entityType === "record_database_folder") {
      const prefix = folderPrefixByRow.get(row);
      if (prefix && canReadByFolderPrefix.get(prefix) === true) {
        return row;
      }
      changed = true;
      return { ...row, details: redactRecordActivityDetails(row.details) };
    }
    const dbId = dbIdByRow.get(row);
    if (dbId && canReadByDbId.get(dbId) === true) {
      return row;
    }
    changed = true;
    return { ...row, details: redactRecordActivityDetails(row.details) };
  });
  return changed ? result : rows;
}
