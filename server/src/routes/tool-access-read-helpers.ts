import type { Request } from "express";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  connectionGrantDelegations,
  connectionGrantMembers,
  connectionGrants,
  toolCatalogEntries,
  toolConnectionInstalls,
  type toolConnections,
} from "@paperclipai/db";
import type { ToolCatalogEntry, ToolConnectionInstall } from "@paperclipai/shared";
import { notFound } from "../errors.js";
import { createConcurrencyLimiter } from "../services/attention-summary-enrichment.js";
import { withFreshAuthorizationReads } from "../services/authorization-read-scope.js";
import { connectionManagementService } from "../services/connection-management.js";
import { dedicatedIdentityAgentIds } from "../services/tool-access/connections/agent-grant.js";
import { toConnectionGrant, toConnectionInstall } from "../services/tool-access/connections/projection.js";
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

export async function listAuthorizedConnectionInstalls(
  db: Db,
  ref: AuthorizedConnectionRef,
): Promise<ToolConnectionInstall[]> {
  const rows = await db
    .select()
    .from(toolConnectionInstalls)
    .where(and(
      eq(toolConnectionInstalls.companyId, ref.companyId),
      eq(toolConnectionInstalls.connectionId, ref.connectionId),
    ))
    .orderBy(asc(toolConnectionInstalls.targetType), asc(toolConnectionInstalls.targetId));
  return rows.map(toConnectionInstall);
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
  const catalogPromise = db
    .select()
    .from(toolCatalogEntries)
    .where(eq(toolCatalogEntries.connectionId, ref.connectionId))
    .orderBy(desc(toolCatalogEntries.updatedAt))
    .then((rows) => rows);
  catalogPromise.catch(() => undefined);
  const [connection, prefetchedRows] = await Promise.all([
    params.getConnectionRow(ref.connectionId, ref.companyId),
    catalogPromise,
  ]);
  return params.listCatalog(connection, prefetchedRows);
}

async function listAuthorizedConnectionGrantRows(
  db: Db,
  ref: AuthorizedConnectionRef,
  run: ConcurrencyScheduler,
) {
  const grants = await run(() =>
    db
      .select()
      .from(connectionGrants)
      .where(and(
        eq(connectionGrants.companyId, ref.companyId),
        eq(connectionGrants.connectionId, ref.connectionId),
      ))
      .orderBy(desc(connectionGrants.isDefault), desc(connectionGrants.updatedAt))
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
              .where(and(
                eq(connectionGrantMembers.companyId, ref.companyId),
                inArray(connectionGrantMembers.grantId, grantIds),
              ))
              .then((rows) => rows),
          ),
          run(() =>
            db
              .select()
              .from(connectionGrantDelegations)
              .where(and(
                eq(connectionGrantDelegations.companyId, ref.companyId),
                inArray(connectionGrantDelegations.grantId, grantIds),
              ))
              .then((rows) => rows),
          ),
        ]);
  return grants.map((grant) => ({
    ...toConnectionGrant(grant),
    members: members.filter((member) => member.grantId === grant.id),
    delegations: delegations.filter((delegation) => delegation.grantId === grant.id),
  }));
}

export async function describeConnectionCapabilitiesRead(params: {
  db: Db;
  req: Request;
  connection: { id: string; companyId: string; createdByUserId?: string | null };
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
    const resource = {
      ...readContext?.resource,
      type: "connection_management" as const,
      companyId: connection.companyId,
      connectionId: connection.id,
      operation: "configure",
      readOnly: false,
      ...(connection.createdByUserId !== undefined ? { selfServiceUserId: connection.createdByUserId } : {}),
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
    listAuthorizedConnectionGrantRows(db, ref, limit),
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
  const visibleGrants = grants.filter((grant) =>
    grant.kind === "organization"
    || capabilities.canViewOtherPersonalIdentities
    || (grantContext.userId !== null && grant.subjectUserId === grantContext.userId));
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
