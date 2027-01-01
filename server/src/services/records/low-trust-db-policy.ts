import { and, eq, inArray } from "drizzle-orm";
import { companyMemberships, type Db } from "@paperclipai/db";
import { isCanonicalUuid } from "../../database-id-filter.js";
import { forbidden } from "../../errors.js";
import { teamService } from "../teams.js";
import {
  areAgentsPositivelyLowTrust,
  HUMAN_ONLY_RECORD_ROLES,
  teamContainsStandardTrustAgents,
} from "../low-trust-privacy.js";
import {
  evaluateLowTrustRecordDatabasePermissions,
  isLowTrustRecordActor,
} from "./trust-policy.js";
import {
  toAuthorizationActorForRecords,
  type DbOrTx,
  type EvaluableRecordDatabasePermission,
  type RecordServiceActor,
} from "./common.js";

const LOW_TRUST_MIXED_TRUST_DB_WRITE_BLOCKED_CODE = "low_trust_mixed_trust_db_write_blocked";

export interface NamespacePolicyForLowTrustCheck {
  namespace: {
    path: string;
    accessMode: string;
  };
  permissions: readonly EvaluableRecordDatabasePermission[];
}

function rowGrantsAnyCapability(row: EvaluableRecordDatabasePermission): boolean {
  return (
    row.canRead ||
    row.canCreate ||
    row.canUpdate ||
    row.canDelete ||
    row.canManageSchema
  );
}

/**
 * Returns true if any standard-trust agent, mixed-trust team, or non-human role
 * holds ANY capability (read, create, update, delete, or manage_schema) on the
 * database or its owning team, or if `accessMode !== "restricted"`.
 *
 * This is stricter than read-only checks because `manage_schema` is read-equivalent
 * (a standard-trust principal with `manage_schema` can open the database or grant
 * itself read) and write/upsert endpoints return record payloads.
 */
export async function hasStandardTrustAgentExposureOnDatabase(
  tx: DbOrTx,
  companyId: string,
  database: { accessMode: string; ownerTeamId?: string | null },
  permissionRows: readonly EvaluableRecordDatabasePermission[],
): Promise<boolean> {
  if (database.accessMode !== "restricted") return true;

  const activeRows = permissionRows.filter(rowGrantsAnyCapability);
  for (const row of activeRows) {
    if (
      row.principalType === "role" &&
      !HUMAN_ONLY_RECORD_ROLES.has(row.principalId.toLowerCase())
    ) {
      return true;
    }
  }

  const teamIds = [
    ...new Set(
      [
        ...(database.ownerTeamId ? [database.ownerTeamId] : []),
        ...activeRows
          .filter((row) => row.principalType === "team")
          .map((row) => row.principalId),
      ].filter(isCanonicalUuid),
    ),
  ];
  if (teamIds.length > 0 && (await teamContainsStandardTrustAgents(tx, companyId, teamIds))) {
    return true;
  }

  const agentIds = [
    ...new Set(
      activeRows
        .filter((row) => row.principalType === "agent")
        .map((row) => row.principalId),
    ),
  ];
  if (agentIds.length === 0) return false;

  const lowTrustMap = await areAgentsPositivelyLowTrust(tx, companyId, agentIds);
  return agentIds.some((agentId) => !lowTrustMap.get(agentId));
}

function getResponsibleUserIds(actor: RecordServiceActor): string[] {
  if (actor.authActor?.type !== "agent") return [];
  return [
    ...new Set(
      [actor.authActor.onBehalfOfUserId, actor.authActor.authorizingUserId].filter(
        (id): id is string => Boolean(id),
      ),
    ),
  ];
}

/**
 * Narrowly authorizes a low-trust agent to associate a restricted record database
 * with a team (as `ownerTeamId` or as a team permission grant) without allowing
 * general team management:
 * 1. The acting low-trust agent must belong to every referenced team.
 * 2. None of the referenced teams may contain standard-trust agents.
 * 3. Every responsible user (when present) must be a company owner/admin or a
 *    member of each referenced team.
 */
