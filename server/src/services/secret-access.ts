import { and, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import {
  agents,
  authUsers,
  companyMemberships,
  companySecretAccessMembers,
  companySecretBindings,
  companySecrets,
  routines,
  teamMembers,
  teams,
  type Db,
} from "@paperclipai/db";
import {
  LOW_TRUST_REVIEW_PRESET,
  withAgentAppearance,
  type CompanySecretUsageBinding,
  type SecretAccessLevel,
  type SecretAccessMember,
  type SecretAccessResponse,
  type SecretAccessSubjectType,
  type SecretAccessSummary,
  type SecretVisibility,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { getActorTeamIds } from "./authorization-read-scope.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";

type DbExecutor = Pick<Db, "select" | "insert" | "update" | "delete">;
type DbReadExecutor = Pick<Db, "select">;
type CompanySecretRow = typeof companySecrets.$inferSelect;
type SecretAccessMemberRow = typeof companySecretAccessMembers.$inferSelect;

export function effectiveSecretVisibility(secret: Pick<CompanySecretRow, "scope" | "visibility">): SecretVisibility {
  if (secret.visibility === "private" || secret.scope === "team" || secret.scope === "restricted") {
    return "private";
  }
  return "open";
}

export function isRestrictedSecret(secret: Pick<CompanySecretRow, "scope" | "visibility">): boolean {
  return effectiveSecretVisibility(secret) === "private";
}

export function isAudienceGovernedSecret(
  secret: Pick<CompanySecretRow, "scope" | "systemPurpose">,
): boolean {
  return (
    secret.systemPurpose == null &&
    (secret.scope === "company" || secret.scope === "team" || secret.scope === "restricted")
  );
}

export function canUserManageSecretAccess(
  secret: Pick<CompanySecretRow, "scope" | "visibility" | "createdByUserId">,
  accessEval: Pick<UserSecretAccessEvaluation, "accessLevel"> | null | undefined,
  actorUserId: string | null | undefined,
  options?: { isCompanyAdmin?: boolean; isLocalImplicitOrInstanceAdmin?: boolean },
): boolean {
  if (isRestrictedSecret(secret)) {
    return accessEval?.accessLevel === "manage";
  }
  if (options?.isCompanyAdmin || options?.isLocalImplicitOrInstanceAdmin) {
    return true;
  }
  const normalizedUserId = actorUserId && actorUserId !== "board" ? actorUserId : null;
  return Boolean(normalizedUserId && secret.createdByUserId === normalizedUserId);
}

export interface SecretListAccessFilterOptions {
  actorUserId?: string | null;
  actorTeamIds?: readonly string[];
  includeOrphanedForAdmin?: boolean;
}

export interface SecretCatalogAccessFilterOptions {
  actorType?: "board" | "agent";
  actorUserId?: string | null;
  actorAgentId?: string | null;
  responsibleUserId?: string | null;
  actorTeamIds?: readonly string[];
  responsibleUserTeamIds?: readonly string[];
}

function buildTeamInListSql(teamIds: readonly string[]): SQL {
  return sql`(${sql.join(teamIds.map((id) => sql`${id}`), sql`, `)})`;
}

export function buildUserVisibleSecretsWhere(options?: SecretListAccessFilterOptions): SQL {
  const openCompanyCondition = and(
    eq(companySecrets.scope, "company"),
    eq(companySecrets.visibility, "open"),
  )!;

  if (!options) {
    return openCompanyCondition;
  }

  if (options.includeOrphanedForAdmin) {
    // Admin requested orphaned cleanup candidates alongside their visible secrets;
    // return company/team/restricted rows and post-filter non-visible non-orphaned private rows.
    return inArray(companySecrets.scope, ["company", "team", "restricted"]);
  }

  const userId = options.actorUserId && options.actorUserId !== "board" ? options.actorUserId : null;
  const teamIds = options.actorTeamIds ?? [];
  const restrictedDisjuncts: SQL[] = [];

  if (userId) {
    restrictedDisjuncts.push(eq(companySecrets.privacyOwnerUserId, userId));
  }
  if (teamIds.length > 0) {
    restrictedDisjuncts.push(inArray(companySecrets.ownerTeamId, [...teamIds]));
  }

  const memberConditions: SQL[] = [];
  if (userId) {
    memberConditions.push(sql`(csam.subject_type = 'user' and csam.subject_id = ${userId})`);
  }
  if (teamIds.length > 0) {
    memberConditions.push(sql`(csam.subject_type = 'team' and csam.subject_id in ${buildTeamInListSql(teamIds)})`);
  }
  if (memberConditions.length > 0) {
    restrictedDisjuncts.push(
      sql`exists (
        select 1 from ${companySecretAccessMembers} csam
        where csam.company_id = ${companySecrets.companyId}
          and csam.secret_id = ${companySecrets.id}
          and (${sql.join(memberConditions, sql` or `)})
      )`,
    );
  }

  if (restrictedDisjuncts.length === 0) {
    return openCompanyCondition;
  }

  const restrictedCondition = and(
    inArray(companySecrets.scope, ["company", "team", "restricted"]),
    or(
      eq(companySecrets.visibility, "private"),
      eq(companySecrets.scope, "team"),
      eq(companySecrets.scope, "restricted"),
    ),
    or(...restrictedDisjuncts),
  )!;

  return or(openCompanyCondition, restrictedCondition)!;
}

export function buildCatalogVisibleSecretsWhere(options?: SecretCatalogAccessFilterOptions): SQL {
  const openCompanyCondition = and(
    eq(companySecrets.scope, "company"),
    eq(companySecrets.visibility, "open"),
  )!;

  if (!options) {
    return openCompanyCondition;
  }

  if (options.actorType !== "agent") {
    return buildUserVisibleSecretsWhere({
      actorUserId: options.actorUserId,
      actorTeamIds: options.actorTeamIds,
    });
  }

  const agentId = options.actorAgentId ?? null;
  if (!agentId) {
    return openCompanyCondition;
  }
  const agentTeamIds = options.actorTeamIds ?? [];
  const responsibleUserId = options.responsibleUserId?.trim() || null;
  const userTeamIds = options.responsibleUserTeamIds ?? [];

  // Anti-confused-deputy: agent catalog visibility for restricted secrets requires
  // BOTH the agent and the active responsible user to be authorized.
  if (!responsibleUserId) {
    return openCompanyCondition;
  }

  const agentDisjuncts: SQL[] = [
    sql`exists (
      select 1 from ${companySecretAccessMembers} csam_a
      where csam_a.company_id = ${companySecrets.companyId}
        and csam_a.secret_id = ${companySecrets.id}
        and (
          (csam_a.subject_type = 'agent' and csam_a.subject_id = ${agentId})
          ${agentTeamIds.length > 0 ? sql`or (csam_a.subject_type = 'team' and csam_a.subject_id in ${buildTeamInListSql(agentTeamIds)})` : sql``}
        )
    )`,
  ];
  if (agentTeamIds.length > 0) {
    agentDisjuncts.push(inArray(companySecrets.ownerTeamId, [...agentTeamIds]));
  }

  const userDisjuncts: SQL[] = [
    eq(companySecrets.privacyOwnerUserId, responsibleUserId),
    sql`exists (
      select 1 from ${companySecretAccessMembers} csam_u
      where csam_u.company_id = ${companySecrets.companyId}
        and csam_u.secret_id = ${companySecrets.id}
        and (
          (csam_u.subject_type = 'user' and csam_u.subject_id = ${responsibleUserId})
          ${userTeamIds.length > 0 ? sql`or (csam_u.subject_type = 'team' and csam_u.subject_id in ${buildTeamInListSql(userTeamIds)})` : sql``}
        )
    )`,
  ];
  if (userTeamIds.length > 0) {
    userDisjuncts.push(inArray(companySecrets.ownerTeamId, [...userTeamIds]));
  }

  const restrictedCondition = and(
    inArray(companySecrets.scope, ["company", "team", "restricted"]),
    or(
      eq(companySecrets.visibility, "private"),
      eq(companySecrets.scope, "team"),
      eq(companySecrets.scope, "restricted"),
    ),
    or(...agentDisjuncts),
    or(...userDisjuncts),
  )!;

  return or(openCompanyCondition, restrictedCondition)!;
}

export async function loadActiveUserMembershipContext(
  db: DbReadExecutor,
  companyId: string,
): Promise<{ hasAnyUserMemberships: boolean; activeUserIds: Set<string> }> {
  const rows = await db
    .select({
      principalId: companyMemberships.principalId,
      status: companyMemberships.status,
      membershipRole: companyMemberships.membershipRole,
    })
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
      ),
    );
  const activeUserIds = new Set<string>();
  for (const row of rows) {
    if (row.status === "active" && row.membershipRole !== "viewer") {
      activeUserIds.add(row.principalId);
    }
  }
  return {
    hasAnyUserMemberships: rows.length > 0,
    activeUserIds,
  };
}

