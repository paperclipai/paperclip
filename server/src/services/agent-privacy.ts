import type { Request } from "express";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { inTextArray, inUuidArray, textAsUuid } from "../database-id-filter.js";
import {
  agentAccessMembers,
  agents,
  authUsers,
  companyMemberships,
  instanceUserRoles,
  teamMembers,
  teams,
  type Db,
} from "@paperclipai/db";
import { isUuidLike, type AgentAccessMember, type AgentAccessSubjectType, type AgentVisibility } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import type { AuthorizationActor } from "./authorization.js";
import { actorHasTeamMembershipSql, getActorTeamIds, resolveActorResponsibleUserIds } from "./authorization-read-scope.js";
import { isStandardTrustRequest } from "../routes/agent-person-authz.js";
import { teamService } from "./teams.js";

export type AgentAccessMemberInput = {
  subjectType: AgentAccessSubjectType;
  subjectId: string;
};

export type AgentPrivacyRecord = {
  id: string;
  companyId: string;
  visibility?: string | null;
  privacyOwnerUserId?: string | null;
  ownerTeamId?: string | null;
  createdByUserId?: string | null;
  reportsTo?: string | null;
};

function isPrivilegedBoardActor(actor: AuthorizationActor): boolean {
  if (actor.type !== "board") return false;
  if (actor.source === "local_implicit") return true;
  return Boolean(actor.isInstanceAdmin && !actor.ignoreInstanceAdmin && actor.source !== "cloud_tenant");
}

export function resolveInitialAgentPrivacyOwnerUserId(
  actor: AuthorizationActor,
  existingPrivacyOwnerUserId?: string | null,
): string | null {
  if (existingPrivacyOwnerUserId) return existingPrivacyOwnerUserId;
  if (actor.type === "board" && actor.userId) return actor.userId;
  if (actor.type === "agent") {
    const responsibleUserIds = resolveActorResponsibleUserIds(actor);
    return responsibleUserIds[0] ?? null;
  }
  return null;
}

export async function ensureAgentAccessMember(
  dbOrTx: Pick<Db, "insert">,
  input: {
    companyId: string;
    agentId: string;
    subjectType: AgentAccessSubjectType;
    subjectId: string;
  },
): Promise<void> {
  await dbOrTx
    .insert(agentAccessMembers)
    .values({
      companyId: input.companyId,
      agentId: input.agentId,
      subjectType: input.subjectType,
      subjectId: input.subjectId.trim(),
    })
    .onConflictDoNothing();
}

/**
 * Ensures the target private agent, its privacy owner, and the calling actor
 * (plus any responsible users for an agent actor) remain members of a private
 * agent so an agent or user cannot accidentally lock themselves out.
 */
