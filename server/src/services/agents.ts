import { assertAgentInteraction } from "./agent-interaction-policy.js";
import { notifyAttentionRetentionWork } from "./retention-work-notifications.js";
import { type BudgetServiceHooks } from "./budgets.js";

import { and, desc, eq, gte, isNotNull, isNull, lt, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, agentConfigRevisions, agentApiKeys, costEvents, heartbeatRuns, teamMembers, teams } from "@paperclipai/db";
import {
  getAgentWorkEligibility,
  isUuidLike,
  LOW_TRUST_REVIEW_PRESET,
  normalizeAgentApiKeyScope,
  normalizeAgentUrlKey,
  type AgentApiKeyScope,
} from "@paperclipai/shared";

import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { inUuidArray } from "../database-id-filter.js";
import { accessService } from "./access.js";
import { invalidateMembershipReadCache, invalidatePermissionGrantReadCache } from "./membership-read-cache.js";

import { preserveAgentInteractionPermissions } from "../lib/agent-interaction-permissions.js";
import {
  assertHumanOnlyRecordDatabasePermissionGrant,
  normalizeAgentPermissions,
} from "../lib/agent-permissions.js";
import { logActivitiesBatch } from "./activity-log.js";
import {
  areAgentsPositivelyLowTrust,
  autoUnassignLowTrustAssignees,
  findPrivateSubtreeIssueIdsForAgentExposure,
  findPrivateSubtreeIssueIdsForTeamExposure,
} from "./low-trust-privacy.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";

import {
  agentRecordQueries,
  hashToken,
  createToken,
  containsRedactedMarker,
  configPatchFromSnapshot,
} from "../lib/agent-records.js";
import { createAgentLifecycle } from "./agent-lifecycle.js";
import { readAgentReportingChain } from "../lib/agent-reporting-chain.js";

export { hasAgentShortnameCollision, deduplicateAgentName } from "../lib/agent-records.js";

export interface OrgAgentNode extends Record<string, unknown> {
  id: string;
  companyId: string;
  name: string;
  role: string;
  status: string;
  visibility?: string;
  privacyOwnerUserId?: string | null;
  ownerTeamId?: string | null;
  reports: OrgAgentNode[];
}