export function isUserActiveInMembershipContext(
  userId: string | null | undefined,
  ctx: { hasAnyUserMemberships: boolean; activeUserIds: Set<string> },
): boolean {
  if (!userId || userId === "board") return false;
  if (!ctx.hasAnyUserMemberships) return true;
  return ctx.activeUserIds.has(userId);
}

export interface UserSecretAccessEvaluation {
  allowed: boolean;
  accessLevel: SecretAccessLevel | null;
  isOrphaned: boolean;
  canAdminCleanupOrphan: boolean;
}

export async function evaluateBatchUserSecretAccess(
  db: DbReadExecutor,
  companyId: string,
  secrets: readonly CompanySecretRow[],
  actorUserId: string | null | undefined,
  options?: { isCompanyAdmin?: boolean; isLocalImplicitOrInstanceAdmin?: boolean },
): Promise<Map<string, UserSecretAccessEvaluation & { summary: SecretAccessSummary }>> {
  const result = new Map<string, UserSecretAccessEvaluation & { summary: SecretAccessSummary }>();
  const restrictedSecrets = secrets.filter((s) => isRestrictedSecret(s));

  for (const secret of secrets) {
    if (!isRestrictedSecret(secret)) {
      result.set(secret.id, {
        allowed: true,
        accessLevel: "manage",
        isOrphaned: false,
        canAdminCleanupOrphan: false,
        summary: {
          visibility: "open",
          userCount: 0,
          agentCount: 0,
          teamCount: 0,
        },
      });
    }
  }

  if (restrictedSecrets.length === 0) {
    return result;
  }

  const restrictedIds = restrictedSecrets.map((s) => s.id);
  const [aclRows, membershipCtx] = await Promise.all([
    db
      .select()
      .from(companySecretAccessMembers)
      .where(
        and(
          eq(companySecretAccessMembers.companyId, companyId),
          inArray(companySecretAccessMembers.secretId, restrictedIds),
        ),
      ),
    loadActiveUserMembershipContext(db, companyId),
  ]);

  const teamIds = new Set<string>();
  const agentIds = new Set<string>();
  for (const secret of restrictedSecrets) {
    if (secret.ownerTeamId) teamIds.add(secret.ownerTeamId);
  }
  for (const row of aclRows) {
    if (row.subjectType === "team") teamIds.add(row.subjectId);
    if (row.subjectType === "agent") agentIds.add(row.subjectId);
  }

  const [activeTeams, teamMemberRows, agentRows] = await Promise.all([
    teamIds.size > 0
      ? db
          .select({ id: teams.id, name: teams.name })
          .from(teams)
          .where(
            and(
              eq(teams.companyId, companyId),
              inArray(teams.id, [...teamIds]),
              isNull(teams.archivedAt),
            ),
          )
      : Promise.resolve([]),
    teamIds.size > 0
      ? db
          .select({
            teamId: teamMembers.teamId,
            subjectType: teamMembers.subjectType,
            subjectId: teamMembers.subjectId,
            role: teamMembers.role,
          })
          .from(teamMembers)
          .where(
            and(
              eq(teamMembers.companyId, companyId),
              inArray(teamMembers.teamId, [...teamIds]),
            ),
          )
      : Promise.resolve([]),
    agentIds.size > 0
      ? db
          .select({ id: agents.id, visibility: agents.visibility })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), inArray(agents.id, [...agentIds])))
      : Promise.resolve([]),
  ]);

  const activeTeamNameById = new Map(activeTeams.map((t) => [t.id, t.name]));
  const teamUsersByTeam = new Map<string, Map<string, string>>();
  for (const tm of teamMemberRows) {
    if (!activeTeamNameById.has(tm.teamId)) continue;
    if (tm.subjectType !== "user") continue;
    let map = teamUsersByTeam.get(tm.teamId);
    if (!map) {
      map = new Map();
      teamUsersByTeam.set(tm.teamId, map);
    }
    map.set(tm.subjectId, tm.role);
  }

  const sharedAgentIds = new Set(
    agentRows.filter((a) => a.visibility !== "private").map((a) => a.id),
  );

  const aclBySecret = new Map<string, SecretAccessMemberRow[]>();
  for (const row of aclRows) {
    const list = aclBySecret.get(row.secretId) ?? [];
    list.push(row);
    aclBySecret.set(row.secretId, list);
  }

  const normalizedUserId = actorUserId && actorUserId !== "board" ? actorUserId : null;
  const actorIsActive =
    Boolean(options?.isLocalImplicitOrInstanceAdmin && actorUserId === "board") ||
    isUserActiveInMembershipContext(normalizedUserId, membershipCtx);

  for (const secret of restrictedSecrets) {
    const rows = aclBySecret.get(secret.id) ?? [];
    const userIdsCounted = new Set<string>();
    const agentIdsCounted = new Set<string>();
    const teamIdsCounted = new Set<string>();
    let hasSharedAgent = false;

    if (secret.privacyOwnerUserId) {
      userIdsCounted.add(secret.privacyOwnerUserId);
    }
    if (secret.ownerTeamId && activeTeamNameById.has(secret.ownerTeamId)) {
      teamIdsCounted.add(secret.ownerTeamId);
    }
    for (const row of rows) {
      if (row.subjectType === "user") userIdsCounted.add(row.subjectId);
      else if (row.subjectType === "agent") {
        agentIdsCounted.add(row.subjectId);
        if (sharedAgentIds.has(row.subjectId)) hasSharedAgent = true;
      } else if (row.subjectType === "team" && activeTeamNameById.has(row.subjectId)) {
        teamIdsCounted.add(row.subjectId);
      }
    }

    // Determine if at least one active human manager exists for this restricted secret
    let hasActiveHumanManager = false;
    if (secret.privacyOwnerUserId && isUserActiveInMembershipContext(secret.privacyOwnerUserId, membershipCtx)) {
      hasActiveHumanManager = true;
    }
    if (!hasActiveHumanManager) {
      for (const row of rows) {
        if (
          row.subjectType === "user" &&
          row.accessLevel === "manage" &&
          isUserActiveInMembershipContext(row.subjectId, membershipCtx)
        ) {
          hasActiveHumanManager = true;
          break;
        }
        if (row.subjectType === "team" && row.accessLevel === "manage") {
          const teamUsers = teamUsersByTeam.get(row.subjectId);
          if (teamUsers) {
            for (const uid of teamUsers.keys()) {
              if (isUserActiveInMembershipContext(uid, membershipCtx)) {
                hasActiveHumanManager = true;
                break;
              }
            }
          }
          if (hasActiveHumanManager) break;
        }
      }
    }
    if (!hasActiveHumanManager && secret.ownerTeamId) {
      const ownerTeamUsers = teamUsersByTeam.get(secret.ownerTeamId);
      if (ownerTeamUsers) {
        for (const [uid, role] of ownerTeamUsers.entries()) {
          if ((secret.scope === "team" || role === "lead") && isUserActiveInMembershipContext(uid, membershipCtx)) {
            hasActiveHumanManager = true;
            break;
          }
        }
      }
    }

    const isOrphaned = !hasActiveHumanManager;

    let accessLevel: SecretAccessLevel | null = null;
    if (actorIsActive && normalizedUserId) {
      if (secret.privacyOwnerUserId === normalizedUserId) {
        accessLevel = "manage";
      }
      if (accessLevel !== "manage" && secret.ownerTeamId) {
        const ownerTeamUsers = teamUsersByTeam.get(secret.ownerTeamId);
        const actorRoleInOwnerTeam = ownerTeamUsers?.get(normalizedUserId) ?? null;
        if (actorRoleInOwnerTeam) {
          if (secret.scope === "team" || actorRoleInOwnerTeam === "lead") {
            accessLevel = "manage";
          } else {
            accessLevel = "use";
          }
        }
      }
      for (const row of rows) {
        if (row.subjectType === "user" && row.subjectId === normalizedUserId) {
          if (row.accessLevel === "manage") {
            accessLevel = "manage";
            break;
          }
          if (!accessLevel) accessLevel = "use";
        } else if (row.subjectType === "team") {
          const teamUsers = teamUsersByTeam.get(row.subjectId);
          if (teamUsers?.has(normalizedUserId)) {
            if (row.accessLevel === "manage") {
              accessLevel = "manage";
              break;
            }
            if (!accessLevel) accessLevel = "use";
          }
        }
      }
    }

    const allowed = accessLevel !== null;
    const canAdminCleanupOrphan = !allowed && Boolean(options?.isCompanyAdmin) && isOrphaned;

    result.set(secret.id, {
      allowed,
      accessLevel,
      isOrphaned,
      canAdminCleanupOrphan,
      summary: {
        visibility: "private",
        userCount: userIdsCounted.size,
        agentCount: agentIdsCounted.size,
        teamCount: teamIdsCounted.size,
        ownerTeamName: secret.ownerTeamId ? (activeTeamNameById.get(secret.ownerTeamId) ?? null) : null,
        hasSharedAgent,
      },
    });
  }

  return result;
}