export async function ensurePrivateAgentSelfLockoutMembers(
  dbOrTx: Pick<Db, "insert">,
  input: {
    companyId: string;
    agentId: string;
    actor: AuthorizationActor;
    privacyOwnerUserId?: string | null;
  },
): Promise<void> {
  const required: AgentAccessMemberInput[] = [
    { subjectType: "agent", subjectId: input.agentId },
  ];
  if (input.privacyOwnerUserId) {
    required.push({ subjectType: "user", subjectId: input.privacyOwnerUserId });
  }
  if (input.actor.type === "board" && input.actor.userId) {
    required.push({ subjectType: "user", subjectId: input.actor.userId });
  }
  if (input.actor.type === "agent") {
    if (input.actor.agentId) {
      required.push({ subjectType: "agent", subjectId: input.actor.agentId });
    }
    for (const userId of resolveActorResponsibleUserIds(input.actor)) {
      required.push({ subjectType: "user", subjectId: userId });
    }
  }

  const seen = new Set<string>();
  const uniqueRows: Array<{
    companyId: string;
    agentId: string;
    subjectType: AgentAccessSubjectType;
    subjectId: string;
  }> = [];
  for (const item of required) {
    const subjectId = item.subjectId.trim();
    if (!subjectId) continue;
    const key = `${item.subjectType}:${subjectId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueRows.push({
      companyId: input.companyId,
      agentId: input.agentId,
      subjectType: item.subjectType,
      subjectId,
    });
  }
  if (uniqueRows.length > 0) {
    await dbOrTx.insert(agentAccessMembers).values(uniqueRows).onConflictDoNothing();
  }
}

export async function validateAndAuthorizeAgentAccessMembers(
  dbOrTx: Db,
  input: {
    companyId: string;
    agentId: string;
    actor: AuthorizationActor;
    members: readonly AgentAccessMemberInput[];
    allowPendingTargetAgentId?: string | null;
  },
): Promise<AgentAccessMemberInput[]> {
  const deduped: AgentAccessMemberInput[] = [];
  const seen = new Set<string>();
  const userIds: string[] = [];
  const agentIds: string[] = [];
  const teamIds: string[] = [];

  for (const raw of input.members) {
    const subjectId = raw.subjectId.trim();
    if (!subjectId) {
      throw unprocessable("Agent access member subjectId is required");
    }
    const key = `${raw.subjectType}:${subjectId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({ subjectType: raw.subjectType, subjectId });
    if (raw.subjectType === "user") userIds.push(subjectId);
    else if (raw.subjectType === "agent") agentIds.push(subjectId);
    else if (raw.subjectType === "team") teamIds.push(subjectId);
  }

  const agentIdsToCheck = agentIds.filter((id) => id !== input.allowPendingTargetAgentId);
  const [existingUsers, existingAgents, activeTeams] = await Promise.all([
    userIds.length > 0
      ? dbOrTx
          .select({ principalId: companyMemberships.principalId })
          .from(companyMemberships)
          .where(
            and(
              eq(companyMemberships.companyId, input.companyId),
              eq(companyMemberships.principalType, "user"),
              inTextArray(companyMemberships.principalId, userIds),
              eq(companyMemberships.status, "active"),
            ),
          )
      : Promise.resolve([]),
    agentIdsToCheck.length > 0
      ? dbOrTx
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.companyId, input.companyId), inUuidArray(agents.id, agentIdsToCheck)))
      : Promise.resolve([]),
    teamIds.length > 0
      ? dbOrTx
          .select({ id: teams.id })
          .from(teams)
          .where(
            and(
              eq(teams.companyId, input.companyId),
              inUuidArray(teams.id, teamIds),
              isNull(teams.archivedAt),
            ),
          )
      : Promise.resolve([]),
  ]);

  if (userIds.length > 0) {
    const existingUserSet = new Set(existingUsers.map((row) => row.principalId));
    for (const userId of userIds) {
      if (!existingUserSet.has(userId)) {
        throw unprocessable("Agent access member must belong to this company");
      }
    }
  }

  if (agentIdsToCheck.length > 0) {
    const existingAgentSet = new Set(existingAgents.map((row) => row.id));
    for (const agentId of agentIdsToCheck) {
      if (!existingAgentSet.has(agentId)) {
        throw unprocessable("Agent access member must belong to this company");
      }
    }
  }

  if (teamIds.length > 0) {
    const activeTeamSet = new Set(activeTeams.map((row) => row.id));
    for (const teamId of teamIds) {
      if (!activeTeamSet.has(teamId)) {
        throw unprocessable("Agent access member must belong to this company");
      }
    }
    await teamService(dbOrTx).assertTeamGrantsAllowed({
      companyId: input.companyId,
      teamIds,
      actor: input.actor,
      target: { resourceType: "agent", resourceId: input.agentId },
    });
  }

  return deduped;
}

export async function syncPrivateAgentAccessMembers(
  dbOrTx: Db,
  input: {
    companyId: string;
    agentId: string;
    visibility: AgentVisibility;
    privacyOwnerUserId?: string | null;
    actor: AuthorizationActor;
    accessMembers?: readonly AgentAccessMemberInput[];
    replace?: boolean;
    allowPendingTargetAgentId?: string | null;
  },
): Promise<void> {
  const validated = input.accessMembers
    ? await validateAndAuthorizeAgentAccessMembers(dbOrTx, {
        companyId: input.companyId,
        agentId: input.agentId,
        actor: input.actor,
        members: input.accessMembers,
        allowPendingTargetAgentId: input.allowPendingTargetAgentId,
      })
    : undefined;

  const runWrites = async (txDb: Db) => {
    if (input.replace) {
      await txDb
        .delete(agentAccessMembers)
        .where(
          and(
            eq(agentAccessMembers.companyId, input.companyId),
            eq(agentAccessMembers.agentId, input.agentId),
          ),
        );
    }

    if (validated && validated.length > 0) {
      await txDb
        .insert(agentAccessMembers)
        .values(
          validated.map((member) => ({
            companyId: input.companyId,
            agentId: input.agentId,
            subjectType: member.subjectType,
            subjectId: member.subjectId,
          })),
        )
        .onConflictDoNothing();
    }

    if (input.visibility === "private") {
      await ensurePrivateAgentSelfLockoutMembers(txDb, {
        companyId: input.companyId,
        agentId: input.agentId,
        actor: input.actor,
        privacyOwnerUserId: input.privacyOwnerUserId,
      });
    }
  };

  if ("nestedIndex" in dbOrTx || typeof dbOrTx.transaction !== "function") {
    await runWrites(dbOrTx);
  } else {
    await dbOrTx.transaction(async (tx) => {
      await runWrites(tx as unknown as Db);
    });
  }
}

