import type { Request } from "express";
import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, type connectionGrants } from "@paperclipai/db";
import { notFound } from "../errors.js";
import { withFreshAuthorizationReads } from "../services/authorization-read-scope.js";
import { connectionManagementService } from "../services/connection-management.js";
import { dedicatedIdentityAgentIds } from "../services/tool-access/connections/agent-grant.js";
import type { ToolGatewayService } from "../services/tool-gateway.js";
import { assertCompanyAccess, hasCompanyAccess } from "./authz.js";
import { connectionRequestContext, connectionRequestUserId } from "./connection-management-authz.js";

export type ConcurrencyScheduler = <T>(task: () => Promise<T>) => Promise<T>;

export type AuthorizedConnectionRef = {
  connectionId: string;
  companyId: string;
  selfServiceUserId: string | null;
};

export type ToolMembershipRoleSummary = {
  unrestricted: boolean;
  role: string | null;
  isViewer: boolean;
  isActive: boolean;
};

export function createConcurrencyLimiter(maxConcurrency: number): ConcurrencyScheduler {
  let active = 0;
  const queue: Array<() => void> = [];
  const release = () => {
    active -= 1;
    const next = queue.shift();
    if (next) next();
  };
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= maxConcurrency) {
      await new Promise<void>((resolve) => {
        queue.push(resolve);
      });
    }
    active += 1;
    try {
      return await task();
    } finally {
      release();
    }
  };
}

export function resolveAuthorizedConnectionRef(req: Request): AuthorizedConnectionRef | null {
  const context = connectionRequestContext(req);
  const connectionId = context?.resource.connectionId;
  const companyId = context?.resource.companyId;
  if (!connectionId || !companyId) return null;
  if (!hasCompanyAccess(req, companyId)) {
    throw notFound("Tool connection not found");
  }
  assertCompanyAccess(req, companyId);
  return {
    connectionId,
    companyId,
    selfServiceUserId: context.resource.selfServiceUserId ?? null,
  };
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
      selfServiceUserId: connection.createdByUserId,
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
  TConnection extends { id: string; uid: string; companyId: string; credentialPolicy: string; createdByUserId?: string | null },
  TListed extends {
    connection: { id: string; uid: string };
    grants: Array<
      Pick<typeof connectionGrants.$inferSelect, "kind" | "status" | "subjectAgentId"> & {
        subjectUserId: string | null;
        createdByUserId: string | null;
        delegations?: Array<{ agentId: string }>;
      }
    >;
  },
  TMember,
  TCapabilities extends { canConfigure: boolean; canViewOtherPersonalIdentities: boolean },
  TGrantCapabilities,
>(params: {
  req: Request;
  connectionId: string;
  companyId: string;
  createdByUserId: string | null;
  fallbackConnection: TConnection | null;
  membership: ToolMembershipRoleSummary;
  getConnectionRow: (connectionId: string, companyId: string) => Promise<TConnection>;
  listConnectionGrants: (
    connectionId: string,
    companyId: string,
    existing: { id: string; companyId: string },
    options: { schedule: ConcurrencyScheduler },
  ) => Promise<TListed>;
  listConnectionAudienceMembers: (companyId: string) => Promise<TMember[]>;
  isToolConnectionManagerQuiet: (req: Request, companyId: string) => Promise<boolean>;
  describeConnectionCapabilities: (
    req: Request,
    connection: { id: string; companyId: string; createdByUserId?: string | null },
    readOptions: { knownIsManagerPromise: Promise<boolean>; schedule: ConcurrencyScheduler },
  ) => Promise<TCapabilities>;
  describeGrantCapabilities: (
    grant: TListed["grants"][number],
    context: { userId: string | null; isManager: boolean; mutationCapable: boolean },
  ) => TGrantCapabilities;
  canShareDedicatedAccount: (req: Request, companyId: string, grant: TListed["grants"][number]) => boolean;
}) {
  const { req, connectionId, companyId, createdByUserId, fallbackConnection, membership } = params;
  const likelyCanConfigure =
    membership.unrestricted
    || (membership.isActive && (membership.role === "owner" || membership.role === "admin"));
  const limit = createConcurrencyLimiter(4);
  const isManagerPromise = limit(() => params.isToolConnectionManagerQuiet(req, companyId));
  const [connection, listed, capabilities, isManager, prefetchedAudienceMembers] = await Promise.all([
    fallbackConnection
      ? Promise.resolve(fallbackConnection)
      : limit(() => params.getConnectionRow(connectionId, companyId)),
    params.listConnectionGrants(connectionId, companyId, { id: connectionId, companyId }, { schedule: limit }),
    params.describeConnectionCapabilities(
      req,
      { id: connectionId, companyId, createdByUserId },
      { knownIsManagerPromise: isManagerPromise, schedule: limit },
    ),
    isManagerPromise,
    likelyCanConfigure
      ? limit(() => params.listConnectionAudienceMembers(companyId))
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
  const visibleGrants = listed.grants.filter((grant) =>
    grant.kind === "organization"
    || capabilities.canViewOtherPersonalIdentities
    || (grantContext.userId !== null && grant.subjectUserId === grantContext.userId));
  return {
    ...listed,
    connection: { id: connection.id, uid: connection.uid },
    grants: visibleGrants.map((grant) => ({
      ...grant,
      capabilities: params.describeGrantCapabilities(grant, grantContext),
    })),
    capabilities,
    currentUserId: grantContext.userId,
    members,
    dedicatedAgentIds: dedicatedIdentityAgentIds(connection, listed.grants),
    canShareDedicatedIdentity: listed.grants.some((grant) =>
      grant.kind === "agent"
      && grant.status === "active"
      && params.canShareDedicatedAccount(req, connection.companyId, grant)),
  };
}
