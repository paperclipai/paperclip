import { and, asc, eq, isNull, ne, sql } from "drizzle-orm";
import { inUuidArray } from "../database-id-filter.js";
import type { Db } from "@paperclipai/db";
import {
  agents,
  companyMemberships,
  instanceUserRoles,
  projects,
  teamMembers,
  teams,
} from "@paperclipai/db";
import {
  LOW_TRUST_REVIEW_PRESET,
  type AddTeamMemberInput,
  type CreateTeamInput,
  type Team,
  type TeamAgentTrustPosture,
  type TeamMember,
  type TeamMemberRole,
  type TeamMemberSubjectType,
  type UpdateTeamInput,
  type UpdateTeamMemberInput,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { authorizationService, type AuthorizationActor } from "./authorization.js";
import { getActorTeamIds, getEffectiveActorTeamIds, resolveActorResponsibleUserIds } from "./authorization-read-scope.js";
import { reconcileAgentsBudgetHolds, reconcileProjectsBudgetHolds } from "./budgets.js";
import { publishLiveEvent } from "./live-events.js";
import {
  areAgentsPositivelyLowTrust,
  autoUnassignLowTrustAssignees,
  findPrivateSubtreeIssueIdsForTeamExposure,
  isActorLowTrustReview,
  isAgentPositivelyLowTrust,
} from "./low-trust-privacy.js";
import {
  assertBatchedTeamGrantsAuthorized,
  DEFAULT_POLICY_HOOK_TIMEOUT_MS,
  evaluateTeamPolicyHook,
  resolveActiveTeamPolicyHook,
  type TeamPolicyHookInput,
  type TeamServiceOptions,
} from "./team-policy-hook.js";
import { isAgentLowTrustPreset, resolveCoreTrustPreset } from "./trust-preset-resolver.js";

export {
  getRegisteredTeamPolicyHook,
  registerTeamPolicyHook,
  type TeamPolicyAction,
  type TeamPolicyDecision,
  type TeamPolicyHook,
  type TeamPolicyHookInput,
  type TeamServiceOptions,
} from "./team-policy-hook.js";

function pgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof record.code === "string") return record.code;
  if (record.cause && typeof record.cause.code === "string") return record.cause.code;
  return undefined;
}

function slugifyTeamName(name: string): string {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 64);
  if (!normalized || !/^[a-z0-9]/.test(normalized)) {
    return `team-${Date.now().toString(36)}`;
  }
  return normalized;
}

function getActorPrincipal(
  actor: AuthorizationActor,
): { subjectType: TeamMemberSubjectType; subjectId: string } | null {
  if (actor.type === "board" && actor.userId) {
    return { subjectType: "user", subjectId: actor.userId };
  }
  if (actor.type === "agent" && actor.agentId) {
    return { subjectType: "agent", subjectId: actor.agentId };
  }
  return null;
}