export async function enrichAgentAccessMembers(
  db: Db,
  rows: Array<typeof agentAccessMembers.$inferSelect>,
): Promise<AgentAccessMember[]> {
  const userIds = rows.filter((r) => r.subjectType === "user").map((r) => r.subjectId);
  const agentIds = rows.filter((r) => r.subjectType === "agent").map((r) => r.subjectId);
  const teamIds = rows.filter((r) => r.subjectType === "team").map((r) => r.subjectId);

  const [userRows, agentRows, teamRows] = await Promise.all([
    userIds.length > 0
      ? db
          .select({ id: authUsers.id, name: authUsers.name, email: authUsers.email })
          .from(authUsers)
          .where(inTextArray(authUsers.id, userIds))
      : Promise.resolve([]),
    agentIds.length > 0
      ? db
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(inUuidArray(agents.id, agentIds))
      : Promise.resolve([]),
    teamIds.length > 0
      ? db
          .select({ id: teams.id, name: teams.name })
          .from(teams)
          .where(inUuidArray(teams.id, teamIds))
      : Promise.resolve([]),
  ]);

  const userLabels = new Map(userRows.map((u) => [u.id, u.name || u.email || u.id]));
  const agentLabels = new Map(agentRows.map((a) => [a.id, a.name]));
  const teamLabels = new Map(teamRows.map((t) => [t.id, t.name]));

  return rows.map((row) => ({
    id: row.id,
    companyId: row.companyId,
    agentId: row.agentId,
    subjectType: row.subjectType as AgentAccessSubjectType,
    subjectId: row.subjectId,
    createdAt: row.createdAt,
    label:
      row.subjectType === "user"
        ? userLabels.get(row.subjectId) ?? row.subjectId
        : row.subjectType === "team"
          ? teamLabels.get(row.subjectId) ?? row.subjectId
          : agentLabels.get(row.subjectId) ?? row.subjectId,
  }));
}

/** Non-privileged user branch of filterReadableAgentsForPrivacy for statements
 * which must authorize each row's original operator, including write fences.
 * The enclosing query joins agents and checks active company membership. */
export function agentVisibleToUserSql(userId: string | AnyPgColumn) {
  const memberOf = (teamIdColumn: Parameters<typeof actorHasTeamMembershipSql>[0]["teamIdColumn"]) =>
    actorHasTeamMembershipSql({ companyIdColumn: agents.companyId, teamIdColumn, subjectType: "user", subjectId: userId });
  return sql<boolean>`(
    ${agents.visibility} <> 'private' or ${agents.privacyOwnerUserId} = ${userId}
    or (${agents.ownerTeamId} is not null and ${memberOf(agents.ownerTeamId)})
    or exists (
      select 1 from ${agentAccessMembers}
      where ${agentAccessMembers.companyId} = ${agents.companyId} and ${agentAccessMembers.agentId} = ${agents.id}
        and ((${agentAccessMembers.subjectType} = 'user' and ${agentAccessMembers.subjectId} = ${userId})
          or (${agentAccessMembers.subjectType} = 'team' and ${memberOf(textAsUuid(agentAccessMembers.subjectId))}))
    )
  )`;
}

/**
 * Batched privacy filter for private agents. Performs zero DB queries when no
 * candidate agent is marked `visibility === "private"`.
 */