export async function evaluateUserSecretAccess(
  db: DbReadExecutor,
  secret: CompanySecretRow,
  actorUserId: string | null | undefined,
  options?: { isCompanyAdmin?: boolean; isLocalImplicitOrInstanceAdmin?: boolean },
): Promise<UserSecretAccessEvaluation> {
  const batch = await evaluateBatchUserSecretAccess(db, secret.companyId, [secret], actorUserId, options);
  const entry = batch.get(secret.id);
  return {
    allowed: entry?.allowed ?? false,
    accessLevel: entry?.accessLevel ?? null,
    isOrphaned: entry?.isOrphaned ?? false,
    canAdminCleanupOrphan: entry?.canAdminCleanupOrphan ?? false,
  };
}

export async function isAgentAuthorizedForRestrictedSecret(
  db: DbReadExecutor,
  companyId: string,
  secret: CompanySecretRow,
  agentId: string,
): Promise<boolean> {
  if (!isRestrictedSecret(secret)) return true;
  const [aclRows, agentTeamIds] = await Promise.all([
    db
      .select({
        subjectType: companySecretAccessMembers.subjectType,
        subjectId: companySecretAccessMembers.subjectId,
      })
      .from(companySecretAccessMembers)
      .where(
        and(
          eq(companySecretAccessMembers.companyId, companyId),
          eq(companySecretAccessMembers.secretId, secret.id),
          inArray(companySecretAccessMembers.subjectType, ["agent", "team"]),
        ),
      ),
    getActorTeamIds(db, companyId, "agent", agentId),
  ]);

  const agentTeamSet = new Set(agentTeamIds);
  if (secret.ownerTeamId && agentTeamSet.has(secret.ownerTeamId)) {
    return true;
  }
  for (const row of aclRows) {
    if (row.subjectType === "agent" && row.subjectId === agentId) return true;
    if (row.subjectType === "team" && agentTeamSet.has(row.subjectId)) return true;
  }
  return false;
}

