import { and, eq, inArray, ne } from "drizzle-orm";
import {
  companyMemberships,
  recordDatabasePermissions,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import type {
  RecordDatabaseAccessMode,
  RecordDatabasePermissionGrantDto,
} from "@paperclipai/shared";
import { badRequest } from "../../errors.js";
import { isLowTrustRecordActor } from "./trust-policy.js";
import type { DbOrTx, RecordServiceActor } from "./common.js";

export function isOwnerlessRestrictedDatabase(
  database: Pick<RecordDatabaseRow, "accessMode" | "createdByUserId"> & {
    ownerTeamId?: string | null;
  },
): boolean {
  return (
    database.accessMode === "restricted" &&
    !database.createdByUserId &&
    !database.ownerTeamId
  );
}

export type FullRecordDatabasePermissionGrant = {
  principalType: RecordDatabasePermissionGrantDto["principalType"];
  principalId: string;
  canRead: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  canManageSchema: boolean;
};

export function fullManageGrant(
  principalType: RecordDatabasePermissionGrantDto["principalType"],
  principalId: string,
): FullRecordDatabasePermissionGrant {
  return {
    principalType,
    principalId,
    canRead: true,
    canCreate: true,
    canUpdate: true,
    canDelete: true,
    canManageSchema: true,
  };
}

export async function upsertFullManageGrantInTx(
  tx: DbOrTx,
  params: {
    companyId: string;
    databaseId: string;
    principalType: RecordDatabasePermissionGrantDto["principalType"];
    principalId: string;
    canManageSchema?: boolean;
    now: Date;
  },
): Promise<void> {
  const { companyId, databaseId, principalType, principalId, now } = params;
  const grant = fullManageGrant(principalType, principalId);
  const canManageSchema = params.canManageSchema ?? true;

  await tx
    .insert(recordDatabasePermissions)
    .values({
      companyId,
      databaseId,
      principalType: grant.principalType,
      principalId: grant.principalId,
      canRead: grant.canRead,
      canCreate: grant.canCreate,
      canUpdate: grant.canUpdate,
      canDelete: grant.canDelete,
      canManageSchema,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [
        recordDatabasePermissions.databaseId,
        recordDatabasePermissions.principalType,
        recordDatabasePermissions.principalId,
      ],
      set: {
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canManageSchema,
        updatedAt: now,
      },
    });
}

/**
 * Ensures an ownerless restricted database (`createdByUserId === null` and `ownerTeamId === null`)
 * retains at least one `canManageSchema: true` principal after a permission replace.
 * When transitioning from `company_open` -> `restricted` or recovering an already-orphaned
 * database, auto-retains the acting user with full manage access; otherwise rejects with 400.
 */
export function reconcileRestrictedManagerInvariant(params: {
  database: Pick<RecordDatabaseRow, "accessMode" | "createdByUserId" | "ownerTeamId">;
  nextAccessMode: RecordDatabaseAccessMode;
  actor?: RecordServiceActor;
  grantsToInsert: RecordDatabasePermissionGrantDto[];
  seenPrincipals: Set<string>;
  wasOrphanedRestricted: boolean;
}): void {
  const { database, nextAccessMode, actor, grantsToInsert, seenPrincipals, wasOrphanedRestricted } =
    params;

  if (
    !isOwnerlessRestrictedDatabase({
      accessMode: nextAccessMode,
      createdByUserId: database.createdByUserId,
      ownerTeamId: database.ownerTeamId,
    }) ||
    grantsToInsert.some((grant) => grant.canManageSchema === true)
  ) {
    return;
  }

  const canAutoRetainActingUser =
    (wasOrphanedRestricted || database.accessMode !== "restricted") &&
    actor?.actorType === "user";

  if (canAutoRetainActingUser && actor.userId) {
    const existingIdx = grantsToInsert.findIndex(
      (grant) => grant.principalType === "user" && grant.principalId.trim() === actor.userId,
    );
    if (existingIdx >= 0) {
      grantsToInsert[existingIdx] = fullManageGrant("user", actor.userId);
    } else {
      seenPrincipals.add(`user:${actor.userId}`);
      grantsToInsert.push(fullManageGrant("user", actor.userId));
    }
    return;
  }

  if (canAutoRetainActingUser && actor.isLocalImplicit) {
    return;
  }

  throw badRequest(
    "A private database without a human owner must retain at least one principal with manage access.",
    { code: "record_database_missing_manager" },
  );
}

/**
 * Resolves `createdByUserId` for a newly created database.
 * When an agent creates a non-team-owned restricted database, assigns the first
 * active non-viewer responsible human as `createdByUserId` so they have Owner access.
 * Team-owned restricted databases keep `createdByUserId` null for agent creators so
 * ownership stays with the team while responsible users receive explicit grants.
 */
export async function resolveDatabaseCreatedByUserIdInTx(
  tx: DbOrTx,
  params: {
    companyId: string;
    effectiveAccessMode: RecordDatabaseAccessMode;
    ownerTeamId: string | null;
    actor?: RecordServiceActor;
    agentResponsibleUserIds: readonly string[];
  },
): Promise<string | null> {
  const { companyId, effectiveAccessMode, ownerTeamId, actor, agentResponsibleUserIds } = params;

  if (actor?.userId) {
    return actor.userId;
  }

  if (
    effectiveAccessMode !== "restricted" ||
    actor?.actorType !== "agent" ||
    ownerTeamId !== null ||
    agentResponsibleUserIds.length === 0
  ) {
    return null;
  }

  const eligibleMemberships = await tx
    .select({ principalId: companyMemberships.principalId })
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        inArray(companyMemberships.principalId, [...agentResponsibleUserIds]),
        eq(companyMemberships.status, "active"),
        ne(companyMemberships.membershipRole, "viewer"),
      ),
    );
  const eligibleIds = new Set(eligibleMemberships.map((row) => row.principalId));
  return agentResponsibleUserIds.find((userId) => eligibleIds.has(userId)) ?? null;
}

