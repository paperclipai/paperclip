import type { Request } from "express";
import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, type toolCatalogEntries, type toolConnections } from "@paperclipai/db";
import type { ToolCatalogEntry, ToolConnectionInstall } from "@paperclipai/shared";
import { notFound } from "../errors.js";
import { createConcurrencyLimiter } from "../services/attention-summary-enrichment.js";
import { getActorTeamIds, withFreshAuthorizationReads } from "../services/authorization-read-scope.js";
import { connectionManagementService } from "../services/connection-management.js";
import { readConnectionCatalogRows } from "../services/tool-access/catalog/reader.js";
import { dedicatedIdentityAgentIds } from "../services/tool-access/connections/agent-grant.js";
import { readConnectionGrantRows } from "../services/tool-access/connections/grants.js";
import { readConnectionInstallRows } from "../services/tool-access/connections/installs.js";
import type { ToolGatewayService } from "../services/tool-gateway.js";
import { assertCompanyAccess, hasCompanyAccess } from "./authz.js";
import { connectionRequestContext, connectionRequestUserId } from "./connection-management-authz.js";

export type ConcurrencyScheduler = <T>(task: () => Promise<T>) => Promise<T>;

export type AuthorizedConnectionRef = {
  connectionId: string;
  companyId: string;
};

export type ToolMembershipRoleSummary = {
  unrestricted: boolean;
  role: string | null;
  isViewer: boolean;
  isActive: boolean;
};

export function resolveAuthorizedConnectionRef(req: Request): AuthorizedConnectionRef {
  const context = connectionRequestContext(req);
  const connectionId = context?.resource.connectionId;
  const companyId = context?.resource.companyId;
  if (!connectionId || !companyId || !hasCompanyAccess(req, companyId)) {
    throw notFound("Tool connection not found");
  }
  assertCompanyAccess(req, companyId);
  return { connectionId, companyId };
}

export function listAuthorizedConnectionInstalls(
  db: Db,
  ref: AuthorizedConnectionRef,
): Promise<ToolConnectionInstall[]> {
  return readConnectionInstallRows(db, ref.companyId, ref.connectionId);
}

export async function loadAuthorizedConnectionCatalog(params: {
  db: Db;
  ref: AuthorizedConnectionRef;
  getConnectionRow: (connectionId: string, companyId: string) => Promise<typeof toolConnections.$inferSelect>;
  listCatalog: (
    connection: typeof toolConnections.$inferSelect,
    prefetchedRows: Array<typeof toolCatalogEntries.$inferSelect>,
  ) => Promise<ToolCatalogEntry[]>;
}): Promise<ToolCatalogEntry[]> {
  const { db, ref } = params;
  const catalogPromise = readConnectionCatalogRows(db, ref.connectionId);
  catalogPromise.catch(() => undefined);
  const [connection, prefetchedRows] = await Promise.all([
    params.getConnectionRow(ref.connectionId, ref.companyId),
    catalogPromise,
  ]);
  return params.listCatalog(connection, prefetchedRows);
}

export async function describeConnectionCapabilitiesRead(params: {
  db: Db;
  req: Request;
  connection: { id: string; companyId: string };
  membership: ToolMembershipRoleSummary;
  isToolConnectionManagerQuiet: (req: Request, companyId: string) => Promise<boolean>;
  toolGateway?: ToolGatewayService;
  knownIsManagerPromise?: Promise<boolean>;
  schedule?: ConcurrencyScheduler;
}) {
  const { db, req, connection, membership, isToolConnectionManagerQuiet, toolGateway } = params;
  const run = params.schedule ?? (<T>(task: () => Promise<T>) => task());
  return withFreshAuthorizationReads(async () => {
    const mutationCapable = membership.unrestricted || (membership.isActive && !membership.isViewer);
    const management = connectionManagementService(db);
    const readContext = connectionRequestContext(req);
    const { selfServiceUserId: _omittedSelfServiceUserId, ...baseResource } = readContext?.resource ?? {};
    const resource = {
      ...baseResource,
      type: "connection_management" as const,
      companyId: connection.companyId,
      connectionId: connection.id,
      operation: "configure",
      readOnly: false,
    };
    const [editableAgentIds, manage, use, isManager, toolAccess] = await Promise.all([
      mutationCapable
        ? run(async () => {
            const companyAgents = await db
              .select({ id: agents.id })
              .from(agents)
              .where(eq(agents.companyId, connection.companyId));
            if (companyAgents.length === 0) return [] as string[];
            const agentCapabilities = await management.describeAgentInstallCapabilities(
              req.actor,
              resource,
              companyAgents.map((agent) => agent.id),
              { readContext },
            );
            const ids: string[] = [];
            for (let i = 0; i < companyAgents.length; i++) {
              if (agentCapabilities[i]?.allowed) ids.push(companyAgents[i].id);
            }
            return ids;
          })
        : Promise.resolve([] as string[]),
      run(() => management.capability(req.actor, "connections:configure", resource, { readContext })),
      run(() => management.capability(
        req.actor,
        "connections:test",
        { ...resource, operation: "use" },
        { mutation: false, readContext },
      )),
      params.knownIsManagerPromise ?? run(() => isToolConnectionManagerQuiet(req, connection.companyId)),
      req.actor.type === "agent" && req.actor.agentId && toolGateway
        ? run(() => toolGateway.summarizeConnectionAccessForAgent({
            companyId: connection.companyId,
            connectionId: connection.id,
            agentId: req.actor.agentId!,
            heartbeatRunId: req.actor.runId,
            issueId: resource.issueId,
            projectId: resource.projectId,
          }))
        : Promise.resolve(null),
    ]);
    const usage = toolAccess
      ? {
          ...use,
          allowed: use.allowed && toolAccess.allowedCount > 0,
          reason: !use.allowed
            ? use.reason
            : toolAccess.allowedCount > 0
              ? "Configured actions are allowed; each call reauthorizes."
              : toolAccess.askFirstCount > 0
                ? "Configured actions require approval."
                : "No configured actions are available.",
          requiresApproval: toolAccess.askFirstCount > 0,
          allowedCount: toolAccess.allowedCount,
          askFirstCount: toolAccess.askFirstCount,
        }
      : use;
    const canConfigure = manage.allowed;
    return {
      canConfigure,
      management: manage,
      usage,
      canCreateOrganizationGrant: canConfigure,
      canSetCompanyInstall: canConfigure,
      canConnectAsCurrentUser: Boolean(connectionRequestUserId(req)) && mutationCapable,
      canManageAgentInstalls: mutationCapable && editableAgentIds.length > 0,
      canViewOtherPersonalIdentities: req.actor.type === "board" && isManager,
      editableAgentIds,
    };
  });
}