export async function isTeamAuthorizedForRestrictedSecret(
  db: DbReadExecutor,
  companyId: string,
  secret: CompanySecretRow,
  teamId: string,
): Promise<boolean> {
  if (!isRestrictedSecret(secret)) return true;
  const [activeTeam] = await db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.companyId, companyId), eq(teams.id, teamId), isNull(teams.archivedAt)))
    .limit(1);
  if (!activeTeam) return false;
  if (secret.ownerTeamId === teamId) return true;
  const [row] = await db
    .select({ id: companySecretAccessMembers.id })
    .from(companySecretAccessMembers)
    .where(
      and(
        eq(companySecretAccessMembers.companyId, companyId),
        eq(companySecretAccessMembers.secretId, secret.id),
        eq(companySecretAccessMembers.subjectType, "team"),
        eq(companySecretAccessMembers.subjectId, teamId),
      ),
    )
    .limit(1);
  return Boolean(row);
}

/**
 * Generalized runtime resolution check for restricted (`visibility = 'private'` or `scope = 'team'`) secrets.
 * Enforces anti-confused-deputy intersection: BOTH the executing agent and the active responsible user
 * must be authorized via direct or active-team ACL grants.
 */
export async function assertRestrictedSecretRuntimeAccess(input: {
  db: DbReadExecutor;
  companyId: string;
  secret: CompanySecretRow;
  agentId: string | null;
  actorType?: string | null;
  actorId?: string | null;
  responsibleUserId?: string | null;
  consumerType?: string | null;
  consumerId?: string | null;
}): Promise<void> {
  const { db, companyId, secret } = input;
  if (!isRestrictedSecret(secret)) return;

  const errorCode = secret.scope === "team" ? "secret_team_access_denied" : "secret_access_denied";
  if (secret.scope === "team" && !secret.ownerTeamId) {
    throw forbidden("Team secret has no active owner team", { code: errorCode });
  }

  let effectiveResponsibleUserId = input.responsibleUserId?.trim() || null;
  let unattributedRoutineTeamId: string | null = null;
  if (!effectiveResponsibleUserId && input.consumerType === "routine" && input.consumerId) {
    const [routineRow] = await db
      .select({
        responsibleUserId: routines.responsibleUserId,
        createdByUserId: routines.createdByUserId,
        ownerTeamId: routines.ownerTeamId,
      })
      .from(routines)
      .where(and(eq(routines.companyId, companyId), eq(routines.id, input.consumerId)))
      .limit(1);
    effectiveResponsibleUserId =
      routineRow?.responsibleUserId?.trim() ||
      routineRow?.createdByUserId?.trim() ||
      null;
    if (!effectiveResponsibleUserId && routineRow?.ownerTeamId) {
      unattributedRoutineTeamId = routineRow.ownerTeamId;
    }
  }

  if (input.agentId) {
    const agentAllowed = await isAgentAuthorizedForRestrictedSecret(db, companyId, secret, input.agentId);
    if (!agentAllowed) {
      throw forbidden("Agent is not authorized to access this restricted secret", { code: errorCode });
    }

    if (effectiveResponsibleUserId) {
      const userAccess = await evaluateUserSecretAccess(db, secret, effectiveResponsibleUserId);
      if (!userAccess.allowed) {
        throw forbidden("Responsible user is not authorized to access this restricted secret", { code: errorCode });
      }
      return;
    }

    if (unattributedRoutineTeamId) {
      const teamAllowed = await isTeamAuthorizedForRestrictedSecret(db, companyId, secret, unattributedRoutineTeamId);
      if (!teamAllowed) {
        throw forbidden("Routine owner team is not authorized to access this restricted secret", { code: errorCode });
      }
      return;
    }

    // Legacy compatibility: direct team-secret service calls with an authorized team agent and no user attribution.
    if (secret.scope === "team" && secret.ownerTeamId) {
      return;
    }

    throw forbidden("Restricted secrets require an authorized responsible user context", { code: errorCode });
  }

  if (input.actorType === "user" && input.actorId && input.actorId !== "board") {
    const userAccess = await evaluateUserSecretAccess(db, secret, input.actorId);
    if (!userAccess.allowed) {
      throw forbidden("User is not authorized to access this restricted secret", { code: errorCode });
    }
    return;
  }

  throw forbidden("Restricted secrets require an authorized agent or user context", { code: errorCode });
}

