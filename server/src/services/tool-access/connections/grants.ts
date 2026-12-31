import { assertSecretsIssuedForAddress, lockGrantsThenConnection } from "../../connection-credential-destination.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../delivery-work-notifications.js";
import { lockAgentRuntimeEvents } from "../../agent-runtime-locks.js";
import { notifyGitHubCredentialChange } from "../../github-connection-notifications.js";
import type { secretService } from "../../secrets.js";
import type { ConnectionManagementContext } from "../../connection-management.js";
import { connectionActorUserId } from "../actor.js";
import { toConnectionGrant } from "./projection.js";
import { actorBinding } from "../actor.js";
import { vercelConnectResourcesFor } from "../vercel-credentials.js";
import type { ActorInfo } from "../types.js";
import { and, asc, desc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, connectionGrantMembers, connectionGrantDelegations, connectionGrants, authUsers, companyMemberships, teams, toolAccessAuditEvents, toolConnections } from "@paperclipai/db";
import { getActorTeamIds } from "../../authorization-read-scope.js";
import { badRequest, conflict, forbidden, notFound, unprocessable } from "../../../errors.js";
import type { PaperclipCloudConnector } from "../../oauth-broker-types.js";
import { createManagedGoogleAccessRemoval } from "./google-access-removal.js";
import { createAntigravitySignInRemoval } from "../../antigravity-access-removal.js";
import { contentDeletionActor, deleteGoogleContentWhenAccessEnds } from "./google-content-retention.js";
import type { ConnectionGrantRevocationResult } from "@paperclipai/shared";
import { vercelTokenRequest, type VercelConnectClient } from "../../vercel-connect.js";

import type { createConnectionCredentialValidation } from "./credential-validation.js";
import { releaseProviderLimitWaits } from "../../heartbeat/provider-limit-wait.js";
import { publishActivity } from "../../activity-log.js";
import type { ActivityPublication } from "../../../types/activity-publication.js";
type GrantDependencies = {
  getConnectionRow(idOrUid: string, companyId?: string): Promise<typeof toolConnections.$inferSelect>;
  assertSecretRefs: ReturnType<typeof createConnectionCredentialValidation>;
  vercelConnect: VercelConnectClient | null;
  currentCloudConnector: (companyId?: string, pinnedBrokerId?: string) => PaperclipCloudConnector | null | Promise<PaperclipCloudConnector | null>;
  secrets: Pick<ReturnType<typeof secretService>, "remove">;
};

export async function canActorAccessTeamGrant(
  db: Pick<Db, "select">,
  companyId: string,
  teamId: string,
  actor?: ActorInfo,
): Promise<boolean> {
  if (!actor || actor.actorType === "system") return true;
  if (actor.actorType === "user") {
    if (!actor.actorId) return false;
    const userTeamIds = await getActorTeamIds(db, companyId, "user", actor.actorId);
    return userTeamIds.includes(teamId);
  }
  if (actor.actorType === "agent") {
    if (!actor.actorId) return false;
    const agentTeamIds = await getActorTeamIds(db, companyId, "agent", actor.actorId);
    if (!agentTeamIds.includes(teamId)) return false;
    const responsibleUserId = connectionActorUserId(actor);
    if (responsibleUserId) {
      const userTeamIds = await getActorTeamIds(db, companyId, "user", responsibleUserId);
      if (!userTeamIds.includes(teamId)) return false;
    }
    return true;
  }
  return false;
}

export async function readConnectionGrantRows(
  db: Db,
  companyId: string,
  connectionId: string,
  schedule?: <T>(task: () => Promise<T>) => Promise<T>,
) {
  const run = schedule ?? (<T>(task: () => Promise<T>) => task());
  const grants = await run(() =>
    db
      .select()
      .from(connectionGrants)
      .where(
        and(
          eq(connectionGrants.companyId, companyId),
          eq(connectionGrants.connectionId, connectionId),
        ),
      )
      .orderBy(
        desc(connectionGrants.isDefault),
        desc(connectionGrants.updatedAt),
      )
      .then((rows) => rows),
  );
  const grantIds = grants.map((grant) => grant.id);
  const [members, delegations] =
    grantIds.length === 0
      ? [[], []]
      : await Promise.all([
          run(() =>
            db
              .select()
              .from(connectionGrantMembers)
              .where(
                and(
                  eq(connectionGrantMembers.companyId, companyId),
                  inArray(connectionGrantMembers.grantId, grantIds),
                ),
              )
              .then((rows) => rows),
          ),
          run(() =>
            db
              .select()
              .from(connectionGrantDelegations)
              .where(
                and(
                  eq(connectionGrantDelegations.companyId, companyId),
                  inArray(connectionGrantDelegations.grantId, grantIds),
                ),
              )
              .then((rows) => rows),
          ),
        ]);
  return grants.map((grant) => ({
    ...toConnectionGrant(grant),
    members: members.filter((member) => member.grantId === grant.id),
    delegations: delegations.filter((delegation) => delegation.grantId === grant.id),
  }));
}