export function teamService(db: Db, options: TeamServiceOptions = {}) {
  const policyHookTimeoutMs = options.policyHookTimeoutMs ?? DEFAULT_POLICY_HOOK_TIMEOUT_MS;
  const authorization = authorizationService(db);

  async function isCompanyAdmin(actor: AuthorizationActor, companyId: string): Promise<boolean> {
    if (actor.type !== "board") return false;
    if (actor.source === "local_implicit") return true;
    if (!actor.ignoreInstanceAdmin && actor.isInstanceAdmin) return true;
    if (!actor.userId) return false;

    if (!actor.ignoreInstanceAdmin && actor.source !== "cloud_tenant") {
      const [instanceAdmin] = await db
        .select({ id: instanceUserRoles.id })
        .from(instanceUserRoles)
        .where(
          and(
            eq(instanceUserRoles.userId, actor.userId),
            eq(instanceUserRoles.role, "instance_admin"),
          ),
        )
        .limit(1);
      if (instanceAdmin) return true;
    }

    const [membership] = await db
      .select({
        membershipRole: companyMemberships.membershipRole,
        status: companyMemberships.status,
      })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, actor.userId),
          eq(companyMemberships.status, "active"),
        ),
      )
      .limit(1);
    return membership?.membershipRole === "owner" || membership?.membershipRole === "admin";
  }

  async function getActorMembershipRow(
    companyId: string,
    teamId: string,
    actor: AuthorizationActor,
  ) {
    const principal = getActorPrincipal(actor);
    if (!principal) return null;
    const [row] = await db
      .select()
      .from(teamMembers)
      .where(
        and(
          eq(teamMembers.companyId, companyId),
          eq(teamMembers.teamId, teamId),
          eq(teamMembers.subjectType, principal.subjectType),
          eq(teamMembers.subjectId, principal.subjectId),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  async function getArchivedMemberTeamIdsForPrincipal(
    companyId: string,
    archivedTeamIds: string[],
    subjectType: "user" | "agent",
    subjectId: string,
  ): Promise<Set<string>> {
    if (archivedTeamIds.length === 0) return new Set();
    const rows = await db
      .select({ teamId: teamMembers.teamId })
      .from(teamMembers)
      .where(
        and(
          eq(teamMembers.companyId, companyId),
          inUuidArray(teamMembers.teamId, archivedTeamIds),
          eq(teamMembers.subjectType, subjectType),
          eq(teamMembers.subjectId, subjectId),
        ),
      );
    return new Set(rows.map((r) => r.teamId));
  }

  async function getEffectiveArchivedMemberTeamIds(
    companyId: string,
    archivedTeamIds: string[],
    actor: AuthorizationActor,
  ): Promise<Set<string>> {
    const principal = getActorPrincipal(actor);
    if (!principal || archivedTeamIds.length === 0) return new Set();
    const primarySet = await getArchivedMemberTeamIdsForPrincipal(
      companyId,
      archivedTeamIds,
      principal.subjectType,
      principal.subjectId,
    );
    if (primarySet.size === 0 || actor.type !== "agent") return primarySet;
    const responsibleUserIds = resolveActorResponsibleUserIds(actor);
    if (responsibleUserIds.length === 0) return primarySet;
    const userSets = await Promise.all(
      responsibleUserIds.map((uid) =>
        getArchivedMemberTeamIdsForPrincipal(companyId, [...primarySet], "user", uid),
      ),
    );
    return new Set([...primarySet].filter((teamId) => userSets.every((s) => s.has(teamId))));
  }

  async function isActorTeamMember(
    companyId: string,
    team: typeof teams.$inferSelect,
    actor: AuthorizationActor,
  ): Promise<boolean> {
    if (!team.archivedAt) {
      const activeTeamIds = await getEffectiveActorTeamIds(db, companyId, actor);
      return activeTeamIds.includes(team.id);
    }
    const archivedSet = await getEffectiveArchivedMemberTeamIds(companyId, [team.id], actor);
    return archivedSet.has(team.id);
  }

  async function assertActionAuthorized(input: TeamPolicyHookInput): Promise<void> {
    if (
      input.actor.type === "agent" &&
      input.actor.agentId &&
      (await isActorLowTrustReview(db, input.companyId, input.actor))
    ) {
      throw forbidden("Low-trust agents cannot create or manage teams.", {
        code: "low_trust_team_lead_forbidden",
        agentId: input.actor.agentId,
        action: input.action,
      });
    }

    const activePolicyHook = resolveActiveTeamPolicyHook(db, options.policyHook);
    const hookDecision = await evaluateTeamPolicyHook(activePolicyHook, input, policyHookTimeoutMs);
    if (hookDecision !== null && !hookDecision.allowed) {
      throw forbidden(
        hookDecision.reason
          ? `Team policy denied this request (${hookDecision.reason})`
          : "Team policy denied this request",
      );
    }

    if (input.action === "team.create") {
      const decision = await authorization.decide({
        actor: input.actor,
        action: "teams:create",
        resource: { type: "company", companyId: input.companyId },
      });
      if (!decision.allowed) {
        throw forbidden(decision.explanation);
      }
      return;
    }

    if (input.action === "team.archive") {
      if (!(await isCompanyAdmin(input.actor, input.companyId))) {
        throw forbidden("Only a company owner or admin can archive a team");
      }
      return;
    }

    // team.update, team_member.add, team_member.update, team_member.remove, team_grant.add:
    // team lead or company admin
    if (await isCompanyAdmin(input.actor, input.companyId)) {
      return;
    }
    if (input.teamId) {
      const membership = await getActorMembershipRow(input.companyId, input.teamId, input.actor);
      if (membership?.role === "lead") {
        if (input.actor.type === "agent") {
          const responsibleUserIds = resolveActorResponsibleUserIds(input.actor);
          if (responsibleUserIds.length === 0) {
            throw forbidden(
              "An agent lead requires an authorized responsible user to manage team membership or settings",
            );
          }
          for (const responsibleUserId of responsibleUserIds) {
            const responsibleBoardActor: AuthorizationActor = {
              type: "board",
              userId: responsibleUserId,
              companyIds: [input.companyId],
              source: "session",
              ignoreInstanceAdmin: input.actor.ignoreInstanceAdmin,
            };
            const userIsAdmin = await isCompanyAdmin(responsibleBoardActor, input.companyId);
            if (!userIsAdmin) {
              const userMembership = await getActorMembershipRow(
                input.companyId,
                input.teamId,
                responsibleBoardActor,
              );
              if (userMembership?.role !== "lead") {
                throw forbidden(
                  "Responsible user must be a team lead or company admin to manage this team",
                );
              }
            }
          }
        }
        return;
      }
    }
    throw forbidden("Team lead or company admin access is required");
  }

  async function recordBreakGlassRead(
    companyId: string,
    team: typeof teams.$inferSelect,
    actor: AuthorizationActor,
    resourceType: "team" | "team_members",
    resourceId: string,
  ): Promise<void> {
    if (!(await isCompanyAdmin(actor, companyId))) {
      throw forbidden("Break-glass access requires company owner or admin role");
    }

    const leadRows = await db
      .select({
        subjectType: teamMembers.subjectType,
        subjectId: teamMembers.subjectId,
      })
      .from(teamMembers)
      .where(
        and(
          eq(teamMembers.companyId, companyId),
          eq(teamMembers.teamId, team.id),
          eq(teamMembers.role, "lead"),
        ),
      );
    const teamLeadUserIds = leadRows
      .filter((row) => row.subjectType === "user")
      .map((row) => row.subjectId);

    const actorType = actor.type === "agent" ? "agent" : "user";
    const actorId =
      actor.type === "agent"
        ? actor.agentId ?? "unknown-agent"
        : actor.userId ?? "board";

    await logActivity(db, {
      companyId,
      actorType,
      actorId,
      agentId: actor.type === "agent" ? actor.agentId ?? null : null,
      runId: actor.runId ?? null,
      action: "team.break_glass_read",
      entityType: "team",
      entityId: team.id,
      details: {
        teamId: team.id,
        teamSlug: team.slug,
        teamName: team.name,
        resourceType,
        resourceId,
        teamLeadUserIds,
      },
    });

    publishLiveEvent({
      companyId,
      type: "team.break_glass_read",
      payload: {
        teamId: team.id,
        teamSlug: team.slug,
        teamName: team.name,
        resourceType,
        resourceId,
        actorType,
        actorId,
        teamLeadUserIds,
        occurredAt: new Date().toISOString(),
      },
    });
  }

  async function enrichTeams(
    companyId: string,
    rows: Array<typeof teams.$inferSelect>,
    actor: AuthorizationActor,
    breakGlassIds?: ReadonlySet<string>,
  ): Promise<Team[]> {
    if (rows.length === 0) return [];
    const teamIds = rows.map((row) => row.id);
    const principal = getActorPrincipal(actor);

    const [countRows, actorMemberRows, teamAgentRows] = await Promise.all([
      db
        .select({
          teamId: teamMembers.teamId,
          subjectType: teamMembers.subjectType,
          count: sql<number>`count(*)::int`,
        })
        .from(teamMembers)
        .where(and(eq(teamMembers.companyId, companyId), inUuidArray(teamMembers.teamId, teamIds)))
        .groupBy(teamMembers.teamId, teamMembers.subjectType),
      principal
        ? db
            .select({
              teamId: teamMembers.teamId,
              role: teamMembers.role,
            })
            .from(teamMembers)
            .where(
              and(
                eq(teamMembers.companyId, companyId),
                inUuidArray(teamMembers.teamId, teamIds),
                eq(teamMembers.subjectType, principal.subjectType),
                eq(teamMembers.subjectId, principal.subjectId),
              ),
            )
        : Promise.resolve([]),
      db
        .select({
          teamId: teamMembers.teamId,
          subjectId: teamMembers.subjectId,
        })
        .from(teamMembers)
        .where(
          and(
            eq(teamMembers.companyId, companyId),
            inUuidArray(teamMembers.teamId, teamIds),
            eq(teamMembers.subjectType, "agent"),
          ),
        ),
    ]);

    const countsByTeam = new Map<string, { humanCount: number; agentCount: number }>();
    for (const row of countRows) {
      const entry = countsByTeam.get(row.teamId) ?? { humanCount: 0, agentCount: 0 };
      if (row.subjectType === "user") entry.humanCount += row.count;
      else if (row.subjectType === "agent") entry.agentCount += row.count;
      countsByTeam.set(row.teamId, entry);
    }
    const allTeamAgentIds = [...new Set(teamAgentRows.map((row) => row.subjectId))];
    const lowTrustMap =
      allTeamAgentIds.length > 0
        ? await areAgentsPositivelyLowTrust(db, companyId, allTeamAgentIds)
        : new Map<string, boolean>();
    const trustCountsByTeam = new Map<string, { standard: number; lowTrust: number }>();
    for (const row of teamAgentRows) {
      const entry = trustCountsByTeam.get(row.teamId) ?? { standard: 0, lowTrust: 0 };
      if (lowTrustMap.get(row.subjectId) === true) entry.lowTrust += 1;
      else entry.standard += 1;
      trustCountsByTeam.set(row.teamId, entry);
    }
    const roleByTeam = new Map(actorMemberRows.map((row) => [row.teamId, row.role]));

    return rows.map((row) => {
      const counts = countsByTeam.get(row.id) ?? { humanCount: 0, agentCount: 0 };
      const trustCounts = trustCountsByTeam.get(row.id) ?? { standard: 0, lowTrust: 0 };
      const agentTrustPosture: TeamAgentTrustPosture =
        trustCounts.standard === 0 && trustCounts.lowTrust === 0
          ? "empty"
          : trustCounts.standard > 0 && trustCounts.lowTrust > 0
            ? "mixed"
            : trustCounts.lowTrust > 0
              ? "low_trust"
              : "standard";
      return {
        ...row,
        memberCount: counts.humanCount + counts.agentCount,
        humanCount: counts.humanCount,
        agentCount: counts.agentCount,
        agentTrustPosture,
        standardTrustAgentCount: trustCounts.standard,
        lowTrustAgentCount: trustCounts.lowTrust,
        currentActorRole: roleByTeam.get(row.id) ?? null,
        ...(breakGlassIds?.has(row.id) ? { breakGlass: true } : {}),
      };
    });
  }

  return {
    async listTeams(
      companyId: string,
      actor: AuthorizationActor,
      opts?: {
        includeArchived?: boolean;
        breakGlass?: boolean;
        subjectType?: TeamMemberSubjectType;
        subjectId?: string;
      },
    ): Promise<Team[]> {
      const includeArchived = opts?.includeArchived === true;
      const breakGlass = opts?.breakGlass === true;
      const rows = await db
        .select()
        .from(teams)
        .where(
          includeArchived
            ? eq(teams.companyId, companyId)
            : and(eq(teams.companyId, companyId), isNull(teams.archivedAt)),
        )
        .orderBy(asc(teams.name), asc(teams.createdAt));

      if (rows.length === 0) return [];

      const activeTeamIdSet = new Set(await getEffectiveActorTeamIds(db, companyId, actor));
      if (actor.type === "agent" && actor.agentId) {
        const responsibleUserIds = resolveActorResponsibleUserIds(actor);
        if (
          responsibleUserIds.length > 0 &&
          !(await isActorLowTrustReview(db, companyId, actor))
        ) {
          const userTeamSets = await Promise.all(
            responsibleUserIds.map(async (uid) => new Set(await getActorTeamIds(db, companyId, "user", uid))),
          );
          const [first, ...rest] = userTeamSets;
          if (first) {
            for (const teamId of first) {
              if (rest.every((set) => set.has(teamId))) {
                activeTeamIdSet.add(teamId);
              }
            }
          }
        }
      }
      const archivedIds = includeArchived
        ? rows.filter((row) => row.archivedAt !== null).map((row) => row.id)
        : [];
      const archivedMemberTeamIdSet =
        archivedIds.length > 0
          ? await getEffectiveArchivedMemberTeamIds(companyId, archivedIds, actor)
          : new Set<string>();

      const visibleRows: Array<typeof teams.$inferSelect> = [];
      const breakGlassRows: Array<typeof teams.$inferSelect> = [];

      for (const row of rows) {
        const isMember = row.archivedAt
          ? archivedMemberTeamIdSet.has(row.id)
          : activeTeamIdSet.has(row.id);
        if (row.defaultResourceVisibility === "company_open" || isMember) {
          visibleRows.push(row);
        } else if (breakGlass) {
          breakGlassRows.push(row);
        }
      }

      const breakGlassIds = new Set<string>();
      if (breakGlass) {
        if (!(await isCompanyAdmin(actor, companyId))) {
          throw forbidden("Break-glass access requires company owner or admin role");
        }
        for (const row of breakGlassRows) {
          await recordBreakGlassRead(companyId, row, actor, "team", row.id);
          visibleRows.push(row);
          breakGlassIds.add(row.id);
        }
      }

      let filteredRows = visibleRows;
      let subjectRoleByTeam: Map<string, TeamMemberRole> | null = null;
      if (opts?.subjectType && opts?.subjectId) {
        if (filteredRows.length === 0) return [];
        const visibleIds = filteredRows.map((row) => row.id);
        const memberRows = await db
          .select({
            teamId: teamMembers.teamId,
            role: teamMembers.role,
          })
          .from(teamMembers)
          .where(
            and(
              eq(teamMembers.companyId, companyId),
              inUuidArray(teamMembers.teamId, visibleIds),
              eq(teamMembers.subjectType, opts.subjectType),
              eq(teamMembers.subjectId, opts.subjectId),
            ),
          );
        if (memberRows.length === 0) return [];
        subjectRoleByTeam = new Map(memberRows.map((row) => [row.teamId, row.role]));
        filteredRows = filteredRows.filter((row) => subjectRoleByTeam!.has(row.id));
      }

      const enriched = await enrichTeams(companyId, filteredRows, actor, breakGlassIds);
      if (!subjectRoleByTeam) return enriched;
      return enriched.map((team) => ({
        ...team,
        subjectRole: subjectRoleByTeam!.get(team.id) ?? null,
      }));
    },

    async getTeam(
      companyId: string,
      teamId: string,
      actor: AuthorizationActor,
      opts?: { breakGlass?: boolean },
    ): Promise<Team> {
      const [team] = await db
        .select()
        .from(teams)
        .where(and(eq(teams.companyId, companyId), eq(teams.id, teamId)))
        .limit(1);
      if (!team) {
        throw notFound("Team not found");
      }

      const isMember = await isActorTeamMember(companyId, team, actor);
      const breakGlassIds = new Set<string>();
      if (team.defaultResourceVisibility === "team_private" && !isMember) {
        if (opts?.breakGlass === true) {
          await recordBreakGlassRead(companyId, team, actor, "team", team.id);
          breakGlassIds.add(team.id);
        } else {
          throw forbidden("Team is private; membership or audited break-glass access is required");
        }
      }

      const [enriched] = await enrichTeams(companyId, [team], actor, breakGlassIds);
      return enriched!;
    },

    async createTeam(
      companyId: string,
      input: CreateTeamInput,
      actor: AuthorizationActor,
    ): Promise<Team> {
      await assertActionAuthorized({
        action: "team.create",
        actor,
        companyId,
      });

      const slug = input.slug ?? slugifyTeamName(input.name);
      const creatorUserId = actor.type === "board" ? actor.userId ?? null : null;
      const principal = getActorPrincipal(actor);

      let created: typeof teams.$inferSelect;
      try {
        created = await db.transaction(async (tx) => {
          const [team] = await tx
            .insert(teams)
            .values({
              companyId,
              slug,
              name: input.name,
              description: input.description ?? null,
              icon: input.icon ?? null,
              color: input.color ?? null,
              defaultResourceVisibility: input.defaultResourceVisibility ?? "team_private",
              createdByUserId: creatorUserId,
            })
            .returning();
          if (!team) {
            throw new Error("Failed to create team");
          }

          if (principal) {
            await tx.insert(teamMembers).values({
              companyId,
              teamId: team.id,
              subjectType: principal.subjectType,
              subjectId: principal.subjectId,
              role: "lead",
              createdByUserId: creatorUserId,
            });
          }

          return team;
        });
      } catch (err) {
        if (pgErrorCode(err) === "23505") {
          throw conflict(`A team with slug "${slug}" already exists in this company`);
        }
        throw err;
      }

      const agentCount = principal?.subjectType === "agent" ? 1 : 0;
      return {
        ...created,
        memberCount: principal ? 1 : 0,
        humanCount: principal?.subjectType === "user" ? 1 : 0,
        agentCount,
        agentTrustPosture: agentCount > 0 ? "standard" : "empty",
        standardTrustAgentCount: agentCount,
        lowTrustAgentCount: 0,
        currentActorRole: principal ? "lead" : null,
      };
    },

    async updateTeam(
      companyId: string,
      teamId: string,
      input: UpdateTeamInput,
      actor: AuthorizationActor,
    ): Promise<Team> {
      const [existing] = await db
        .select()
        .from(teams)
        .where(and(eq(teams.companyId, companyId), eq(teams.id, teamId)))
        .limit(1);
      if (!existing) {
        throw notFound("Team not found");
      }
      if (existing.archivedAt) {
        throw conflict("Archived teams cannot be updated");
      }

      await assertActionAuthorized({
        action: "team.update",
        actor,
        companyId,
        teamId,
      });

      const patch: Partial<typeof teams.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (input.name !== undefined) patch.name = input.name;
      if (input.slug !== undefined) patch.slug = input.slug;
      if (input.description !== undefined) patch.description = input.description;
      if (input.icon !== undefined) patch.icon = input.icon;
      if (input.color !== undefined) patch.color = input.color;
      if (input.defaultResourceVisibility !== undefined) {
        patch.defaultResourceVisibility = input.defaultResourceVisibility;
      }

      let updated: typeof teams.$inferSelect;
      try {
        const [row] = await db
          .update(teams)
          .set(patch)
          .where(and(eq(teams.companyId, companyId), eq(teams.id, teamId)))
          .returning();
        if (!row) throw notFound("Team not found");
        updated = row;
      } catch (err) {
        if (pgErrorCode(err) === "23505") {
          throw conflict(`A team with slug "${input.slug}" already exists in this company`);
        }
        throw err;
      }

      const [enriched] = await enrichTeams(companyId, [updated], actor);
      return enriched!;
    },

    async archiveTeam(
      companyId: string,
      teamId: string,
      actor: AuthorizationActor,
    ): Promise<Team> {
      const [existing] = await db
        .select()
        .from(teams)
        .where(and(eq(teams.companyId, companyId), eq(teams.id, teamId)))
        .limit(1);
      if (!existing) {
        throw notFound("Team not found");
      }

      await assertActionAuthorized({
        action: "team.archive",
        actor,
        companyId,
        teamId,
      });

      if (existing.archivedAt) {
        const [enriched] = await enrichTeams(companyId, [existing], actor);
        return enriched!;
      }

      const now = new Date();
      const [archived] = await db
        .update(teams)
        .set({ archivedAt: now, updatedAt: now })
        .where(and(eq(teams.companyId, companyId), eq(teams.id, teamId)))
        .returning();
      if (!archived) throw notFound("Team not found");

      const [memberAgents, ownedAgents, ownedProjects] = await Promise.all([
        db
          .select({ subjectId: teamMembers.subjectId })
          .from(teamMembers)
          .where(
            and(
              eq(teamMembers.companyId, companyId),
              eq(teamMembers.teamId, teamId),
              eq(teamMembers.subjectType, "agent"),
            ),
          ),
        db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), eq(agents.ownerTeamId, teamId))),
        db
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.companyId, companyId), eq(projects.ownerTeamId, teamId))),
      ]);
      const affectedAgentIds = [
        ...new Set([...memberAgents.map((row) => row.subjectId), ...ownedAgents.map((row) => row.id)]),
      ];
      if (affectedAgentIds.length > 0) {
        await reconcileAgentsBudgetHolds(db, companyId, affectedAgentIds).catch((err) => {
          logger.warn({ err, companyId, teamId }, "failed to reconcile agent budget holds after team archive");
        });
      }
      const affectedProjectIds = [...new Set(ownedProjects.map((row) => row.id))];
      if (affectedProjectIds.length > 0) {
        await reconcileProjectsBudgetHolds(db, companyId, affectedProjectIds).catch((err) => {
          logger.warn({ err, companyId, teamId }, "failed to reconcile project budget holds after team archive");
        });
      }

      const [enriched] = await enrichTeams(companyId, [archived], actor);
      return enriched!;
    },

    async listTeamMembers(
      companyId: string,
      teamId: string,
      actor: AuthorizationActor,
      opts?: { breakGlass?: boolean },
    ): Promise<TeamMember[]> {
      const [team] = await db
        .select()
        .from(teams)
        .where(and(eq(teams.companyId, companyId), eq(teams.id, teamId)))
        .limit(1);
      if (!team) {
        throw notFound("Team not found");
      }

      const isMember = await isActorTeamMember(companyId, team, actor);
      if (team.defaultResourceVisibility === "team_private" && !isMember) {
        if (opts?.breakGlass === true) {
          await recordBreakGlassRead(companyId, team, actor, "team_members", team.id);
        } else {
          throw forbidden("Team is private; membership or audited break-glass access is required");
        }
      }

      return db
        .select()
        .from(teamMembers)
        .where(and(eq(teamMembers.companyId, companyId), eq(teamMembers.teamId, teamId)))
        .orderBy(asc(teamMembers.createdAt), asc(teamMembers.id));
    },

    async addTeamMember(
      companyId: string,
      teamId: string,
      input: AddTeamMemberInput,
      actor: AuthorizationActor,
    ): Promise<TeamMember> {
      const [team] = await db
        .select()
        .from(teams)
        .where(and(eq(teams.companyId, companyId), eq(teams.id, teamId)))
        .limit(1);
      if (!team) {
        throw notFound("Team not found");
      }
      if (team.archivedAt) {
        throw conflict("Cannot add members to an archived team");
      }

      const role: TeamMemberRole = input.role ?? "member";
      await assertActionAuthorized({
        action: "team_member.add",
        actor,
        companyId,
        teamId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        role,
      });

      const createdByUserId = actor.type === "board" ? actor.userId ?? null : null;

      try {
        return await db.transaction(async (tx) => {
          let addedStandardTrustAgent = false;
          if (input.subjectType === "agent") {
            // Lock agent row first, then team row FOR UPDATE to match agents.ts
            // lock ordering (deadlock-free) and serialize concurrent mixed-trust adds.
            const [agent] = await tx
              .select({
                id: agents.id,
                companyId: agents.companyId,
                status: agents.status,
                permissions: agents.permissions,
              })
              .from(agents)
              .where(and(eq(agents.companyId, companyId), eq(agents.id, input.subjectId)))
              .for("update");
            if (!agent || agent.status === "terminated") {
              throw notFound("Agent not found");
            }

            const [lockedTeam] = await tx
              .select({ id: teams.id, archivedAt: teams.archivedAt })
              .from(teams)
              .where(and(eq(teams.companyId, companyId), eq(teams.id, teamId)))
              .for("update");
            if (!lockedTeam) {
              throw notFound("Team not found");
            }
            if (lockedTeam.archivedAt) {
              throw conflict("Cannot add members to an archived team");
            }

            const trustPreset = resolveCoreTrustPreset({
              companyId,
              agent: { companyId, permissions: agent.permissions },
            });
            const isLowTrust =
              trustPreset.kind === "low_trust_review" ||
              trustPreset.sourcePresets.agent === LOW_TRUST_REVIEW_PRESET;

            if (isLowTrust && role === "lead") {
              throw forbidden("Low-trust agents cannot be assigned the team lead role.", {
                code: "low_trust_team_lead_forbidden",
                agentId: input.subjectId,
                teamId,
              });
            }

            const existingTeamAgents = await tx
              .select({ subjectId: teamMembers.subjectId })
              .from(teamMembers)
              .where(
                and(
                  eq(teamMembers.companyId, companyId),
                  eq(teamMembers.teamId, teamId),
                  eq(teamMembers.subjectType, "agent"),
                  ne(teamMembers.subjectId, input.subjectId),
                ),
              );
            if (existingTeamAgents.length > 0) {
              const existingAgentIds = [...new Set(existingTeamAgents.map((row) => row.subjectId))];
              const lowTrustMap = await areAgentsPositivelyLowTrust(tx, companyId, existingAgentIds);
              if (isLowTrust && existingAgentIds.some((id) => !lowTrustMap.get(id))) {
                throw conflict(
                  "Low-trust agents cannot join a team that includes standard-trust agents. Create a separate team for low-trust agents.",
                  {
                    code: "low_trust_team_mixed_trust_conflict",
                    teamId,
                    agentId: input.subjectId,
                  },
                );
              }
              if (!isLowTrust && existingAgentIds.some((id) => lowTrustMap.get(id) === true)) {
                throw conflict(
                  "Standard-trust agents cannot join a team that includes low-trust agents, because doing so would block low-trust agents from writing to the team's projects and databases. Share specific reviewed tasks instead.",
                  {
                    code: "low_trust_team_mixed_trust_conflict",
                    teamId,
                    agentId: input.subjectId,
                  },
                );
              }
            }

            if (isLowTrust) {
              const activeTeams = await tx
                .select({ teamId: teamMembers.teamId })
                .from(teamMembers)
                .innerJoin(
                  teams,
                  and(eq(teams.id, teamMembers.teamId), eq(teams.companyId, teamMembers.companyId)),
                )
                .where(
                  and(
                    eq(teamMembers.companyId, companyId),
                    eq(teamMembers.subjectType, "agent"),
                    eq(teamMembers.subjectId, input.subjectId),
                    isNull(teams.archivedAt),
                  ),
                );
              if (activeTeams.some((row) => row.teamId !== teamId)) {
                throw conflict(
                  "Agents with the low_trust_review trust preset can belong to at most one active team",
                  {
                    code: "low_trust_agent_single_team_limit",
                    agentId: input.subjectId,
                    existingTeamIds: activeTeams.map((row) => row.teamId),
                  },
                );
              }
            } else {
              addedStandardTrustAgent = true;
            }
          } else {
            const [membership] = await tx
              .select({ id: companyMemberships.id })
              .from(companyMemberships)
              .where(
                and(
                  eq(companyMemberships.companyId, companyId),
                  eq(companyMemberships.principalType, "user"),
                  eq(companyMemberships.principalId, input.subjectId),
                  eq(companyMemberships.status, "active"),
                ),
              )
              .limit(1);
            if (!membership) {
              throw unprocessable("User must be an active member of this company");
            }
          }

          const [inserted] = await tx
            .insert(teamMembers)
            .values({
              companyId,
              teamId,
              subjectType: input.subjectType,
              subjectId: input.subjectId,
              role,
              createdByUserId,
            })
            .returning();
          if (!inserted) {
            throw new Error("Failed to add team member");
          }

          if (addedStandardTrustAgent) {
            const affectedIssueIds = await findPrivateSubtreeIssueIdsForTeamExposure(
              tx,
              companyId,
              teamId,
            );
            if (affectedIssueIds.length > 0) {
              const actorType = actor.type === "agent" ? "agent" : "user";
              const actorId =
                actor.type === "agent"
                  ? actor.agentId ?? "unknown-agent"
                  : actor.userId ?? "board";
              await autoUnassignLowTrustAssignees(tx, companyId, affectedIssueIds, {
                actorType,
                actorId,
                agentId: actor.type === "agent" ? actor.agentId ?? null : null,
                runId: actor.runId ?? null,
                reason: "team_member_standard_agent_added",
              });
            }
          }

          return inserted;
        });
      } catch (err) {
        if (pgErrorCode(err) === "23505") {
          throw conflict("Subject is already a member of this team");
        }
        throw err;
      }
    },

    async updateTeamMemberRole(
      companyId: string,
      teamId: string,
      memberId: string,
      input: UpdateTeamMemberInput,
      actor: AuthorizationActor,
    ): Promise<TeamMember> {
      const [existing] = await db
        .select()
        .from(teamMembers)
        .where(
          and(
            eq(teamMembers.companyId, companyId),
            eq(teamMembers.teamId, teamId),
            eq(teamMembers.id, memberId),
          ),
        )
        .limit(1);
      if (!existing) {
        throw notFound("Team member not found");
      }

      await assertActionAuthorized({
        action: "team_member.update",
        actor,
        companyId,
        teamId,
        memberId,
        subjectType: existing.subjectType,
        subjectId: existing.subjectId,
        role: input.role,
      });

      const updated = await db.transaction(async (tx) => {
        if (existing.subjectType === "agent") {
          // Lock agent row first, then team row FOR UPDATE to match addTeamMember
          // and agents.ts updatePermissions lock ordering and serialize against
          // concurrent trust-preset switches to low_trust_review.
          const [agent] = await tx
            .select({
              id: agents.id,
              companyId: agents.companyId,
              permissions: agents.permissions,
            })
            .from(agents)
            .where(and(eq(agents.companyId, companyId), eq(agents.id, existing.subjectId)))
            .for("update");
          await tx
            .select({ id: teams.id })
            .from(teams)
            .where(and(eq(teams.companyId, companyId), eq(teams.id, teamId)))
            .for("update");
          if (agent && input.role === "lead") {
            const trustPreset = resolveCoreTrustPreset({
              companyId,
              agent: { companyId, permissions: agent.permissions },
            });
            const isLowTrust =
              trustPreset.kind === "low_trust_review" ||
              trustPreset.sourcePresets.agent === LOW_TRUST_REVIEW_PRESET;
            if (isLowTrust) {
              throw forbidden("Low-trust agents cannot be assigned the team lead role.", {
                code: "low_trust_team_lead_forbidden",
                agentId: existing.subjectId,
                teamId,
              });
            }
          }
        }

        const [row] = await tx
          .update(teamMembers)
          .set({ role: input.role })
          .where(
            and(
              eq(teamMembers.companyId, companyId),
              eq(teamMembers.teamId, teamId),
              eq(teamMembers.id, memberId),
            ),
          )
          .returning();
        return row;
      });
      if (!updated) throw notFound("Team member not found");
      return updated;
    },

    async removeTeamMember(
      companyId: string,
      teamId: string,
      memberId: string,
      actor: AuthorizationActor,
    ): Promise<TeamMember> {
      const [existing] = await db
        .select()
        .from(teamMembers)
        .where(
          and(
            eq(teamMembers.companyId, companyId),
            eq(teamMembers.teamId, teamId),
            eq(teamMembers.id, memberId),
          ),
        )
        .limit(1);
      if (!existing) {
        throw notFound("Team member not found");
      }

      await assertActionAuthorized({
        action: "team_member.remove",
        actor,
        companyId,
        teamId,
        memberId,
        subjectType: existing.subjectType,
        subjectId: existing.subjectId,
        role: existing.role,
      });

      const [deleted] = await db
        .delete(teamMembers)
        .where(
          and(
            eq(teamMembers.companyId, companyId),
            eq(teamMembers.teamId, teamId),
            eq(teamMembers.id, memberId),
          ),
        )
        .returning();
      if (!deleted) throw notFound("Team member not found");
      if (deleted.subjectType === "agent") {
        await reconcileAgentsBudgetHolds(db, companyId, [deleted.subjectId]).catch((err) => {
          logger.warn(
            { err, companyId, teamId, agentId: deleted.subjectId },
            "failed to reconcile agent budget hold after team member removal",
          );
        });
      }
      return deleted;
    },

    async assertTeamGrantAllowed(input: {
      companyId: string;
      teamId: string;
      actor: AuthorizationActor;
      target?: Record<string, unknown> | null;
    }): Promise<void> {
      await assertActionAuthorized({
        action: "team_grant.add",
        actor: input.actor,
        companyId: input.companyId,
        teamId: input.teamId,
        target: input.target ?? null,
      });
    },

    async assertTeamGrantsAllowed(input: {
      companyId: string;
      teamIds: readonly string[];
      actor: AuthorizationActor;
      target?: Record<string, unknown> | null;
    }): Promise<void> {
      await assertBatchedTeamGrantsAuthorized({
        db,
        companyId: input.companyId,
        teamIds: input.teamIds,
        actor: input.actor,
        target: input.target,
        policyHook: resolveActiveTeamPolicyHook(db, options.policyHook),
        policyHookTimeoutMs,
        isCompanyAdmin,
      });
    },
  };
}