export async function filterReadableAgentsForPrivacy<T extends AgentPrivacyRecord>(
  db: Pick<Db, "select">,
  companyId: string,
  actor: AuthorizationActor,
  agentRows: T[],
): Promise<T[]> {
  const privateRows = agentRows.filter((row) => row.visibility === "private");
  if (privateRows.length === 0) return agentRows;
  if (isPrivilegedBoardActor(actor)) return agentRows;

  const privateIds = privateRows.map((row) => row.id);

  // Collect all principals that must have access.
  type PrincipalSpec = { type: "user" | "agent"; id: string };
  const requiredPrincipals: PrincipalSpec[] = [];
  if (actor.type === "board") {
    if (!actor.userId) {
      return agentRows.filter((row) => row.visibility !== "private");
    }
    requiredPrincipals.push({ type: "user", id: actor.userId });
  } else if (actor.type === "agent") {
    if (!actor.agentId) {
      return agentRows.filter((row) => row.visibility !== "private");
    }
    requiredPrincipals.push({ type: "agent", id: actor.agentId });
    for (const userId of resolveActorResponsibleUserIds(actor)) {
      requiredPrincipals.push({ type: "user", id: userId });
    }
  } else {
    return agentRows.filter((row) => row.visibility !== "private");
  }

  const [memberRows, ...principalTeamLists] = await Promise.all([
    db
      .select({
        agentId: agentAccessMembers.agentId,
        subjectType: agentAccessMembers.subjectType,
        subjectId: agentAccessMembers.subjectId,
      })
      .from(agentAccessMembers)
      .where(
        and(
          eq(agentAccessMembers.companyId, companyId),
          inUuidArray(agentAccessMembers.agentId, privateIds),
        ),
      ),
    ...requiredPrincipals.map((p) => getActorTeamIds(db, companyId, p.type, p.id)),
  ]);

  const directMembersByAgent = new Map<string, Set<string>>();
  const teamMembersByAgent = new Map<string, Set<string>>();
  for (const row of memberRows) {
    if (row.subjectType === "team") {
      let set = teamMembersByAgent.get(row.agentId);
      if (!set) {
        set = new Set();
        teamMembersByAgent.set(row.agentId, set);
      }
      set.add(row.subjectId);
    } else {
      let set = directMembersByAgent.get(row.agentId);
      if (!set) {
        set = new Set();
        directMembersByAgent.set(row.agentId, set);
      }
      set.add(`${row.subjectType}:${row.subjectId}`);
    }
  }

  const principalTeams = requiredPrincipals.map((_, idx) => new Set(principalTeamLists[idx] ?? []));

  const canPrincipalRead = (
    agent: AgentPrivacyRecord,
    principal: PrincipalSpec,
    teamsSet: ReadonlySet<string>,
  ): boolean => {
    if (principal.type === "user" && agent.privacyOwnerUserId === principal.id) {
      return true;
    }
    if (directMembersByAgent.get(agent.id)?.has(`${principal.type}:${principal.id}`)) {
      return true;
    }
    if (agent.ownerTeamId && teamsSet.has(agent.ownerTeamId)) {
      return true;
    }
    const grantedTeams = teamMembersByAgent.get(agent.id);
    if (grantedTeams) {
      for (const teamId of grantedTeams) {
        if (teamsSet.has(teamId)) return true;
      }
    }
    return false;
  };

  return agentRows.filter((row) => {
    if (row.visibility !== "private") return true;
    // An agent can always read itself.
    if (actor.type === "agent" && actor.agentId === row.id) return true;
    return requiredPrincipals.every((principal, idx) =>
      canPrincipalRead(row, principal, principalTeams[idx]!),
    );
  });
}

export async function canActorReadPrivateAgent(
  db: Pick<Db, "select">,
  actor: AuthorizationActor,
  agent: AgentPrivacyRecord,
): Promise<boolean> {
  if (agent.visibility !== "private") return true;
  const visible = await filterReadableAgentsForPrivacy(db, agent.companyId, actor, [agent]);
  return visible.length > 0;
}

async function canBoardUserManageAgentPrivacy(
  db: Db,
  companyId: string,
  userId: string,
  agent: AgentPrivacyRecord,
  options?: { ignoreInstanceAdmin?: boolean; source?: string },
): Promise<boolean> {
  if (userId === agent.privacyOwnerUserId || userId === agent.createdByUserId) {
    return true;
  }
  const checkInstanceAdmin = options?.source !== "cloud_tenant" && !options?.ignoreInstanceAdmin;
  const [instAdminRows, membershipRows, teamLeadRows] = await Promise.all([
    checkInstanceAdmin
      ? db
          .select({ id: instanceUserRoles.id })
          .from(instanceUserRoles)
          .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
          .limit(1)
      : Promise.resolve([]),
    db
      .select({ role: companyMemberships.membershipRole })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, userId),
          eq(companyMemberships.status, "active"),
        ),
      )
      .limit(1),
    agent.ownerTeamId
      ? db
          .select({ id: teamMembers.id })
          .from(teamMembers)
          .where(
            and(
              eq(teamMembers.companyId, companyId),
              eq(teamMembers.teamId, agent.ownerTeamId),
              eq(teamMembers.subjectType, "user"),
              eq(teamMembers.subjectId, userId),
              eq(teamMembers.role, "lead"),
            ),
          )
          .limit(1)
      : Promise.resolve([]),
  ]);
  if (instAdminRows.length > 0) return true;
  if (["owner", "admin"].includes(membershipRows[0]?.role ?? "")) return true;
  if (teamLeadRows.length > 0) return true;
  return false;
}