export async function filterAuthorizedRestrictedSecretsForAgentRun(input: {
  db: DbReadExecutor;
  companyId: string;
  secrets: readonly CompanySecretRow[];
  agentId: string;
  responsibleUserId?: string | null;
}): Promise<CompanySecretRow[]> {
  const openSecrets = input.secrets.filter((s) => !isRestrictedSecret(s));
  const restrictedSecrets = input.secrets.filter((s) => isRestrictedSecret(s));
  if (restrictedSecrets.length === 0) return [...openSecrets];

  const responsibleUserId = input.responsibleUserId?.trim() || null;
  const restrictedIds = restrictedSecrets.map((s) => s.id);
  const [aclRows, agentTeamIds, userAccessBySecret] = await Promise.all([
    input.db
      .select()
      .from(companySecretAccessMembers)
      .where(
        and(
          eq(companySecretAccessMembers.companyId, input.companyId),
          inArray(companySecretAccessMembers.secretId, restrictedIds),
          inArray(companySecretAccessMembers.subjectType, ["agent", "team"]),
        ),
      ),
    getActorTeamIds(input.db, input.companyId, "agent", input.agentId),
    responsibleUserId
      ? evaluateBatchUserSecretAccess(input.db, input.companyId, restrictedSecrets, responsibleUserId)
      : Promise.resolve(new Map<string, UserSecretAccessEvaluation & { summary: SecretAccessSummary }>()),
  ]);

  const agentTeamSet = new Set(agentTeamIds);
  const aclBySecret = new Map<string, SecretAccessMemberRow[]>();
  for (const row of aclRows) {
    const list = aclBySecret.get(row.secretId) ?? [];
    list.push(row);
    aclBySecret.set(row.secretId, list);
  }

  const allowedRestricted = restrictedSecrets.filter((secret) => {
    const rows = aclBySecret.get(secret.id) ?? [];
    const agentAllowed =
      Boolean(secret.ownerTeamId && agentTeamSet.has(secret.ownerTeamId)) ||
      rows.some(
        (r) =>
          (r.subjectType === "agent" && r.subjectId === input.agentId) ||
          (r.subjectType === "team" && agentTeamSet.has(r.subjectId)),
      );
    if (!agentAllowed) return false;

    if (responsibleUserId) {
      return Boolean(userAccessBySecret.get(secret.id)?.allowed);
    }
    return secret.scope === "team" && Boolean(secret.ownerTeamId);
  });

  return [...openSecrets, ...allowedRestricted];
}

