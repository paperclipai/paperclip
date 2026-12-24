import type { Db } from "@paperclipai/db";
import { getActorTeamIds } from "./authorization-read-scope.js";
import { resolveManagedGitHubIdentitySelection } from "./git-credentials.js";
import { connectionSourceSlug } from "@paperclipai/shared";
import { pluginAppCatalogFor } from "./plugin-app-catalog.js";
import { and, eq } from "drizzle-orm";
import { companyMemberships, connectionGrantMembers, connectionGrantDelegations, connectionGrants, heartbeatRuns, toolConnections } from "@paperclipai/db";
import { agentGrantPreference, agentGrantScope } from "./tool-access/connections/agent-grant.js";
import { resolveCredentialGrantKind, isConnectionGrantAudienceAllowed, ToolGatewayHttpError, type ToolGatewaySession } from "./tool-gateway-helpers.js";

export type BatchGrantResolutionContext = {
  pluginCatalog: Awaited<ReturnType<typeof pluginAppCatalogFor>>;
  run: { responsibleUserId: string | null; invocationSource: string | null } | null;
  actingUserId: string | null;
  activeMembership: boolean | null;
  grantsByConnectionId: Map<string, Array<typeof connectionGrants.$inferSelect>>;
  orgGrantMembersByGrantId: Map<string, Array<{ subjectType: string; subjectId: string }>>;
  delegatedGrantsByConnectionId?: Map<string, Array<typeof connectionGrants.$inferSelect>>;
  managedGitHubSelection?: Promise<Awaited<ReturnType<typeof resolveManagedGitHubIdentitySelection>>>;
  activeMemberRolesByUserId: Map<string, string | null>;
  agentTeamIds?: string[];
  userTeamIds?: string[];
};

type Ctx = {
  createUserAuthorizationInteraction: (...args: any[]) => Promise<any>;
  db: Db;
  githubOperationCredentials: any;
} & Record<string, any>;