export async function canActorManageAgentPrivacy(
  db: Db,
  req: Request,
  agent: AgentPrivacyRecord,
): Promise<boolean> {
  const actor = req.actor;
  if (actor.type === "board" && actor.userId) {
    if (isPrivilegedBoardActor(actor)) return true;
    return canBoardUserManageAgentPrivacy(db, agent.companyId, actor.userId, agent, {
      ignoreInstanceAdmin: actor.ignoreInstanceAdmin,
      source: actor.source,
    });
  }
  if (actor.type === "agent" && actor.agentId) {
    // Only a direct manager agent (not the target agent itself) may manage privacy.
    if (agent.reportsTo !== actor.agentId) return false;
    const [isStandardTrust, canRead] = await Promise.all([
      isStandardTrustRequest(db, req, agent.companyId),
      canActorReadPrivateAgent(db, actor, agent),
    ]);
    if (!isStandardTrust || !canRead) return false;
    const responsibleUserIds = resolveActorResponsibleUserIds(actor);
    if (responsibleUserIds.length > 0) {
      const usersNeedingOwnerCheck = agent.privacyOwnerUserId
        ? responsibleUserIds.filter(
            (uid) => uid !== agent.privacyOwnerUserId && uid !== agent.createdByUserId,
          )
        : [];
      const [membershipRows, instAdminRows, teamLeadRows] = await Promise.all([
        db
          .select({
            principalId: companyMemberships.principalId,
            role: companyMemberships.membershipRole,
          })
          .from(companyMemberships)
          .where(
            and(
              eq(companyMemberships.companyId, agent.companyId),
              eq(companyMemberships.principalType, "user"),
              inTextArray(companyMemberships.principalId, responsibleUserIds),
              eq(companyMemberships.status, "active"),
            ),
          ),
        usersNeedingOwnerCheck.length > 0 && !actor.ignoreInstanceAdmin
          ? db
              .select({ userId: instanceUserRoles.userId })
              .from(instanceUserRoles)
              .where(
                and(
                  inTextArray(instanceUserRoles.userId, usersNeedingOwnerCheck),
                  eq(instanceUserRoles.role, "instance_admin"),
                ),
              )
          : Promise.resolve([]),
        usersNeedingOwnerCheck.length > 0 && agent.ownerTeamId
          ? db
              .select({ subjectId: teamMembers.subjectId })
              .from(teamMembers)
              .where(
                and(
                  eq(teamMembers.companyId, agent.companyId),
                  eq(teamMembers.teamId, agent.ownerTeamId),
                  eq(teamMembers.subjectType, "user"),
                  inTextArray(teamMembers.subjectId, usersNeedingOwnerCheck),
                  eq(teamMembers.role, "lead"),
                ),
              )
          : Promise.resolve([]),
      ]);

      const roleByUser = new Map(membershipRows.map((row) => [row.principalId, row.role]));
      const instAdminUsers = new Set(instAdminRows.map((row) => row.userId));
      const teamLeadUsers = new Set(teamLeadRows.map((row) => row.subjectId));

      for (const userId of responsibleUserIds) {
        const role = roleByUser.get(userId);
        if (!roleByUser.has(userId) || role === "viewer") return false;
        // If the agent already has a different privacy owner, require the responsible user
        // to be allowed to manage that agent's privacy (owner/admin/team lead/privacy owner).
        if (
          agent.privacyOwnerUserId &&
          agent.privacyOwnerUserId !== userId &&
          agent.createdByUserId !== userId &&
          !["owner", "admin"].includes(role ?? "") &&
          !instAdminUsers.has(userId) &&
          !teamLeadUsers.has(userId)
        ) {
          return false;
        }
      }
    }
    return true;
  }
  return false;
}

/**
 * Returns true when `targetAgentId` is a non-terminated direct report of
 * `managerAgentId` within `companyId`.
 */
export async function isDirectSubordinateAgent(
  db: Pick<Db, "select"> | null | undefined,
  companyId: string,
  managerAgentId: string | null | undefined,
  targetAgentId: string | null | undefined,
): Promise<boolean> {
  if (
    !db ||
    typeof db.select !== "function" ||
    !managerAgentId ||
    !targetAgentId ||
    managerAgentId === targetAgentId ||
    !isUuidLike(companyId) ||
    !isUuidLike(managerAgentId) ||
    !isUuidLike(targetAgentId)
  ) {
    return false;
  }
  const [row] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.companyId, companyId),
        eq(agents.id, targetAgentId),
        eq(agents.reportsTo, managerAgentId),
        ne(agents.status, "terminated"),
      ),
    )
    .limit(1);
  return Boolean(row);
}