export async function assertLowTrustTeamAccessAllowedInTx(
  tx: DbOrTx,
  input: {
    companyId: string;
    actor: RecordServiceActor;
    teamIds: readonly string[];
    action: "create" | "manage_schema";
    database?: { id: string; path: string };
  },
): Promise<void> {
  const uniqueTeamIds = [...new Set(input.teamIds.filter(Boolean))];
  if (uniqueTeamIds.length === 0) return;

  const actorTeamIds = new Set(input.actor.actorTeamIds ?? []);
  for (const teamId of uniqueTeamIds) {
    if (!actorTeamIds.has(teamId)) {
      throw forbidden(
        "Low-trust agents can only assign or grant record databases to their own team",
        {
          code: "record_database_permission_denied",
          ...(input.database
            ? { databaseId: input.database.id, databasePath: input.database.path }
            : {}),
          action: input.action,
        },
      );
    }
  }

  if (await teamContainsStandardTrustAgents(tx, input.companyId, uniqueTeamIds)) {
    throw forbidden(
      input.action === "create"
        ? "Low-trust agents cannot create a record database owned by a team with standard-trust agents"
        : "Low-trust agents cannot assign a record database to a team with standard-trust agents",
      {
        code: LOW_TRUST_MIXED_TRUST_DB_WRITE_BLOCKED_CODE,
        ...(input.database
          ? { databaseId: input.database.id, databasePath: input.database.path }
          : {}),
        action: input.action,
      },
    );
  }

  const responsibleUserIds = getResponsibleUserIds(input.actor);
  if (responsibleUserIds.length > 0) {
    const adminRows = await tx
      .select({
        principalId: companyMemberships.principalId,
        membershipRole: companyMemberships.membershipRole,
      })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, input.companyId),
          eq(companyMemberships.principalType, "user"),
          inArray(companyMemberships.principalId, responsibleUserIds),
          eq(companyMemberships.status, "active"),
        ),
      );
    const adminUsers = new Set(
      adminRows
        .filter((row) => row.membershipRole === "owner" || row.membershipRole === "admin")
        .map((row) => row.principalId),
    );
    for (const userId of responsibleUserIds) {
      if (adminUsers.has(userId)) continue;
      const userTeams = new Set(
        input.actor.responsibleUserTeamsByUserId?.[userId] ??
          input.actor.responsibleUserTeamIds ??
          [],
      );
      if (uniqueTeamIds.some((teamId) => !userTeams.has(teamId))) {
        throw forbidden(
          "Responsible user must be a company admin or member of the target team",
          {
            code: "record_database_permission_denied",
            ...(input.database
              ? { databaseId: input.database.id, databasePath: input.database.path }
              : {}),
            action: input.action,
          },
        );
      }
    }
  }
}

export async function assertLowTrustNamespacePlacementAllowedInTx(
  tx: DbOrTx,
  input: {
    companyId: string;
    actor: RecordServiceActor;
    ownerTeamId: string | null;
    namespacePolicy: NamespacePolicyForLowTrustCheck | null;
    action: "create" | "manage_schema";
    database?: { id: string; path: string };
  },
): Promise<void> {
  const { namespacePolicy } = input;
  if (!namespacePolicy) return;

  const verb = input.action === "create" ? "create a record database inside" : "move a record database into";
  if (namespacePolicy.namespace.accessMode !== "restricted") {
    throw forbidden(
      `Low-trust agents cannot ${verb} company-open namespace "${namespacePolicy.namespace.path}"`,
      {
        code: LOW_TRUST_MIXED_TRUST_DB_WRITE_BLOCKED_CODE,
        ...(input.database
          ? { databaseId: input.database.id, databasePath: input.database.path }
          : {}),
        action: input.action,
      },
    );
  }

  const nsHasStandardExposure = await hasStandardTrustAgentExposureOnDatabase(
    tx,
    input.companyId,
    { accessMode: "restricted", ownerTeamId: input.ownerTeamId },
    namespacePolicy.permissions,
  );
  if (nsHasStandardExposure) {
    throw forbidden(
      `Low-trust agents cannot ${verb} namespace "${namespacePolicy.namespace.path}" while it is accessible to standard-trust agents`,
      {
        code: LOW_TRUST_MIXED_TRUST_DB_WRITE_BLOCKED_CODE,
        ...(input.database
          ? { databaseId: input.database.id, databasePath: input.database.path }
          : {}),
        action: input.action,
      },
    );
  }

  const nsPerms = evaluateLowTrustRecordDatabasePermissions(
    input.actor,
    namespacePolicy.permissions,
    {
      accessMode: "restricted",
      ownerTeamId: input.ownerTeamId,
      hasStandardTrustReaders: false,
    },
  );
  if (!nsPerms.manage_schema) {
    throw forbidden(
      `Permission denied: missing "manage_schema" permission on restricted namespace "${namespacePolicy.namespace.path}"`,
      {
        code: "record_database_permission_denied",
        ...(input.database
          ? { databaseId: input.database.id, databasePath: input.database.path }
          : {}),
        action: input.action,
      },
    );
  }
}

export function assertLowTrustCanCreateAccessMode(
  actor: RecordServiceActor | undefined,
  accessMode: string | undefined,
): void {
  if (isLowTrustRecordActor(actor) && accessMode === "company_open") {
    throw forbidden("Low-trust agents can only create restricted record databases", {
      code: "record_database_permission_denied",
      action: "create",
    });
  }
}

export function assertLowTrustCanUpdateAccessMode(
  actor: RecordServiceActor | undefined,
  database: { id: string; path: string },
  accessMode: string | undefined,
): void {
  if (isLowTrustRecordActor(actor) && accessMode === "company_open") {
    throw forbidden(
      "Low-trust agents cannot open a record database to company-wide access",
      {
        code: LOW_TRUST_MIXED_TRUST_DB_WRITE_BLOCKED_CODE,
        databaseId: database.id,
        databasePath: database.path,
        action: "manage_schema",
      },
    );
  }
}