export function createToolGatewayGrantResolver(ctx: Ctx) {
  const { createUserAuthorizationInteraction, db, githubOperationCredentials } = ctx;
  async function resolveConnectionGrantForSession(
    session: ToolGatewaySession,
    connection: typeof toolConnections.$inferSelect,
    allowInteraction: boolean,
    batchContext?: BatchGrantResolutionContext,
  ): Promise<typeof connectionGrants.$inferSelect> {
    const pluginCatalog = batchContext?.pluginCatalog ?? await pluginAppCatalogFor(db, [connection]);
    if (!pluginCatalog.isAvailable(connectionSourceSlug(connection))) {
      throw new ToolGatewayHttpError(
        404,
        "This connector is not available. Its plugin is disabled or no longer provides it.",
        "connector_unavailable",
      );
    }
    const run = batchContext !== undefined
      ? batchContext.run ?? undefined
      : (session.runId && !session.identityContextId
        ? (await db
            .select({
              responsibleUserId: heartbeatRuns.responsibleUserId,
              invocationSource: heartbeatRuns.invocationSource,
            })
            .from(heartbeatRuns)
            .where(
              and(
                eq(heartbeatRuns.id, session.runId),
                eq(heartbeatRuns.companyId, session.companyId),
              ),
            )
            .limit(1))[0]
        : undefined);
    const actingUserId = batchContext !== undefined
      ? batchContext.actingUserId
      : (session.createdByUserId ?? (session.identityContextId
        ? (session.responsibleUserId ?? null)
        : (run?.responsibleUserId ?? session.responsibleUserId ?? null)));
    if (
      session.identityContextId &&
      session.agentId &&
      (connection.config.sourceTemplateKey === "github" ||
        connection.transportConfig?.sourceTemplateKey === "github")
    ) {
      const captured = githubOperationCredentials.get(session);
      const selected = captured
        ? { grant: captured.grant, error: undefined }
        : await (batchContext
            ? (batchContext.managedGitHubSelection ??= resolveManagedGitHubIdentitySelection(db, session.companyId, {
                agentId: session.agentId,
                responsibleUserId: session.createdByUserId ?? session.responsibleUserId,
                allowStandingDelegation: false,
              }))
            : resolveManagedGitHubIdentitySelection(db, session.companyId, {
                agentId: session.agentId,
                responsibleUserId: session.createdByUserId ?? session.responsibleUserId,
                allowStandingDelegation: false,
              }));
      if (!selected.grant || selected.grant.connectionId !== connection.id) {
        throw new ToolGatewayHttpError(
          409,
          selected.error ??
            "GitHub identity changed; retry through the managed tool",
          "github_identity_unavailable",
        );
      }
      if (selected.grant.kind === "user") {
        const subjectUserId = selected.grant.subjectUserId!;
        let memberRole: string | null | undefined = batchContext?.activeMemberRolesByUserId.get(subjectUserId);
        if (memberRole === undefined) {
          const [member] = await db
            .select({ role: companyMemberships.membershipRole })
            .from(companyMemberships)
            .where(
              and(
                eq(companyMemberships.companyId, session.companyId),
                eq(companyMemberships.principalType, "user"),
                eq(companyMemberships.principalId, subjectUserId),
                eq(companyMemberships.status, "active"),
              ),
            )
            .limit(1);
          memberRole = member?.role ?? null;
          batchContext?.activeMemberRolesByUserId.set(subjectUserId, memberRole);
        }
        if (!memberRole || memberRole === "viewer") {
          throw new ToolGatewayHttpError(
            403,
            "The personal grant owner is not an authorized company member",
            "grant_owner_membership_inactive",
          );
        }
      }
      // Managed GitHub selection is final: a legacy shared policy cannot replace
      // the captured person's grant with an organization or teammate's account.
      return selected.grant;
    }
    const autonomous =
      !session.identityContextId &&
      (run?.invocationSource === "automation" ||
        run?.invocationSource === "timer");
    const hasActiveActingUserMembership = async (): Promise<boolean> => {
      if (!actingUserId) return false;
      if (batchContext && batchContext.activeMembership !== null) {
        return batchContext.activeMembership;
      }
      const [membership] = await db
        .select({ id: companyMemberships.id })
        .from(companyMemberships)
        .where(
          and(
            eq(companyMemberships.companyId, connection.companyId),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, actingUserId),
            eq(companyMemberships.status, "active"),
          ),
        )
        .limit(1);
      return Boolean(membership);
    };
    const findUserGrant = async () => {
      if (!actingUserId) return undefined;
      if (!(await hasActiveActingUserMembership())) {
        throw new ToolGatewayHttpError(
          403,
          "The personal grant owner is not an active company member",
          "grant_owner_membership_inactive",
          {
            connectionId: connection.id,
            actingUserId,
            remediation: { action: "restore_membership_or_reconnect" },
          },
        );
      }
      if (batchContext) {
        return batchContext.grantsByConnectionId
          .get(connection.id)
          ?.find((grant) => grant.kind === "user" && grant.subjectUserId === actingUserId && grant.status === "active");
      }
      const [grant] = await db
        .select()
        .from(connectionGrants)
        .where(
          and(
            eq(connectionGrants.companyId, connection.companyId),
            eq(connectionGrants.connectionId, connection.id),
            eq(connectionGrants.kind, "user"),
            eq(connectionGrants.subjectUserId, actingUserId),
            eq(connectionGrants.status, "active"),
          ),
        )
        .limit(1);
      return grant;
    };
    const findTeamGrant = async (): Promise<{
      grant: typeof connectionGrants.$inferSelect | undefined;
      hasTeamGrants: boolean;
    }> => {
      const teamGrants = batchContext
        ? (batchContext.grantsByConnectionId.get(connection.id) ?? []).filter(
            (candidate) => candidate.kind === "team" && candidate.status === "active" && candidate.subjectTeamId,
          )
        : await db
            .select()
            .from(connectionGrants)
            .where(
              and(
                eq(connectionGrants.companyId, connection.companyId),
                eq(connectionGrants.connectionId, connection.id),
                eq(connectionGrants.kind, "team"),
                eq(connectionGrants.status, "active"),
              ),
            );
      if (teamGrants.length === 0) return { grant: undefined, hasTeamGrants: false };
      // Anti-confused-deputy: when acting as an agent with a responsibleUserId,
      // BOTH the agent AND the responsibleUser MUST belong to the grant's team (agent ∩ responsibleUser).
      if (actingUserId && !(await hasActiveActingUserMembership())) {
        return { grant: undefined, hasTeamGrants: true };
      }
      const agentTeamIds = session.agentId
        ? (batchContext?.agentTeamIds ?? await getActorTeamIds(db, connection.companyId, "agent", session.agentId))
        : null;
      if (batchContext && session.agentId && batchContext.agentTeamIds === undefined) {
        batchContext.agentTeamIds = agentTeamIds ?? [];
      }
      const userTeamIds = actingUserId
        ? (batchContext?.userTeamIds ?? await getActorTeamIds(db, connection.companyId, "user", actingUserId))
        : null;
      if (batchContext && actingUserId && batchContext.userTeamIds === undefined) {
        batchContext.userTeamIds = userTeamIds ?? [];
      }
      const agentTeamSet = agentTeamIds ? new Set(agentTeamIds) : null;
      const userTeamSet = userTeamIds ? new Set(userTeamIds) : null;
      // Require at least one principal identity (agent or user) to authorize team grant access.
      if (!agentTeamSet && !userTeamSet) {
        return { grant: undefined, hasTeamGrants: true };
      }
      const matching = teamGrants.find((candidate) =>
        Boolean(candidate.subjectTeamId)
        && (!agentTeamSet || agentTeamSet.has(candidate.subjectTeamId!))
        && (!userTeamSet || userTeamSet.has(candidate.subjectTeamId!)),
      );
      return { grant: matching, hasTeamGrants: true };
    };
    const findOrganizationGrant = async () => {
      const grant = batchContext
        ? batchContext.grantsByConnectionId
            .get(connection.id)
            ?.find((candidate) => candidate.kind === "organization" && candidate.isDefault && candidate.status === "active")
        : (await db
            .select()
            .from(connectionGrants)
            .where(
              and(
                eq(connectionGrants.companyId, connection.companyId),
                eq(connectionGrants.connectionId, connection.id),
                eq(connectionGrants.kind, "organization"),
                eq(connectionGrants.isDefault, true),
                eq(connectionGrants.status, "active"),
              ),
            )
            .limit(1))[0];
      if (!grant) {
        const teamResult = await findTeamGrant();
        if (teamResult.grant) return teamResult.grant;
        if (teamResult.hasTeamGrants) {
          throw new ToolGatewayHttpError(
            404,
            "Team connection grant not found",
            "team_grant_not_found",
            {
              connectionId: connection.id,
            },
          );
        }
        throw new ToolGatewayHttpError(
          409,
          "Organization authorization is required",
          "organization_authorization_required",
          {
            connectionId: connection.id,
          },
        );
      }
      const audienceMembers = batchContext
        ? (batchContext.orgGrantMembersByGrantId.get(grant.id) ?? [])
        : await db
            .select({
              subjectType: connectionGrantMembers.subjectType,
              subjectId: connectionGrantMembers.subjectId,
            })
            .from(connectionGrantMembers)
            .where(
              and(
                eq(connectionGrantMembers.companyId, connection.companyId),
                eq(connectionGrantMembers.grantId, grant.id),
              ),
            );
      const activeAudienceMember = await hasActiveActingUserMembership();
      const hasAgentOrTeamAudience = audienceMembers.some(
        (member) => member.subjectType === "agent" || member.subjectType === "team",
      );
      let audienceAllowed: boolean;
      if (!hasAgentOrTeamAudience) {
        const memberSubjectIds = audienceMembers
          .filter((member) => member.subjectType === "user")
          .map((member) => member.subjectId);
        audienceAllowed = isConnectionGrantAudienceAllowed(
          memberSubjectIds,
          actingUserId,
          activeAudienceMember,
        );
      } else if (actingUserId !== null && !activeAudienceMember) {
        audienceAllowed = false;
      } else {
        const userIds = new Set(audienceMembers.filter((m) => m.subjectType === "user").map((m) => m.subjectId));
        const agentIds = new Set(audienceMembers.filter((m) => m.subjectType === "agent").map((m) => m.subjectId));
        const teamIds = new Set(audienceMembers.filter((m) => m.subjectType === "team").map((m) => m.subjectId));
        const [agentTeamIds, userTeamIds] = teamIds.size > 0
          ? await Promise.all([
              session.agentId
                ? (batchContext?.agentTeamIds ?? getActorTeamIds(db, connection.companyId, "agent", session.agentId))
                : Promise.resolve([] as string[]),
              actingUserId
                ? (batchContext?.userTeamIds ?? getActorTeamIds(db, connection.companyId, "user", actingUserId))
                : Promise.resolve([] as string[]),
            ])
          : [[], []];
        const userAllowed = actingUserId === null
          || userIds.has(actingUserId)
          || userTeamIds.some((id) => teamIds.has(id));
        const agentAllowed = !session.agentId
          || agentIds.has(session.agentId)
          || agentTeamIds.some((id) => teamIds.has(id));
        audienceAllowed = userAllowed && agentAllowed;
      }
      if (!audienceAllowed) {
        throw new ToolGatewayHttpError(
          403,
          "The acting user is not in this grant's audience",
          "grant_audience_denied",
          {
            connectionId: connection.id,
            grantId: grant.id,
            actingUserId,
          },
        );
      }
      return grant;
    };

    if (connection.credentialPolicy === "per_agent") {
      if (!session.agentId) {
        throw new ToolGatewayHttpError(
          409,
          "A dedicated agent authorization is required",
          "agent_authorization_required",
          {
            connectionId: connection.id,
          },
        );
      }
      const [agentGrant] = await db
        .select()
        .from(connectionGrants)
        .where(
          and(
            eq(connectionGrants.companyId, connection.companyId),
            eq(connectionGrants.connectionId, connection.id),
            eq(connectionGrants.kind, "agent"),
            agentGrantScope(db, session.agentId),
            eq(connectionGrants.status, "active"),
          ),
        )
        .orderBy(...agentGrantPreference(session.agentId))
        .limit(1);
      if (!agentGrant) {
        throw new ToolGatewayHttpError(
          409,
          "This agent's dedicated authorization is not connected",
          "agent_authorization_required",
          {
            connectionId: connection.id,
            agentId: session.agentId,
          },
        );
      }
      return agentGrant;
    }

    // The owner-selected connection install is the consent boundary for agent use.
    // `responsibleUserId` is resolved and persisted by the control plane, never
    // accepted from agent input, so a run carrying it uses that owner's grant
    // directly. Delegation is reserved for genuinely ownerless unattended runs.
    let userGrant =
      connection.credentialPolicy === "shared"
        ? undefined
        : await findUserGrant();
    if (
      !userGrant &&
      !actingUserId &&
      autonomous &&
      session.agentId &&
      connection.credentialPolicy !== "shared"
    ) {
      const delegated = batchContext?.delegatedGrantsByConnectionId !== undefined
        ? (batchContext.delegatedGrantsByConnectionId.get(connection.id) ?? []).map((grant) => ({ grant }))
        : await db
            .select({ grant: connectionGrants })
            .from(connectionGrantDelegations)
            .innerJoin(
              connectionGrants,
              and(
                eq(connectionGrants.id, connectionGrantDelegations.grantId),
                eq(
                  connectionGrants.companyId,
                  connectionGrantDelegations.companyId,
                ),
              ),
            )
            .where(
              and(
                eq(connectionGrantDelegations.companyId, connection.companyId),
                eq(connectionGrantDelegations.agentId, session.agentId),
                eq(connectionGrants.connectionId, connection.id),
                eq(connectionGrants.kind, "user"),
                eq(connectionGrants.status, "active"),
              ),
            );
      if (delegated.length > 1) {
        throw new ToolGatewayHttpError(
          409,
          "More than one delegated personal authorization matches this autonomous run",
          "ambiguous_personal_grant",
          {
            connectionId: connection.id,
            agentId: session.agentId,
          },
        );
      }
      userGrant = delegated[0]?.grant;
      if (userGrant?.subjectUserId) {
        let hasActiveOwnerMembership: boolean;
        if (batchContext && batchContext.activeMemberRolesByUserId.has(userGrant.subjectUserId)) {
          hasActiveOwnerMembership = batchContext.activeMemberRolesByUserId.get(userGrant.subjectUserId) !== null;
        } else {
          const [membership] = await db
            .select({ id: companyMemberships.id })
            .from(companyMemberships)
            .where(
              and(
                eq(companyMemberships.companyId, connection.companyId),
                eq(companyMemberships.principalType, "user"),
                eq(companyMemberships.principalId, userGrant.subjectUserId),
                eq(companyMemberships.status, "active"),
              ),
            )
            .limit(1);
          hasActiveOwnerMembership = Boolean(membership);
          batchContext?.activeMemberRolesByUserId.set(userGrant.subjectUserId, membership ? "member" : null);
        }
        if (!hasActiveOwnerMembership) {
          throw new ToolGatewayHttpError(
            403,
            "The delegated personal grant owner is not an active company member",
            "grant_owner_membership_inactive",
            {
              connectionId: connection.id,
              grantId: userGrant.id,
            },
          );
        }
      }
    }
    const resolution = userGrant
      ? "user"
      : resolveCredentialGrantKind(
          connection.credentialPolicy,
          actingUserId,
          false,
        );
    if (resolution === "user" && userGrant) return userGrant;
    if (resolution === "user_authorization_required") {
      if (actingUserId && allowInteraction)
        await createUserAuthorizationInteraction(
          session,
          connection,
          actingUserId,
        );
      throw new ToolGatewayHttpError(
        409,
        "User authorization is required",
        "user_authorization_required",
        {
          connectionId: connection.id,
          actingUserId,
        },
      );
    }
    return findOrganizationGrant();
  }
  return { resolveConnectionGrantForSession };
}