export async function loadConnectionGrantsPayload<
  TConnection extends { id: string; uid: string; companyId: string; credentialPolicy: string },
  TMember,
  TCapabilities extends { canConfigure: boolean; canViewOtherPersonalIdentities: boolean },
  TGrantCapabilities,
>(params: {
  db: Db;
  req: Request;
  ref: AuthorizedConnectionRef;
  membership: ToolMembershipRoleSummary;
  getConnectionRow: (connectionId: string, companyId: string) => Promise<TConnection>;
  listConnectionAudienceMembers: (companyId: string) => Promise<TMember[]>;
  isToolConnectionManagerQuiet: (req: Request, companyId: string) => Promise<boolean>;
  describeConnectionCapabilities: (
    req: Request,
    connection: { id: string; companyId: string },
    readOptions: { knownIsManagerPromise: Promise<boolean>; schedule: ConcurrencyScheduler },
  ) => Promise<TCapabilities>;
  describeGrantCapabilities: (
    grant: { kind: string; subjectUserId: string | null; createdByUserId: string | null },
    context: { userId: string | null; isManager: boolean; mutationCapable: boolean },
  ) => TGrantCapabilities;
  canShareDedicatedAccount: (req: Request, companyId: string, grant: { createdByUserId?: string | null }) => boolean;
}) {
  const { db, req, ref, membership } = params;
  const likelyCanConfigure =
    membership.unrestricted
    || (membership.isActive && (membership.role === "owner" || membership.role === "admin"));
  const limit = createConcurrencyLimiter(4);
  const isManagerPromise = limit(() => params.isToolConnectionManagerQuiet(req, ref.companyId));
  const [connection, grants, capabilities, isManager, prefetchedAudienceMembers] = await Promise.all([
    limit(() => params.getConnectionRow(ref.connectionId, ref.companyId)),
    readConnectionGrantRows(db, ref.companyId, ref.connectionId, limit),
    params.describeConnectionCapabilities(
      req,
      { id: ref.connectionId, companyId: ref.companyId },
      { knownIsManagerPromise: isManagerPromise, schedule: limit },
    ),
    isManagerPromise,
    likelyCanConfigure
      ? limit(() => params.listConnectionAudienceMembers(ref.companyId))
      : Promise.resolve<TMember[] | null>(null),
  ]);
  const grantContext = {
    userId: connectionRequestUserId(req) ?? null,
    isManager,
    mutationCapable: membership.unrestricted || (membership.isActive && !membership.isViewer),
  };
  const members = capabilities.canConfigure
    ? (prefetchedAudienceMembers ?? await params.listConnectionAudienceMembers(connection.companyId))
    : [];
  const hasTeamGrants = grants.some((grant) => grant.kind === "team" && grant.subjectTeamId);
  let accessibleTeamIds: Set<string> | null = null;
  if (hasTeamGrants) {
    if (req.actor.type === "agent" && req.actor.agentId) {
      const [agentTeams, userTeams] = await Promise.all([
        getActorTeamIds(db, connection.companyId, "agent", req.actor.agentId),
        grantContext.userId
          ? getActorTeamIds(db, connection.companyId, "user", grantContext.userId)
          : Promise.resolve(null),
      ]);
      const userTeamSet = userTeams ? new Set(userTeams) : null;
      accessibleTeamIds = new Set(
        agentTeams.filter((teamId) => !userTeamSet || userTeamSet.has(teamId)),
      );
    } else if (grantContext.userId) {
      accessibleTeamIds = new Set(await getActorTeamIds(db, connection.companyId, "user", grantContext.userId));
    } else {
      accessibleTeamIds = new Set();
    }
  }
  const visibleGrants = grants.filter((grant) => {
    if (grant.kind === "team") {
      return Boolean(grant.subjectTeamId && accessibleTeamIds?.has(grant.subjectTeamId));
    }
    return (
      grant.kind === "organization"
      || (grant.kind === "agent" && capabilities.canConfigure)
      || capabilities.canViewOtherPersonalIdentities
      || (grantContext.userId !== null && grant.subjectUserId === grantContext.userId)
    );
  });
  return {
    connection: { id: connection.id, uid: connection.uid },
    grants: visibleGrants.map((grant) => ({
      ...grant,
      capabilities: params.describeGrantCapabilities(grant, grantContext),
    })),
    capabilities,
    currentUserId: grantContext.userId,
    members,
    dedicatedAgentIds: dedicatedIdentityAgentIds(connection, grants),
    canShareDedicatedIdentity: grants.some((grant) =>
      grant.kind === "agent"
      && grant.status === "active"
      && params.canShareDedicatedAccount(req, connection.companyId, grant)),
  };
}