export async function assertDatabaseOwnerTeamGrantInTx(
  tx: DbOrTx,
  input: {
    companyId: string;
    actor: RecordServiceActor | undefined;
    ownerTeamId: string;
    action: "create" | "manage_schema";
    database?: { id: string; path: string };
  },
): Promise<void> {
  if (!input.actor) return;
  if (isLowTrustRecordActor(input.actor)) {
    await assertLowTrustTeamAccessAllowedInTx(tx, {
      companyId: input.companyId,
      actor: input.actor,
      teamIds: [input.ownerTeamId],
      action: input.action,
      database: input.database,
    });
    return;
  }
  await teamService(tx as unknown as Db).assertTeamGrantAllowed({
    companyId: input.companyId,
    teamId: input.ownerTeamId,
    actor: toAuthorizationActorForRecords(input.actor, input.companyId),
    target: {
      resourceType: "record_database",
      ...(input.database ? { resourceId: input.database.id } : {}),
      via: "owner_team",
    },
  });
}

export async function resolveDatabaseCreateAccessModeInTx(
  tx: DbOrTx,
  input: {
    companyId: string;
    actor: RecordServiceActor | undefined;
    requestedAccessMode: "company_open" | "restricted" | undefined;
    ownerTeamId: string | null;
    ownerTeamDefaultVisibility: string | null;
    inheritedNamespacePolicy: NamespacePolicyForLowTrustCheck | null;
  },
): Promise<"company_open" | "restricted" | undefined> {
  if (isLowTrustRecordActor(input.actor)) {
    await assertLowTrustNamespacePlacementAllowedInTx(tx, {
      companyId: input.companyId,
      actor: input.actor!,
      ownerTeamId: input.ownerTeamId,
      namespacePolicy: input.inheritedNamespacePolicy,
      action: "create",
    });
    return "restricted";
  }
  if (input.requestedAccessMode !== undefined) return input.requestedAccessMode;
  if (input.inheritedNamespacePolicy) {
    return input.inheritedNamespacePolicy.namespace.accessMode as "company_open" | "restricted";
  }
  if (input.ownerTeamDefaultVisibility !== null) {
    return input.ownerTeamDefaultVisibility === "team_private" ? "restricted" : "company_open";
  }
  return undefined;
}

export async function resolveDatabaseUpdateNamespacePolicyInTx<
  T extends NamespacePolicyForLowTrustCheck,
>(
  tx: DbOrTx,
  input: {
    companyId: string;
    actor: RecordServiceActor | undefined;
    existing: { id: string; path: string; accessMode: string; ownerTeamId: string | null };
    inputAccessMode: "company_open" | "restricted" | undefined;
    inputOwnerTeamId: string | null | undefined;
    nextPath: string;
    isRestoring: boolean;
    findNearestNamespacePolicy: () => Promise<T | null>;
  },
): Promise<T | null> {
  const isLowTrustUpdater = isLowTrustRecordActor(input.actor);
  const pathOrRestore = input.nextPath !== input.existing.path || input.isRestoring;
  if (
    !pathOrRestore ||
    (!isLowTrustUpdater &&
      !(input.inputAccessMode === undefined && input.existing.accessMode === "company_open"))
  ) {
    return null;
  }
  const targetNamespacePolicy = await input.findNearestNamespacePolicy();
  if (isLowTrustUpdater) {
    await assertLowTrustNamespacePlacementAllowedInTx(tx, {
      companyId: input.companyId,
      actor: input.actor!,
      ownerTeamId:
        input.inputOwnerTeamId !== undefined ? input.inputOwnerTeamId : input.existing.ownerTeamId,
      namespacePolicy: targetNamespacePolicy,
      action: "manage_schema",
      database: { id: input.existing.id, path: input.existing.path },
    });
    return null;
  }
  return targetNamespacePolicy?.namespace.accessMode === "restricted"
    ? targetNamespacePolicy
    : null;
}

export async function assertLowTrustCanPutPermissionsInTx(
  tx: DbOrTx,
  input: {
    companyId: string;
    actor: RecordServiceActor | undefined;
    database: { id: string; path: string; ownerTeamId: string | null };
    nextAccessMode: string;
    candidatePermissionRows: readonly EvaluableRecordDatabasePermission[];
  },
): Promise<void> {
  if (!isLowTrustRecordActor(input.actor)) return;

  if (input.nextAccessMode !== "restricted") {
    throw forbidden(
      "Low-trust agents cannot open a record database to company-wide access",
      {
        code: LOW_TRUST_MIXED_TRUST_DB_WRITE_BLOCKED_CODE,
        databaseId: input.database.id,
        databasePath: input.database.path,
        action: "manage_schema",
      },
    );
  }

  const exposesToStandardTrust = await hasStandardTrustAgentExposureOnDatabase(
    tx,
    input.companyId,
    {
      accessMode: input.nextAccessMode,
      ownerTeamId: input.database.ownerTeamId,
    },
    input.candidatePermissionRows,
  );
  if (exposesToStandardTrust) {
    throw forbidden(
      "Low-trust agents cannot grant standard-trust agents access to a record database",
      {
        code: LOW_TRUST_MIXED_TRUST_DB_WRITE_BLOCKED_CODE,
        databaseId: input.database.id,
        databasePath: input.database.path,
        action: "manage_schema",
      },
    );
  }
}