export function agentService(db: Db, budgetHooks: BudgetServiceHooks = {}) {
  const {
    normalizeAgentRows,
    listCompanyOrgAgentRows,
    listCompanyAgentEligibilityRows,
    getById,
    getRestrictedById,
    getScopeById,
    getRuntimeScopeById,
    getSkillConfigById,
    getIdentityById,
  } = agentRecordQueries(db);
  const updateAgent = (...args: Parameters<ReturnType<typeof createAgentLifecycle>["updateConfiguration"]>) =>
    createAgentLifecycle(db, budgetHooks).updateConfiguration(...args);
  return {
    list: async (companyId: string, options?: { includeTerminated?: boolean }) => {
      const includeTerminated = Boolean(options?.includeTerminated);
      const now = new Date();
      const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
      const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
      const monthlySpend = db.$with("monthly_spend").as(
        db
          .select({
            agentId: costEvents.agentId,
            monthlySpentCents: sql<number>`coalesce(sum(${costEvents.costCents}), 0)::double precision`.as("monthly_spent_cents"),
          })
          .from(costEvents)
          .where(
            and(
              eq(costEvents.companyId, companyId),
              isNotNull(costEvents.agentId),
              gte(costEvents.occurredAt, monthStart),
              lt(costEvents.occurredAt, monthEnd),
            ),
          )
          .groupBy(costEvents.agentId),
      );

      const joinCondition = includeTerminated
        ? eq(monthlySpend.agentId, agents.id)
        : and(eq(monthlySpend.agentId, agents.id), ne(agents.status, "terminated"));

      const allCompanyRows = await db
        .with(monthlySpend)
        .select({
          id: agents.id,
          companyId: agents.companyId,
          name: agents.name,
          role: agents.role,
          title: agents.title,
          icon: agents.icon,
          appearance: includeTerminated
            ? agents.appearance
            : sql<typeof agents.$inferSelect.appearance>`case when ${agents.status} = 'terminated' then null else ${agents.appearance} end`,
          status: agents.status,
          lifecycleState: agents.lifecycleState,
          lifecycleHolds: agents.lifecycleHolds,
          lifecycleVersion: agents.lifecycleVersion,
          lifecycleError: agents.lifecycleError,
          reportsTo: agents.reportsTo,
          capabilities: includeTerminated
            ? agents.capabilities
            : sql<string | null>`case when ${agents.status} = 'terminated' then null else ${agents.capabilities} end`,
          adapterType: agents.adapterType,
          adapterConfig: includeTerminated
            ? agents.adapterConfig
            : sql<Record<string, unknown>>`case when ${agents.status} = 'terminated' then '{}'::jsonb else ${agents.adapterConfig} end`,
          runtimeConfig: includeTerminated
            ? agents.runtimeConfig
            : sql<Record<string, unknown>>`case when ${agents.status} = 'terminated' then '{}'::jsonb else ${agents.runtimeConfig} end`,
          defaultEnvironmentId: agents.defaultEnvironmentId,
          ownerTeamId: agents.ownerTeamId,
          visibility: agents.visibility,
          privacyOwnerUserId: agents.privacyOwnerUserId,
          budgetMonthlyCents: agents.budgetMonthlyCents,
          spendMonthUtc: agents.spendMonthUtc,
          spentMonthlyCents: sql<number>`coalesce(${monthlySpend.monthlySpentCents}, 0)::double precision`,
          pauseReason: agents.pauseReason,
          pausedAt: agents.pausedAt,
          errorReason: agents.errorReason,
          permissions: includeTerminated
            ? agents.permissions
            : sql<Record<string, unknown>>`case when ${agents.status} = 'terminated' then '{}'::jsonb else ${agents.permissions} end`,
          lastHeartbeatAt: agents.lastHeartbeatAt,
          metadata: includeTerminated
            ? agents.metadata
            : sql<Record<string, unknown> | null>`case when ${agents.status} = 'terminated' then null else ${agents.metadata} end`,
          createdByUserId: agents.createdByUserId,
          createdAt: agents.createdAt,
          updatedAt: agents.updatedAt,
        })
        .from(agents)
        .leftJoin(monthlySpend, joinCondition)
        .where(eq(agents.companyId, companyId));

      const rows = (includeTerminated
        ? allCompanyRows
        : allCompanyRows.filter((row) => row.status !== "terminated")
      ).map((row) => ({
        ...row,
        spentMonthlyCents: Number(row.spentMonthlyCents ?? 0),
      })) as unknown as (typeof agents.$inferSelect)[];

      return normalizeAgentRows(rows, allCompanyRows);
    },

    getById,
    getRestrictedById,
    getScopeById,
    getRuntimeScopeById,
    getSkillConfigById,
    getIdentityById,

    updatePermissions: async (
      id: string,
      permissions: Record<string, unknown> & { canCreateAgents: boolean },
      options?: {
        actorAgentId?: string | null;
        syncGrants?: {
          grantedByUserId: string | null;
          canCreateAgents?: boolean;
          canCreateSkills?: boolean;
          canAssignTasks?: boolean;
          actorCanCreateSkills?: boolean;
        };
      },
    ) => {
      const existing = await getById(id);
      if (!existing) return null;
      if (existing.status === "pending_approval") {
        throw conflict("Pending approval agent permissions cannot be changed before approval", {
          code: "pending_approval_agent_config_frozen",
          agentId: id,
          fields: ["permissions"],
        });
      }

      const updated = await db.transaction(async tx => {
        await assertAgentInteraction(tx, { companyId: existing.companyId, actorAgentId: options?.actorAgentId,
          operation: "configure", targetAgentId: id, lock: "update" });
        const [current] = await tx.select().from(agents).where(eq(agents.id, id)).for("update");
        if (!current) return null;
        if (current.status === "pending_approval") throw conflict("Pending approval agent permissions cannot be changed before approval");
        assertHumanOnlyRecordDatabasePermissionGrant({
          actorType: options?.actorAgentId ? "agent" : "board",
          requestedPermissions: permissions,
          savedPermissions: current.permissions,
          role: current.role,
        });
        const previousPermissions = normalizeAgentPermissions(current.permissions, { role: current.role });
        if (
          options?.syncGrants?.canCreateSkills === true &&
          !previousPermissions.canCreateSkills &&
          options.syncGrants.actorCanCreateSkills === false
        ) {
          throw forbidden("Only an actor with skill creation authority can enable skill creation");
        }
        const protectedPermissions = preserveAgentInteractionPermissions(current.permissions, permissions);
        const nextPermissions = normalizeAgentPermissions(
          { ...current.permissions, ...protectedPermissions },
          { role: current.role },
        );
        const wasLowTrust =
          resolveCoreTrustPreset({
            companyId: current.companyId,
            agent: { companyId: current.companyId, permissions: current.permissions },
          }).sourcePresets.agent === LOW_TRUST_REVIEW_PRESET ||
          resolveCoreTrustPreset({
            companyId: current.companyId,
            agent: { companyId: current.companyId, permissions: current.permissions },
          }).kind === "low_trust_review";
        const trustResolution = resolveCoreTrustPreset({
          companyId: current.companyId,
          agent: { companyId: current.companyId, permissions: nextPermissions },
        });
        const willBeLowTrust =
          trustResolution.kind === "low_trust_review" ||
          trustResolution.sourcePresets.agent === LOW_TRUST_REVIEW_PRESET;
        if (!wasLowTrust && willBeLowTrust) {
          nextPermissions.canManageRecordDatabases = false;
        }

        let activeTeamIds: string[] = [];
        if (willBeLowTrust || wasLowTrust) {
          const activeTeams = await tx
            .select({ teamId: teamMembers.teamId, role: teamMembers.role })
            .from(teamMembers)
            .innerJoin(
              teams,
              and(eq(teams.id, teamMembers.teamId), eq(teams.companyId, teamMembers.companyId)),
            )
            .where(
              and(
                eq(teamMembers.companyId, current.companyId),
                eq(teamMembers.subjectType, "agent"),
                eq(teamMembers.subjectId, current.id),
                isNull(teams.archivedAt),
              ),
            );
          activeTeamIds = [...new Set(activeTeams.map((row) => row.teamId))].sort();
          if (activeTeamIds.length > 0) {
            await tx
              .select({ id: teams.id })
              .from(teams)
              .where(and(eq(teams.companyId, current.companyId), inUuidArray(teams.id, activeTeamIds)))
              .for("update");
          }

          if (willBeLowTrust) {
            if (activeTeamIds.length > 1) {
              throw conflict(
                "Agents with the low_trust_review trust preset can belong to at most one active team",
                {
                  code: "low_trust_agent_single_team_limit",
                  agentId: current.id,
                  activeTeamCount: activeTeamIds.length,
                },
              );
            }
            if (activeTeamIds.length === 1) {
              const peerMembers = await tx
                .select({ subjectId: teamMembers.subjectId })
                .from(teamMembers)
                .where(
                  and(
                    eq(teamMembers.companyId, current.companyId),
                    eq(teamMembers.teamId, activeTeamIds[0]!),
                    eq(teamMembers.subjectType, "agent"),
                    ne(teamMembers.subjectId, current.id),
                  ),
                );
              if (peerMembers.length > 0) {
                const peerIds = [...new Set(peerMembers.map((row) => row.subjectId))];
                const lowTrustMap = await areAgentsPositivelyLowTrust(tx, current.companyId, peerIds);
                if (peerIds.some((peerId) => !lowTrustMap.get(peerId))) {
                  throw conflict(
                    "Remove this agent from its team before switching to low-trust review, because the team includes standard-trust agents.",
                    {
                      code: "low_trust_team_mixed_trust_conflict",
                      agentId: current.id,
                      teamId: activeTeamIds[0]!,
                    },
                  );
                }
              }
            }
            // Automatically demote low-trust agent from lead -> member on any team membership.
            const leadMemberships = await tx
              .update(teamMembers)
              .set({ role: "member" })
              .where(
                and(
                  eq(teamMembers.companyId, current.companyId),
                  eq(teamMembers.subjectType, "agent"),
                  eq(teamMembers.subjectId, current.id),
                  eq(teamMembers.role, "lead"),
                ),
              )
              .returning({ id: teamMembers.id, teamId: teamMembers.teamId });
            if (leadMemberships.length > 0) {
              await logActivitiesBatch(
                tx as unknown as Db,
                leadMemberships.map((row) => ({
                  companyId: current.companyId,
                  actorType: options?.actorAgentId ? "agent" : "user",
                  actorId: options?.actorAgentId ?? "board",
                  agentId: options?.actorAgentId ?? null,
                  action: "team_member.low_trust_lead_demoted",
                  entityType: "team",
                  entityId: row.teamId,
                  details: {
                    teamId: row.teamId,
                    memberId: row.id,
                    agentId: current.id,
                    previousRole: "lead",
                    role: "member",
                  },
                })),
              );
            }
          } else if (wasLowTrust && !willBeLowTrust && activeTeamIds.length > 0) {
            const peerMembers = await tx
              .select({ subjectId: teamMembers.subjectId, teamId: teamMembers.teamId })
              .from(teamMembers)
              .where(
                and(
                  eq(teamMembers.companyId, current.companyId),
                  inUuidArray(teamMembers.teamId, activeTeamIds),
                  eq(teamMembers.subjectType, "agent"),
                  ne(teamMembers.subjectId, current.id),
                ),
              );
            if (peerMembers.length > 0) {
              const peerIds = [...new Set(peerMembers.map((row) => row.subjectId))];
              const lowTrustMap = await areAgentsPositivelyLowTrust(tx, current.companyId, peerIds);
              if (peerIds.some((peerId) => lowTrustMap.get(peerId) === true)) {
                throw conflict(
                  "Remove this agent from its team before upgrading to standard trust, because the team includes low-trust agents.",
                  {
                    code: "low_trust_team_mixed_trust_conflict",
                    agentId: current.id,
                    teamIds: activeTeamIds,
                  },
                );
              }
            }
          }
        }
        await notifyAttentionRetentionWork(tx, { companyId: current.companyId });
        const saved = await tx
          .update(agents)
          .set({
            permissions: nextPermissions,
            updatedAt: new Date(),
          })
          .where(eq(agents.id, id))
          .returning()
          .then((rows) => rows[0] ?? null);

        if (saved && wasLowTrust && !willBeLowTrust) {
          const [directIssues, ...teamIssueLists] = await Promise.all([
            findPrivateSubtreeIssueIdsForAgentExposure(tx, current.companyId, current.id),
            ...activeTeamIds.map((tId) =>
              findPrivateSubtreeIssueIdsForTeamExposure(tx, current.companyId, tId),
            ),
          ]);
          const affectedIssueIds = [...new Set([...directIssues, ...teamIssueLists.flat()])];
          if (affectedIssueIds.length > 0) {
            await autoUnassignLowTrustAssignees(tx, current.companyId, affectedIssueIds, {
              actorType: options?.actorAgentId ? "agent" : "user",
              actorId: options?.actorAgentId ?? "board",
              agentId: options?.actorAgentId ?? null,
              reason: "agent_upgraded_to_standard_trust",
            });
          }
        }
        if (saved && options?.syncGrants) {
          const { grantedByUserId, canCreateAgents, canCreateSkills, canAssignTasks } = options.syncGrants;
          const txAccess = accessService(tx as unknown as Db);
          const effectiveCanAssignTasks =
            saved.role === "ceo" || Boolean(saved.permissions?.canCreateAgents) || Boolean(canAssignTasks);
          await txAccess.ensureMembership(saved.companyId, "agent", saved.id, "member", "active");
          // The toggle is the visible hiring control: turning it off also removes an
          // explicit agents:create grant that would otherwise still allow hiring.
          if (canCreateAgents === false) {
            await txAccess.setPrincipalPermission(saved.companyId, "agent", saved.id, "agents:create", false, null);
          }
          if (canCreateSkills === false) {
            await txAccess.setPrincipalPermission(
              saved.companyId,
              "agent",
              saved.id,
              "skills:create",
              false,
              grantedByUserId,
            );
          } else if (canCreateSkills === true && !previousPermissions.canCreateSkills) {
            await txAccess.setPrincipalPermission(
              saved.companyId,
              "agent",
              saved.id,
              "skills:create",
              true,
              grantedByUserId,
            );
          }
          await txAccess.setPrincipalPermission(
            saved.companyId,
            "agent",
            saved.id,
            "tasks:assign",
            effectiveCanAssignTasks,
            grantedByUserId,
          );
          if (!effectiveCanAssignTasks) {
            await txAccess.setPrincipalPermission(
              saved.companyId,
              "agent",
              saved.id,
              "tasks:assign_scope",
              false,
              grantedByUserId,
            );
          }
        }
        return saved;
      });

      if (updated && options?.syncGrants) {
        invalidateMembershipReadCache(db, {
          companyId: updated.companyId,
          principalType: "agent",
          principalId: updated.id,
        });
        invalidatePermissionGrantReadCache(db, {
          companyId: updated.companyId,
          principalType: "agent",
          principalId: updated.id,
        });
      }

      return updated ? getById(updated.id) : null;
    },

    listConfigRevisions: async (id: string) =>
      db
        .select()
        .from(agentConfigRevisions)
        .where(eq(agentConfigRevisions.agentId, id))
        .orderBy(desc(agentConfigRevisions.createdAt)),

    getConfigRevision: async (id: string, revisionId: string) =>
      db
        .select()
        .from(agentConfigRevisions)
        .where(and(eq(agentConfigRevisions.agentId, id), eq(agentConfigRevisions.id, revisionId)))
        .then((rows) => rows[0] ?? null),

    rollbackConfigRevision: async (
      id: string,
      revisionId: string,
      actor: { agentId?: string | null; userId?: string | null },
    ) => {
      const revision = await db
        .select()
        .from(agentConfigRevisions)
        .where(and(eq(agentConfigRevisions.agentId, id), eq(agentConfigRevisions.id, revisionId)))
        .then((rows) => rows[0] ?? null);
      if (!revision) return null;
      if (containsRedactedMarker(revision.afterConfig)) {
        throw unprocessable("Cannot roll back a revision that contains redacted secret values");
      }

      const patch = configPatchFromSnapshot(revision.afterConfig);
      return updateAgent(id, patch, {
        recordRevision: {
          createdByAgentId: actor.agentId ?? null,
          createdByUserId: actor.userId ?? null,
          source: "rollback",
          rolledBackFromRevisionId: revision.id,
        },
      });
    },

    createApiKey: async (
      id: string,
      name: string,
      scope: AgentApiKeyScope = { kind: "standard" },
      options?: { responsibleUserId?: string | null },
    ) => {
      const existing = await getById(id);
      if (!existing) throw notFound("Agent not found");
      if (existing.lifecycleHolds?.includes("setup")) {
        throw conflict("Finish agent setup before creating keys");
      }
      if (existing.status === "pending_approval") {
        throw conflict("Cannot create keys for pending approval agents");
      }
      if (existing.status === "terminated") {
        throw conflict("Cannot create keys for terminated agents");
      }

      const token = createToken();
      const keyHash = hashToken(token);
      const created = await db
        .insert(agentApiKeys)
        .values({
          agentId: id,
          companyId: existing.companyId,
          name,
          keyHash,
          responsibleUserId: options?.responsibleUserId?.trim() || null,
          scopeConfig: scope.kind === "standard" ? null : scope,
        })
        .returning()
        .then((rows) => rows[0]);

      return {
        id: created.id,
        name: created.name,
        scope: normalizeAgentApiKeyScope(created.scopeConfig),
        responsibleUserId: created.responsibleUserId,
        token,
        createdAt: created.createdAt,
      };
    },

    listKeys: (id: string) =>
      db
        .select({
          id: agentApiKeys.id,
          name: agentApiKeys.name,
          responsibleUserId: agentApiKeys.responsibleUserId,
          scopeConfig: agentApiKeys.scopeConfig,
          createdAt: agentApiKeys.createdAt,
          revokedAt: agentApiKeys.revokedAt,
        })
        .from(agentApiKeys)
        .where(eq(agentApiKeys.agentId, id))
        .then((rows) => rows.map((row) => ({
          id: row.id,
          name: row.name,
          scope: normalizeAgentApiKeyScope(row.scopeConfig),
          responsibleUserId: row.responsibleUserId,
          createdAt: row.createdAt,
          revokedAt: row.revokedAt,
        }))),

    getKeyById: async (keyId: string) =>
      db
        .select({
          id: agentApiKeys.id,
          agentId: agentApiKeys.agentId,
          companyId: agentApiKeys.companyId,
          name: agentApiKeys.name,
          responsibleUserId: agentApiKeys.responsibleUserId,
          scopeConfig: agentApiKeys.scopeConfig,
          createdAt: agentApiKeys.createdAt,
          revokedAt: agentApiKeys.revokedAt,
        })
        .from(agentApiKeys)
        .where(eq(agentApiKeys.id, keyId))
        .then((rows) => {
          const row = rows[0] ?? null;
          return row
            ? {
              ...row,
              scope: normalizeAgentApiKeyScope(row.scopeConfig),
            }
            : null;
        }),

    revokeKey: async (agentId: string, keyId: string) => {
      const rows = await db
        .update(agentApiKeys)
        .set({ revokedAt: new Date() })
        .where(and(eq(agentApiKeys.id, keyId), eq(agentApiKeys.agentId, agentId)))
        .returning();
      return rows[0] ?? null;
    },

    orgForCompany: async (companyId: string): Promise<OrgAgentNode[]> => {
      const rows = await listCompanyOrgAgentRows(companyId);
      const activeIds = new Set(rows.map((row) => row.id));
      const byManager = new Map<string | null, typeof rows>();
      for (const row of rows) {
        const key = row.reportsTo && activeIds.has(row.reportsTo) ? row.reportsTo : null;
        const group = byManager.get(key) ?? [];
        group.push(row);
        byManager.set(key, group);
      }

      const build = (managerId: string | null): OrgAgentNode[] => {
        const members = byManager.get(managerId) ?? [];
        return members.map((member) => ({
          id: member.id,
          companyId: member.companyId,
          name: member.name,
          role: member.role,
          status: member.status,
          visibility: member.visibility,
          privacyOwnerUserId: member.privacyOwnerUserId,
          ownerTeamId: member.ownerTeamId,
          reports: build(member.id),
        }));
      };

      return build(null);
    },

    getChainOfCommand: async (agentId: string) => {
      if (!isUuidLike(agentId)) return [];
      const rows = await db.execute<{
        id: string;
        name: string;
        role: string;
        title: string | null;
      }>(sql`
        with recursive chain(id, name, role, title, reports_to, depth, path) as (
          select id, name, role, title, reports_to, 0 as depth, array[id] as path
          from agents
          where id = ${agentId}::uuid
          union all
          select manager.id, manager.name, manager.role, manager.title, manager.reports_to, chain.depth + 1, chain.path || manager.id
          from agents manager
          inner join chain on manager.id = chain.reports_to
          where chain.depth < 50
            and not (manager.id = any(chain.path))
        )
        select id::text, name, role, title
        from chain
        where depth > 0
        order by depth asc
      `);
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        role: row.role,
        title: row.title ?? null,
      }));
    },

    runningForAgent: (agentId: string) =>
      db
        .select()
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.agentId, agentId), sql`${heartbeatRuns.status} IN ('queued', 'running')`)),

    resolveByReference: async (companyId: string, reference: string) => {
      const raw = reference.trim();
      if (raw.length === 0) {
        return { agent: null, ambiguous: false } as const;
      }

      if (isUuidLike(raw)) {
        const row = await db
          .select({
            id: agents.id,
            companyId: agents.companyId,
            name: agents.name,
            status: agents.status,
            reportsTo: agents.reportsTo,
            visibility: agents.visibility,
            privacyOwnerUserId: agents.privacyOwnerUserId,
            ownerTeamId: agents.ownerTeamId,
          })
          .from(agents)
          .where(and(eq(agents.id, raw), eq(agents.companyId, companyId)))
          .limit(1)
          .then((rows) => rows[0] ?? null);
        if (!row) {
          return { agent: null, ambiguous: false } as const;
        }
        const chainRows = await readAgentReportingChain(db, row);
        return {
          agent: {
            ...row,
            urlKey: normalizeAgentUrlKey(row.name) ?? row.id,
            orgChainHealth: getAgentWorkEligibility({
              agent: row,
              agents: [row, ...chainRows],
            }).orgChainHealth,
          },
          ambiguous: false,
        } as const;
      }

      const urlKey = normalizeAgentUrlKey(raw);
      if (!urlKey) {
        return { agent: null, ambiguous: false } as const;
      }

      const rows = await db
        .select({
          id: agents.id,
          companyId: agents.companyId,
          name: agents.name,
          status: agents.status,
          reportsTo: agents.reportsTo,
          visibility: agents.visibility,
          privacyOwnerUserId: agents.privacyOwnerUserId,
          ownerTeamId: agents.ownerTeamId,
        })
        .from(agents)
        .where(eq(agents.companyId, companyId));
      const matches = rows.filter(
        (row) => row.status !== "terminated" && (normalizeAgentUrlKey(row.name) ?? row.id) === urlKey,
      );
      if (matches.length === 1) {
        const match = matches[0]!;
        return {
          agent: {
            ...match,
            urlKey: normalizeAgentUrlKey(match.name) ?? match.id,
            orgChainHealth: getAgentWorkEligibility({
              agent: match,
              agents: rows,
            }).orgChainHealth,
          },
          ambiguous: false,
        } as const;
      }
      if (matches.length > 1) {
        return { agent: null, ambiguous: true } as const;
      }
      return { agent: null, ambiguous: false } as const;
    },
    update: updateAgent,
    remove: (id: string) => createAgentLifecycle(db, budgetHooks).purgeAgent(id),
    clearError: (id: string) => createAgentLifecycle(db, budgetHooks).clearError(id),
  };
}