/**
 * Upserts the creating agent's full-manage grant (respecting low-trust capability gates)
 * and inserts explicit full-manage grants for any responsible humans not already covered
 * by implicit `createdByUserId` ownership.
 */
export async function applyAgentCreatorRestrictedGrantsInTx(
  tx: DbOrTx,
  params: {
    companyId: string;
    database: RecordDatabaseRow;
    actor?: RecordServiceActor;
    agentResponsibleUserIds: readonly string[];
    now: Date;
  },
): Promise<void> {
  const { companyId, database, actor, agentResponsibleUserIds, now } = params;

  if (
    database.accessMode !== "restricted" ||
    actor?.actorType !== "agent" ||
    !actor.agentId
  ) {
    return;
  }

  const canManageSchemaForAgent = isLowTrustRecordActor(actor)
    ? Boolean(actor.canManageRecordDatabases && !actor.unverifiedRun)
    : true;

  await upsertFullManageGrantInTx(tx, {
    companyId,
    databaseId: database.id,
    principalType: "agent",
    principalId: actor.agentId,
    canManageSchema: canManageSchemaForAgent,
    now,
  });

  const explicitResponsibleUserIds = database.ownerTeamId
    ? agentResponsibleUserIds
    : agentResponsibleUserIds.filter((userId) => userId !== database.createdByUserId);

  if (explicitResponsibleUserIds.length > 0) {
    await tx
      .insert(recordDatabasePermissions)
      .values(
        explicitResponsibleUserIds.map((userId) => ({
          companyId,
          databaseId: database.id,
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
      )
      .onConflictDoNothing();
  }
}

/**
 * Enforces the ownerless-restricted manager invariant inside `updateDatabase`
 * when a PATCH transitions accessMode, clears ownerTeamId, or replaces
 * permissions via namespace tightening. Metadata-only updates (such as renaming
 * or archiving) on an already-orphaned database are allowed so recovering owners
 * are not blocked before saving permissions.
 */
export async function enforceUpdatedDatabaseManagerInvariantInTx(
  tx: DbOrTx,
  params: {
    companyId: string;
    existing: RecordDatabaseRow;
    updatedDb: RecordDatabaseRow;
    actor?: RecordServiceActor;
    permissionsReplacedByNamespaceTightening?: boolean;
    now: Date;
  },
): Promise<void> {
  const {
    companyId,
    existing,
    updatedDb,
    actor,
    permissionsReplacedByNamespaceTightening = false,
    now,
  } = params;

  if (!isOwnerlessRestrictedDatabase(updatedDb)) {
    return;
  }

  const accessModeChanged = existing.accessMode !== updatedDb.accessMode;
  const ownerTeamCleared =
    (existing.ownerTeamId ?? null) !== null && (updatedDb.ownerTeamId ?? null) === null;
  if (!accessModeChanged && !ownerTeamCleared && !permissionsReplacedByNamespaceTightening) {
    return;
  }

  const currentPerms = await tx
    .select({ canManageSchema: recordDatabasePermissions.canManageSchema })
    .from(recordDatabasePermissions)
    .where(
      and(
        eq(recordDatabasePermissions.companyId, companyId),
        eq(recordDatabasePermissions.databaseId, updatedDb.id),
      ),
    );

  if (currentPerms.some((row) => row.canManageSchema)) {
    return;
  }

  if (existing.accessMode !== "restricted") {
    if (actor?.actorType === "user" && actor.userId) {
      await upsertFullManageGrantInTx(tx, {
        companyId,
        databaseId: updatedDb.id,
        principalType: "user",
        principalId: actor.userId,
        now,
      });
      return;
    }

    if (actor?.actorType === "agent" && actor.agentId) {
      await upsertFullManageGrantInTx(tx, {
        companyId,
        databaseId: updatedDb.id,
        principalType: "agent",
        principalId: actor.agentId,
        now,
      });
      return;
    }

    if (actor?.actorType === "user" && actor.isLocalImplicit) {
      return;
    }
  }

  throw badRequest(
    "A private database without a human owner must retain at least one principal with manage access.",
    { code: "record_database_missing_manager" },
  );
}