export async function assertBatchRestrictedSecretsBindable(input: {
  source: DbReadExecutor & Partial<Pick<Db, "insert">>;
  companyId: string;
  secrets: readonly CompanySecretRow[];
  actor?: { userId?: string | null; agentId?: string | null };
  target?: { targetType: string; targetId?: string | null; isNewTarget?: boolean };
  previouslyBoundSecretIds?: ReadonlySet<string>;
  persistAutoGrants?: boolean;
}): Promise<void> {
  const { source, companyId, actor, target, previouslyBoundSecretIds, persistAutoGrants = false } = input;
  if (!actor) return;

  const candidateMap = new Map<string, CompanySecretRow>();
  for (const secret of input.secrets) {
    if (!isRestrictedSecret(secret)) continue;
    const normalizedId = secret.id.toLowerCase();
    if (previouslyBoundSecretIds?.has(normalizedId)) continue;
    if (!candidateMap.has(normalizedId)) {
      candidateMap.set(normalizedId, secret);
    }
  }
  if (candidateMap.size === 0) return;

  const restrictedSecrets = [...candidateMap.values()];
  const restrictedIds = restrictedSecrets.map((s) => s.id);

  const checkAgentIds = new Set<string>();
  if (actor.agentId) checkAgentIds.add(actor.agentId);
  if (target?.targetType === "agent" && target.targetId && !target.isNewTarget) {
    checkAgentIds.add(target.targetId);
  }
  const targetTeamId = target?.targetType === "team" && target.targetId ? target.targetId : null;

  const [aclRows, userAccessBySecret, activeTargetTeamRows, agentTeamMapEntries] = await Promise.all([
    source
      .select({
        secretId: companySecretAccessMembers.secretId,
        subjectType: companySecretAccessMembers.subjectType,
        subjectId: companySecretAccessMembers.subjectId,
      })
      .from(companySecretAccessMembers)
      .where(
        and(
          eq(companySecretAccessMembers.companyId, companyId),
          inArray(companySecretAccessMembers.secretId, restrictedIds),
          inArray(companySecretAccessMembers.subjectType, ["agent", "team"]),
        ),
      ),
    !actor.agentId && actor.userId && actor.userId !== "board"
      ? evaluateBatchUserSecretAccess(source, companyId, restrictedSecrets, actor.userId)
      : Promise.resolve(null),
    targetTeamId
      ? source
          .select({ id: teams.id })
          .from(teams)
          .where(and(eq(teams.companyId, companyId), eq(teams.id, targetTeamId), isNull(teams.archivedAt)))
          .limit(1)
      : Promise.resolve([]),
    Promise.all(
      [...checkAgentIds].map(async (aid) => [aid, new Set(await getActorTeamIds(source, companyId, "agent", aid))] as const),
    ),
  ]);

  const aclBySecret = new Map<string, Array<{ subjectType: string; subjectId: string }>>();
  for (const row of aclRows) {
    const list = aclBySecret.get(row.secretId) ?? [];
    list.push(row);
    aclBySecret.set(row.secretId, list);
  }
  const agentTeamsById = new Map(agentTeamMapEntries);
  const targetTeamIsActive = activeTargetTeamRows.length > 0;

  const isAgentGranted = (secret: CompanySecretRow, agentId: string): boolean => {
    const teamSet = agentTeamsById.get(agentId) ?? new Set<string>();
    if (secret.ownerTeamId && teamSet.has(secret.ownerTeamId)) return true;
    const rows = aclBySecret.get(secret.id) ?? [];
    return rows.some(
      (r) =>
        (r.subjectType === "agent" && r.subjectId === agentId) ||
        (r.subjectType === "team" && teamSet.has(r.subjectId)),
    );
  };

  const isTeamGranted = (secret: CompanySecretRow, teamId: string): boolean => {
    if (!targetTeamIsActive) return false;
    if (secret.ownerTeamId === teamId) return true;
    const rows = aclBySecret.get(secret.id) ?? [];
    return rows.some((r) => r.subjectType === "team" && r.subjectId === teamId);
  };

  const autoGrantRows: Array<typeof companySecretAccessMembers.$inferInsert> = [];

  for (const secret of restrictedSecrets) {
    if (actor.agentId) {
      if (!isAgentGranted(secret, actor.agentId)) {
        throw secret.scope === "team"
          ? forbidden("You must be a member of this team to bind a team secret", { code: "secret_team_access_denied" })
          : notFound("Secret not found");
      }
      if (target?.targetType === "agent") {
        const targetAgentId = target.targetId;
        const targetAgentAllowed =
          !target.isNewTarget &&
          typeof targetAgentId === "string" &&
          targetAgentId.length > 0 &&
          (targetAgentId === actor.agentId || isAgentGranted(secret, targetAgentId));
        if (!targetAgentAllowed) {
          throw forbidden("Agents cannot bind a restricted secret to an unauthorized agent", {
            code: "secret_manage_required",
          });
        }
      }
    } else if (actor.userId && actor.userId !== "board" && userAccessBySecret) {
      const userAccess = userAccessBySecret.get(secret.id);
      if (!userAccess?.allowed) {
        throw secret.scope === "team"
          ? forbidden("You must be a member of this team to bind a team secret", { code: "secret_team_access_denied" })
          : notFound("Secret not found");
      }
      if (userAccess.accessLevel === "use") {
        if (
          target?.targetType === "agent" &&
          (target.isNewTarget || !target.targetId || !isAgentGranted(secret, target.targetId))
        ) {
          throw forbidden(
            "You have 'use' access to this restricted secret and cannot bind it to an agent outside its access list",
            { code: "secret_manage_required" },
          );
        }
        if (target?.targetType === "team" && (!targetTeamId || !isTeamGranted(secret, targetTeamId))) {
          throw forbidden(
            "You have 'use' access to this restricted secret and cannot bind it to a team outside its access list",
            { code: "secret_manage_required" },
          );
        }
      } else if (
        persistAutoGrants &&
        userAccess.accessLevel === "manage" &&
        target?.targetType === "agent" &&
        target.targetId &&
        !target.isNewTarget &&
        typeof source.insert === "function" &&
        !isAgentGranted(secret, target.targetId)
      ) {
        autoGrantRows.push({
          companyId,
          secretId: secret.id,
          subjectType: "agent",
          subjectId: target.targetId,
          accessLevel: "use",
          createdByUserId: actor.userId,
        });
      }
    }
  }

  if (persistAutoGrants && autoGrantRows.length > 0 && typeof source.insert === "function") {
    await source.insert(companySecretAccessMembers).values(autoGrantRows).onConflictDoNothing();
  }
}