export function createConnectionGrants(db: Db, { getConnectionRow, assertSecretRefs, vercelConnect, currentCloudConnector, secrets }: GrantDependencies) {
  const managedGoogleAccess = createManagedGoogleAccessRemoval(db, { currentCloudConnector });
  const antigravitySignIn = createAntigravitySignInRemoval(db, { secrets });
  return {
    listConnectionGrants: async (
      idOrUid: string,
      companyId?: string,
      existingConnection?: typeof toolConnections.$inferSelect,
      actor?: ActorInfo,
    ) => {
      const connection =
        existingConnection
        && (existingConnection.id === idOrUid || existingConnection.uid === idOrUid)
        && (companyId === undefined || existingConnection.companyId === companyId)
          ? existingConnection
          : await getConnectionRow(idOrUid, companyId);
      const allGrants = await readConnectionGrantRows(db, connection.companyId, connection.id);
      if (!actor || actor.actorType === "system") {
        return {
          connection: { id: connection.id, uid: connection.uid },
          grants: allGrants,
        };
      }
      const grants: typeof allGrants = [];
      for (const grant of allGrants) {
        if (grant.kind === "team" && grant.subjectTeamId) {
          if (!(await canActorAccessTeamGrant(db, connection.companyId, grant.subjectTeamId, actor))) {
            continue;
          }
        }
        grants.push(grant);
      }
      return {
        connection: { id: connection.id, uid: connection.uid },
        grants,
      };
    },
    /**
     * Company members eligible to appear in an organization grant's audience.
     * The audience editor needs display names, and the client must not have to
     * cross-reference a second endpoint to render "12 selected members".
     */
listConnectionAudienceMembers: async (companyId: string) => {
      const rows = await db
        .select({
          userId: companyMemberships.principalId,
          name: authUsers.name,
          email: authUsers.email,
          image: authUsers.image,
        })
        .from(companyMemberships)
        .leftJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
        .where(
          and(
            eq(companyMemberships.companyId, companyId),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.status, "active"),
          ),
        );
      return rows
        .map((row) => ({
          userId: row.userId,
          name: row.name ?? null,
          email: row.email ?? null,
          image: row.image ?? null,
        }))
        .sort((a, b) =>
          (a.name ?? a.email ?? a.userId).localeCompare(
            b.name ?? b.email ?? b.userId,
          ),
        );
    },
    /**
     * Replace an organization grant's audience atomically (PAP-17835).
     *
     * An empty `memberUserIds` persists as zero rows, which the resolver already
     * treats as "every organization member". Replacement is delete-then-insert
     * inside one transaction so a partially-applied audience can never widen or
     * narrow access, and every member id is checked against active company
     * membership first so an audience cannot name an outsider. Existing audience
     * members are locked too: membership cleanup deliberately retains a sole
     * inactive audience row, and a concurrent empty replacement must not erase
     * that fail-closed marker after cleanup wins. Once cleanup has retained that
     * marker, callers must restore the member or replace it with an active named
     * audience before widening access to the whole company.
     */
replaceConnectionGrantMembers: async (
      idOrUid: string,
      grantId: string,
      memberUserIds: string[],
      actor?: ActorInfo,
      options?: {
        members?: Array<{ subjectType: "user" | "agent" | "team"; subjectId: string }>;
      },
    ) => {
      await actor?.managementContext?.reauthorize();
      const connection = await getConnectionRow(idOrUid);
      const [grant] = await db
        .select()
        .from(connectionGrants)
        .where(
          and(
            eq(connectionGrants.id, grantId),
            eq(connectionGrants.companyId, connection.companyId),
            eq(connectionGrants.connectionId, connection.id),
          ),
        )
        .limit(1);
      if (!grant) throw notFound("Connection grant not found");
      if (grant.kind === "team" && grant.subjectTeamId) {
        if (!(await canActorAccessTeamGrant(db, connection.companyId, grant.subjectTeamId, actor))) {
          throw notFound("Connection grant not found");
        }
      }
      if (grant.kind !== "organization") {
        throw badRequest(
          "Only an organization identity has an audience; a personal or team identity belongs to its owner",
        );
      }
      const requestedMembers = options?.members
        ? [...new Map(
            options.members
              .map((m) => ({ subjectType: m.subjectType, subjectId: m.subjectId.trim() }))
              .filter((m) => m.subjectId.length > 0)
              .map((m) => [`${m.subjectType}:${m.subjectId}`, m]),
          ).values()]
        : [...new Set(memberUserIds.map((id) => id.trim()).filter(Boolean))].map((subjectId) => ({
            subjectType: "user" as const,
            subjectId,
          }));
      const requestedUserIds = requestedMembers
        .filter((m) => m.subjectType === "user")
        .map((m) => m.subjectId);
      const requestedAgentIds = requestedMembers
        .filter((m) => m.subjectType === "agent")
        .map((m) => m.subjectId);
      const requestedTeamIds = requestedMembers
        .filter((m) => m.subjectType === "team")
        .map((m) => m.subjectId);
      const binding = actorBinding(actor);
      const members = await db.transaction(async (tx) => {
        if (connection.connectionPurpose === "ai") await notifyDeliveryWork(tx, DELIVERY_QUEUES.connection, connection.companyId);
        // Serialize replacements before taking the current audience snapshot.
        // Otherwise a second replacement could read the old rows, wait behind
        // an in-flight replacement, and then miss locking a newly-added member.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"paperclip.connection_grant_audience:" + grant.id}, 0))`);
        const existingAudience = await tx
          .select()
          .from(connectionGrantMembers)
          .where(
            and(
              eq(connectionGrantMembers.companyId, connection.companyId),
              eq(connectionGrantMembers.grantId, grant.id),
            ),
          );
        const existingUserIds = [
          ...new Set(existingAudience.filter((row) => row.subjectType === "user").map((row) => row.subjectId)),
        ];
        const membershipUserIds = [
          ...new Set([...existingUserIds, ...requestedUserIds]),
        ];
        if (membershipUserIds.length > 0) {
          // Membership suspension/archive/removal takes the same row lock before
          // sweeping grant audiences. Lock both the old and new audience so an
          // empty replacement also serializes with cleanup of its existing sole
          // member. Whichever transaction wins is then authoritative.
          const memberships = await tx
            .select({
              principalId: companyMemberships.principalId,
              status: companyMemberships.status,
            })
            .from(companyMemberships)
            .where(
              and(
                eq(companyMemberships.companyId, connection.companyId),
                eq(companyMemberships.principalType, "user"),
                inArray(companyMemberships.principalId, membershipUserIds),
              ),
            )
            .orderBy(asc(companyMemberships.id))
            .for("update");
          const active = new Set(
            memberships
              .filter((row) => row.status === "active")
              .map((row) => row.principalId),
          );
          const unknown = requestedUserIds.filter((id) => !active.has(id));
          if (unknown.length > 0) {
            throw unprocessable(
              "Every audience member must be an active member of this company",
              {
                code: "audience_member_not_in_company",
                unknownUserIds: unknown,
              },
            );
          }
          const inactiveExisting = existingUserIds.filter(
            (id) => !active.has(id),
          );
          if (requestedMembers.length === 0 && inactiveExisting.length > 0) {
            throw conflict(
              "Replace inactive audience members before widening access to the whole company",
              {
                code: "audience_widening_blocked",
                inactiveUserIds: inactiveExisting,
              },
            );
          }
        }
        if (requestedAgentIds.length > 0) {
          const validAgents = await tx
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.companyId, connection.companyId), inArray(agents.id, requestedAgentIds)));
          const validAgentSet = new Set(validAgents.map((row) => row.id));
          const unknownAgents = requestedAgentIds.filter((id) => !validAgentSet.has(id));
          if (unknownAgents.length > 0) {
            throw unprocessable("Every audience agent must belong to this company", {
              code: "audience_agent_not_in_company",
              unknownAgentIds: unknownAgents,
            });
          }
        }
        if (requestedTeamIds.length > 0) {
          const validTeams = await tx
            .select({ id: teams.id })
            .from(teams)
            .where(and(eq(teams.companyId, connection.companyId), inArray(teams.id, requestedTeamIds), isNull(teams.archivedAt)));
          const validTeamSet = new Set(validTeams.map((row) => row.id));
          const unknownTeams = requestedTeamIds.filter((id) => !validTeamSet.has(id));
          if (unknownTeams.length > 0) {
            throw unprocessable("Every audience team must be an active team of this company", {
              code: "audience_team_not_in_company",
              unknownTeamIds: unknownTeams,
            });
          }
        }
        await tx
          .select({ id: connectionGrants.id })
          .from(connectionGrants)
          .where(
            and(
              eq(connectionGrants.id, grant.id),
              eq(connectionGrants.companyId, connection.companyId),
              eq(connectionGrants.connectionId, connection.id),
            ),
          )
          .for("update");
        const existingKeySet = new Set(existingAudience.map((row) => `${row.subjectType}:${row.subjectId}`));
        if (
          requestedMembers.length === existingKeySet.size
          && requestedMembers.every((m) => existingKeySet.has(`${m.subjectType}:${m.subjectId}`))
        ) return existingAudience;
        await tx
          .delete(connectionGrantMembers)
          .where(
            and(
              eq(connectionGrantMembers.companyId, connection.companyId),
              eq(connectionGrantMembers.grantId, grant.id),
            ),
          );
        const inserted =
          requestedMembers.length === 0
            ? []
            : await tx
                .insert(connectionGrantMembers)
                .values(
                  requestedMembers.map((member) => ({
                    companyId: connection.companyId,
                    grantId: grant.id,
                    subjectType: member.subjectType,
                    subjectId: member.subjectId,
                  })),
                )
                .returning();
        await tx
          .update(connectionGrants)
          .set({ updatedAt: new Date() })
          .where(eq(connectionGrants.id, grant.id));
        return inserted;
      });
      await db.insert(toolAccessAuditEvents).values({
        companyId: connection.companyId,
        connectionId: connection.id,
        actorType: binding.actorType ?? "system",
        actorId: binding.actorId,
        action: "connection_grant.audience_replaced",
        outcome: "success",
        reasonCode: "audience_replaced",
        details: {
          grantId: grant.id,
          memberCount: members.length,
          memberUserIds: requestedUserIds,
          ...(requestedAgentIds.length > 0 ? { memberAgentIds: requestedAgentIds } : {}),
          ...(requestedTeamIds.length > 0 ? { memberTeamIds: requestedTeamIds } : {}),
        },
      });
      return { ...toConnectionGrant(grant), members };
    },
    createConnectionGrantDelegation: async (
      idOrUid: string,
      grantId: string,
      agentId: string,
      ownerUserId: string,
      managementContext?: ConnectionManagementContext,
    ) => {
      await managementContext?.reauthorize();
      const connection = await getConnectionRow(idOrUid);
      if (connection.connectionPurpose === "ai") {
        throw badRequest("AI credentials use the connection's human access settings, not agent delegation");
      }
      return db.transaction(async (tx) => {
        // Membership removal/suspension takes this same row lock before sweeping
        // personal grants. Whichever operation wins is therefore authoritative:
        // removal deletes a delegation committed first, while creation that runs
        // second observes the inactive membership and fails closed.
        const [membership] = await tx
          .select({ id: companyMemberships.id })
          .from(companyMemberships)
          .where(
            and(
              eq(companyMemberships.companyId, connection.companyId),
              eq(companyMemberships.principalType, "user"),
              eq(companyMemberships.principalId, ownerUserId),
              eq(companyMemberships.status, "active"),
            ),
          )
          .for("update")
          .limit(1);
        if (!membership) {
          throw forbidden(
            "Only an active company member can delegate their personal grant",
          );
        }

        const [rawGrant] = await tx
          .select()
          .from(connectionGrants)
          .where(
            and(
              eq(connectionGrants.id, grantId),
              eq(connectionGrants.companyId, connection.companyId),
              eq(connectionGrants.connectionId, connection.id),
            ),
          )
          .for("update")
          .limit(1);
        if (!rawGrant) {
          throw notFound("Connection grant not found");
        }
        if (rawGrant.kind === "team" && rawGrant.subjectTeamId) {
          const teamActor: ActorInfo = managementContext?.actor.type === "agent"
            ? { actorType: "agent", actorId: managementContext.actor.agentId ?? null, managementContext }
            : { actorType: "user", actorId: ownerUserId };
          if (!(await canActorAccessTeamGrant(tx as unknown as Db, connection.companyId, rawGrant.subjectTeamId, teamActor))) {
            throw notFound("Connection grant not found");
          }
          throw badRequest("Team grants cannot be delegated to individual agents; add the agent to the team instead");
        }
        const grant =
          rawGrant.kind === "user" && rawGrant.subjectUserId === ownerUserId && rawGrant.status === "active"
            ? rawGrant
            : null;
        if (!grant)
          throw forbidden(
            "Only the active personal grant owner can create a delegation",
          );
        await tx.select({ id: toolConnections.id }).from(toolConnections)
          .where(eq(toolConnections.id, connection.id)).for("key share");
        const [targetAgent] = await tx
          .select({ id: agents.id })
          .from(agents)
          .where(
            and(
              eq(agents.id, agentId),
              eq(agents.companyId, connection.companyId),
            ),
          )
          .for("no key update")
          .limit(1);
        if (!targetAgent) throw notFound("Agent not found");
        const [existing] = await tx
          .select()
          .from(connectionGrantDelegations)
          .where(
            and(
              eq(connectionGrantDelegations.grantId, grant.id),
              eq(connectionGrantDelegations.agentId, agentId),
            ),
          )
          .limit(1);
        if (existing) return existing;
        const [delegation] = await tx
          .insert(connectionGrantDelegations)
          .values({
            companyId: connection.companyId,
            grantId: grant.id,
            agentId,
            createdByUserId: ownerUserId,
          })
          .returning();
        await tx.insert(toolAccessAuditEvents).values({
          companyId: connection.companyId,
          connectionId: connection.id,
          actorType: managementContext?.audit.actorType ?? "user",
          actorId: managementContext?.audit.actorId ?? ownerUserId,
          action: "connection_grant.delegated",
          outcome: "success",
          reasonCode: "delegation_created",
          details: { grantId: grant.id, delegationId: delegation!.id, agentId,
            ...(managementContext ? { responsibleUserId: managementContext.responsibleUserId, runId: managementContext.actor.runId, agentApiKeyId: managementContext.actor.keyId } : {}) },
        });
        return delegation!;
      });
    },
    revokeConnectionGrantDelegation: async (
      idOrUid: string,
      grantId: string,
      delegationId: string,
      actor?: ActorInfo,
    ) => {
      await actor?.managementContext?.reauthorize();
      const connection = await getConnectionRow(idOrUid);
      const delegation = await db.transaction(async tx => {
        const [grant] = await tx.select({ id: connectionGrants.id }).from(connectionGrants)
          .where(and(eq(connectionGrants.id, grantId), eq(connectionGrants.companyId, connection.companyId), eq(connectionGrants.connectionId, connection.id)))
          .for("update");
        if (!grant) return undefined;
        const [target] = await tx.select({ agentId: connectionGrantDelegations.agentId }).from(connectionGrantDelegations)
          .where(and(eq(connectionGrantDelegations.id, delegationId), eq(connectionGrantDelegations.companyId, connection.companyId), eq(connectionGrantDelegations.grantId, grantId)));
        if (!target) return undefined;
        await tx.select({ id: agents.id }).from(agents)
          .where(and(eq(agents.companyId, connection.companyId), eq(agents.id, target.agentId))).for("no key update");
        const [removed] = await tx
          .delete(connectionGrantDelegations)
          .where(
            and(
              eq(connectionGrantDelegations.id, delegationId),
              eq(connectionGrantDelegations.companyId, connection.companyId),
              eq(connectionGrantDelegations.grantId, grantId),
            ),
          )
          .returning();
        return removed;
      });
      if (!delegation) throw notFound("Connection grant delegation not found");
      const binding = actorBinding(actor);
      await db.insert(toolAccessAuditEvents).values({
        companyId: connection.companyId,
        connectionId: connection.id,
        actorType: binding.actorType ?? "system",
        actorId: binding.actorId,
        action: "connection_grant.delegation_revoked",
        outcome: "success",
        reasonCode: "delegation_revoked",
        details: { grantId, delegationId, agentId: delegation.agentId },
      });
      return delegation;
    },
    addConnectionInstallation: async (
      idOrUid: string,
      input: {
        kind?: "organization" | "team";
        subjectTeamId?: string | null;
        providerTenant?: { name?: string; externalId?: string };
        credentialSecretRefs?: typeof connectionGrants.$inferInsert.credentialSecretRefs;
        isDefault?: boolean;
      },
      actor?: ActorInfo,
    ) => {
      await actor?.managementContext?.reauthorize();
      const connection = await getConnectionRow(idOrUid);
      const grantKind = input.kind ?? "organization";
      const subjectTeamId = grantKind === "team" ? (input.subjectTeamId ?? null) : null;
      if (grantKind === "team") {
        if (!subjectTeamId) {
          throw badRequest("Team connection grants require subjectTeamId");
        }
        const [team] = await db
          .select({ id: teams.id })
          .from(teams)
          .where(
            and(
              eq(teams.id, subjectTeamId),
              eq(teams.companyId, connection.companyId),
              isNull(teams.archivedAt),
            ),
          )
          .limit(1);
        if (!team) {
          throw notFound("Team not found");
        }
        if (!(await canActorAccessTeamGrant(db, connection.companyId, subjectTeamId, actor))) {
          throw notFound("Team not found");
        }
      }
      await assertSecretRefs(
        connection.companyId,
        input.credentialSecretRefs ?? [],
        { actor, stage: "company_only" },
      );
      const binding = actorBinding(actor);
      const grant = await db.transaction(async (tx) => {
        const { connection: locked } = await lockGrantsThenConnection(tx, connection, grantKind === "team" ? "organization" : "organization");
        if (!locked) throw notFound("Tool connection not found");
        await assertSecretsIssuedForAddress(tx, locked.companyId, { connectionId: locked.id, config: locked.config }, input.credentialSecretRefs ?? []);
        await assertSecretRefs(
          locked.companyId,
          input.credentialSecretRefs ?? [],
          { actor, stage: "caller_only", allowExistingToolConnectionReuse: true, db: tx },
        );
        if (input.isDefault && grantKind === "organization") {
          await tx
            .update(connectionGrants)
            .set({ isDefault: false, updatedAt: new Date() })
            .where(
              and(
                eq(connectionGrants.connectionId, connection.id),
                eq(connectionGrants.kind, "organization"),
              ),
            );
        }
        const [created] = await tx
          .insert(connectionGrants)
          .values({
            companyId: connection.companyId,
            connectionId: connection.id,
            kind: grantKind,
            subjectTeamId,
            providerTenant: input.providerTenant,
            credentialSecretRefs: input.credentialSecretRefs ?? [],
            status: "active",
            isDefault: grantKind === "organization" ? (input.isDefault ?? false) : false,
            createdByAgentId:
              binding.actorType === "agent" ? binding.actorId : null,
            createdByUserId: connectionActorUserId(actor),
          })
          .returning();
        return created;
      });
      if (!grant) throw new Error("Failed to create connection installation");
      await db.insert(toolAccessAuditEvents).values({
        companyId: connection.companyId,
        connectionId: connection.id,
        actorType: binding.actorType ?? "system",
        actorId: binding.actorId,
        action: "connection_grant.created",
        outcome: "success",
        reasonCode: "grant_created",
        details: {
          grantId: grant.id,
          kind: grant.kind,
          ...(subjectTeamId ? { subjectTeamId } : {}),
          isDefault: grant.isDefault,
        },
      });
      return toConnectionGrant(grant);
    },
    revokeConnectionGrant: async (
      idOrUid: string,
      grantId: string,
      actor?: ActorInfo,
    ): Promise<ConnectionGrantRevocationResult> => {
      await actor?.managementContext?.reauthorize();
      const connection = await getConnectionRow(idOrUid);
      const binding = actorBinding(actor);
      const [currentGrant] = await db
        .select()
        .from(connectionGrants)
        .where(
          and(
            eq(connectionGrants.id, grantId),
            eq(connectionGrants.companyId, connection.companyId),
            eq(connectionGrants.connectionId, connection.id),
          ),
        )
        .limit(1);
      if (!currentGrant) throw notFound("Connection grant not found");
      if (currentGrant.kind === "team" && currentGrant.subjectTeamId) {
        if (!(await canActorAccessTeamGrant(db, connection.companyId, currentGrant.subjectTeamId, actor))) {
          throw notFound("Connection grant not found");
        }
      }
      let providerRevocation = "not_applicable";
      const providerAccessRemoval = await managedGoogleAccess.prepare(connection, [currentGrant], actor, {
        grantId: currentGrant.id,
        removingConnection: false,
        removeSecret: (secretId, expectedVersion) => secrets.remove(secretId, { expectedVersion }),
      });
      const signInRemoval = await antigravitySignIn.prepare(connection, [currentGrant], { removingConnection: false });
      if (
        connection.credentialSource === "vercel_connect" &&
        connection.externalCredential
      ) {
        const request = vercelTokenRequest({
          credential: connection.externalCredential,
          grant: currentGrant,
          connectionId: connection.id,
          companyId: connection.companyId,
          resources: vercelConnectResourcesFor(connection),
        });
        vercelConnect?.evict(request);
        if (currentGrant.externalCredential?.subjectType === "app") {
          providerRevocation = "manage_in_vercel";
        } else if (currentGrant.externalCredential?.subjectType === "user") {
          try {
            if (!vercelConnect) throw new Error("Vercel Connect unavailable");
            await vercelConnect.revoke(request);
            providerRevocation = "success";
          } catch {
            providerRevocation = "failed";
          }
        }
      }
      const releasedWaitPublications: ActivityPublication[] = [];
      const grant = await db.transaction(async (tx) => {
        await notifyGitHubCredentialChange(tx, connection);
        const [lockedGrant] = await tx.select({ id: connectionGrants.id, kind: connectionGrants.kind }).from(connectionGrants)
          .where(and(eq(connectionGrants.id, grantId), eq(connectionGrants.companyId, connection.companyId), eq(connectionGrants.connectionId, connection.id)))
          .for("update");
        if (!lockedGrant) throw notFound("Connection grant not found");
        await lockAgentRuntimeEvents(tx, connection.companyId, { allActive: true });
        const removedDelegations = lockedGrant.kind === "agent" ? [] : await tx
          .delete(connectionGrantDelegations)
          .where(
            and(
              eq(connectionGrantDelegations.companyId, connection.companyId),
              eq(connectionGrantDelegations.grantId, grantId),
            ),
          )
          .returning();
        const [updated] = await tx
          .update(connectionGrants)
          .set({
            status: "revoked",
            isDefault: false,
            revokedAt: new Date(),
            revokedByAgentId:
              binding.actorType === "agent" ? binding.actorId : null,
            revokedByUserId:
              binding.actorType === "user" ? binding.actorId : null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(connectionGrants.id, grantId),
              eq(connectionGrants.companyId, connection.companyId),
              eq(connectionGrants.connectionId, connection.id),
            ),
          )
          .returning();
        if (!updated) throw notFound("Connection grant not found");
        await deleteGoogleContentWhenAccessEnds(tx as unknown as Db, connection, "access_revoked", contentDeletionActor(actor));
        if (removedDelegations.length > 0) {
          await tx.insert(toolAccessAuditEvents).values(
            removedDelegations.map((delegation) => ({
              companyId: connection.companyId,
              connectionId: connection.id,
              actorType: binding.actorType ?? "system",
              actorId: binding.actorId,
              action: "connection_grant.delegation_revoked",
              outcome: "success",
              reasonCode: "grant_revoked",
              details: {
                grantId,
                delegationId: delegation.id,
                agentId: delegation.agentId,
              },
            })),
          );
        }
        // Usage limits reported on this account no longer hold work. The release
        // commits with the revocation, so waiting work never outlives it.
        if (updated) await releaseProviderLimitWaits(tx as unknown as Db, {
          companyId: connection.companyId, reason: "ai_connection_revoked", grantIds: [grantId],
          publications: releasedWaitPublications,
          ...(binding.actorType && binding.actorId ? { actor: { actorType: binding.actorType, actorId: binding.actorId } } : {}),
        });
        return updated;
      });
      if (!grant) throw notFound("Connection grant not found");
      const providerAccess = providerAccessRemoval ? await providerAccessRemoval.send() : null;
      const signIn = signInRemoval ? await signInRemoval.send() : null;
      await db.insert(toolAccessAuditEvents).values({
        companyId: connection.companyId,
        connectionId: connection.id,
        actorType: binding.actorType ?? "system",
        actorId: binding.actorId,
        action: "connection_grant.revoked",
        outcome: "success",
        reasonCode: "grant_revoked",
        details: { grantId: grant.id, kind: grant.kind, providerRevocation },
      });
      releasedWaitPublications.forEach(publishActivity);
      return { ...toConnectionGrant(grant), ...(providerAccess ? { providerAccess } : {}), ...(signIn ? { signInRemoval: signIn } : {}) };
    }
  };
}
