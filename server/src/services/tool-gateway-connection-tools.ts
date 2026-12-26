import type { Db } from "@paperclipai/db";
import { measureRunPhase } from "./execution-preparation-timing.js";
import { connectionInstructionBlock } from "./connection-instructions.js";
import { googleWorkspaceGrantedScopes, isGoogleWorkspaceToolGranted, isGoogleWorkspaceUnifiedSlug } from "@paperclipai/shared";
import { slackToolsForSession } from "./connectors/slack-catalog.js";
import { microsoftTeamsToolsForSession } from "./connectors/microsoft-teams-catalog.js";
import { githubGuestBotConnectionForSession, githubBotToolsForSession } from "./chat-github-tools.js";
import { spekoToolsForSession } from "./voice/speko-agent-tools.js";
import { filterResolvedGitHubConnectionsForRun, resolveManagedGitHubIdentitySelection } from "./git-credentials.js";
import { pluginAppCatalogFor } from "./plugin-app-catalog.js";
import { and, eq, inArray } from "drizzle-orm";
import { companyMemberships, connectionGrantMembers, connectionGrantDelegations, connectionGrants, heartbeatRuns, toolCatalogEntries, toolConnections } from "@paperclipai/db";
import { isModelVisibleTool, ToolGatewayHttpError, asRecord, CONNECTED_MCP_TRANSPORTS, matchingToolDiscoveryScope, cachedInToolDiscoveryScope, sortedIdsCacheKey, sessionDiscoveryKey, type ToolGatewayDescriptor, type ToolGatewaySession, type RunCatalogCandidate } from "./tool-gateway-helpers.js";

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

export type PreloadedPolicyCatalog = {
  connections: Array<{
    id: string;
    companyId: string;
    applicationId: string | null;
    enabled: boolean;
    status: string;
    transport: string;
    agentAccessConfigured: boolean;
  }>;
  applications: Array<{
    id: string;
    companyId: string;
    applicationKey: string | null;
    status: string;
    type: string;
  }>;
  catalogEntries: Array<{
    id: string;
    companyId: string;
    connectionId: string | null;
    applicationId: string | null;
    riskLevel: typeof toolCatalogEntries.$inferSelect["riskLevel"];
    toolName: string | null;
    status: string;
    versionHash: string | null;
    schemaHash: string | null;
  }>;
};

type Ctx = {
  allTools: (...args: any[]) => any;
  connectedMcpCatalogForCompany: (...args: any[]) => Promise<any>;
  db: Db;
  resolveConnectionGrant: (...args: any[]) => Promise<any>;
} & Record<string, any>;

export function createToolGatewayConnectionTools(ctx: Ctx) {
  const { allTools, connectedMcpCatalogForCompany, db, resolveConnectionGrant } = ctx;
  async function connectionToolsForContext(
    session: ToolGatewaySession,
    candidateConnectionIds?: ReadonlySet<string>,
    candidateConnections?: ReadonlyArray<typeof toolConnections.$inferSelect>,
    runCandidates?: readonly RunCatalogCandidate[],
    preloadedGuestBotConnection?: Promise<string | null>,
    preloadedRun?: { responsibleUserId: string | null; invocationSource: string | null },
    policyCatalogOut?: PreloadedPolicyCatalog,
  ): Promise<ToolGatewayDescriptor[]> {
    if (candidateConnectionIds?.size === 0) return [];
    // Only guidance and skill authorization supply connection rows. Their schema-free
    // metadata must never populate a cache that can serve model-facing definitions.
    const policyOnly = candidateConnections !== undefined;
    const scope = runCandidates || policyOnly ? null : matchingToolDiscoveryScope(db, session);
    const sessionKey = scope ? sessionDiscoveryKey(session) : "";
    if (scope && candidateConnectionIds) {
      const cachedFull = scope.connectionTools.get(`${sessionKey}|*`);
      if (cachedFull) {
        const allTools = await cachedFull;
        return allTools.filter((tool: any) => Boolean(tool.connectionId && candidateConnectionIds.has(tool.connectionId)));
      }
    }
    const cacheKey = scope
      ? `${sessionKey}|${candidateConnectionIds ? sortedIdsCacheKey(candidateConnectionIds) : "*"}`
      : "";
    return cachedInToolDiscoveryScope(scope, scope?.connectionTools ?? null, cacheKey, async () => {
      const loadConnectedTools = async (): Promise<ToolGatewayDescriptor[]> => {
        if (
          candidateConnections &&
          !candidateConnections.some((connection) => CONNECTED_MCP_TRANSPORTS.has(connection.transport))
        ) {
          return [];
        }
        const runCandidateConnectionIds = runCandidates
          ? [...new Set(runCandidates.map((row) => row.connectionId))]
          : null;
        const preloadedActingUserId = runCandidates && preloadedRun !== undefined
          ? (session.createdByUserId ?? (session.identityContextId
            ? (session.responsibleUserId ?? null)
            : (preloadedRun?.responsibleUserId ?? session.responsibleUserId ?? null)))
          : null;
        const [guestBotConnection, catalogResult, preloadedGrantRows, preloadedOrgMemberRows, preloadedMembershipRows] = await Promise.all([
          preloadedGuestBotConnection ?? measureRunPhase("connectors.discovery.github", () =>
            cachedInToolDiscoveryScope(
              scope,
              scope?.guestBotConnection ?? null,
              `${session.companyId}\0${session.agentId ?? ""}\0${session.runId ?? ""}\0${session.issueId ?? ""}`,
              () => githubGuestBotConnectionForSession(db, session),
            ),
          ),
          measureRunPhase("connectors.discovery.connections", () => connectedMcpCatalogForCompany(
            session.companyId,
            candidateConnectionIds && { connectionIds: candidateConnectionIds, preserveToolNames: true },
            undefined,
            scope,
            runCandidates,
            policyOnly,
          )),
          runCandidateConnectionIds && runCandidateConnectionIds.length > 0
            ? db.select().from(connectionGrants).where(and(
                eq(connectionGrants.companyId, session.companyId),
                inArray(connectionGrants.connectionId, runCandidateConnectionIds),
                inArray(connectionGrants.status, ["active", "needs_reauthorization"]),
              ))
            : Promise.resolve(null),
          runCandidateConnectionIds && runCandidateConnectionIds.length > 0
            ? db
                .select({
                  grantId: connectionGrantMembers.grantId,
                  subjectType: connectionGrantMembers.subjectType,
                  subjectId: connectionGrantMembers.subjectId,
                })
                .from(connectionGrantMembers)
                .innerJoin(
                  connectionGrants,
                  and(
                    eq(connectionGrants.id, connectionGrantMembers.grantId),
                    eq(connectionGrants.companyId, connectionGrantMembers.companyId),
                  ),
                )
                .where(and(
                  eq(connectionGrantMembers.companyId, session.companyId),
                  inArray(connectionGrants.connectionId, runCandidateConnectionIds),
                  eq(connectionGrants.kind, "organization"),
                  eq(connectionGrants.isDefault, true),
                  eq(connectionGrants.status, "active"),
                ))
            : Promise.resolve(null),
          preloadedActingUserId
            ? db
                .select({ id: companyMemberships.id, role: companyMemberships.membershipRole })
                .from(companyMemberships)
                .where(and(
                  eq(companyMemberships.companyId, session.companyId),
                  eq(companyMemberships.principalType, "user"),
                  eq(companyMemberships.principalId, preloadedActingUserId),
                  eq(companyMemberships.status, "active"),
                ))
                .limit(1)
            : Promise.resolve(null),
        ]);
        const wanted = runCandidates && new Set(runCandidates.map(row => row.id));
        let connectedTools: any[] = catalogResult.tools
          .filter((tool: any) => !wanted || (tool.catalogEntryId && wanted.has(tool.catalogEntryId)))
          .filter(isModelVisibleTool)
          .filter((tool: any) => !guestBotConnection || !tool.connectionId || (tool.connectionId === guestBotConnection && tool.providerType === "paperclip_github_chat"));
        const connectionIds = [...new Set(connectedTools.flatMap((tool) => tool.connectionId ? [tool.connectionId] : []))];
        if (connectionIds.length) {
          const connectionIdSet = new Set(connectionIds);
          const preloadedById = new Map<string, typeof toolConnections.$inferSelect>(catalogResult.connectionsById);
          if (candidateConnections) {
            for (const connection of candidateConnections) {
              preloadedById.set(connection.id, connection);
            }
          }
          const allPreloaded = connectionIds.every((id) => preloadedById.has(id));
          const allGrantsPreloaded = preloadedGrantRows !== null && runCandidateConnectionIds !== null
            && connectionIds.every((id) => runCandidateConnectionIds.includes(id));
          const [grantRows, connections] = await Promise.all([
            allGrantsPreloaded
              ? Promise.resolve(preloadedGrantRows.filter((grant) => connectionIdSet.has(grant.connectionId)))
              : db.select().from(connectionGrants).where(and(
                  eq(connectionGrants.companyId, session.companyId),
                  inArray(connectionGrants.connectionId, connectionIds),
                  inArray(connectionGrants.status, ["active", "needs_reauthorization"]),
                )),
            allPreloaded
              ? Promise.resolve(connectionIds.map((id) => preloadedById.get(id)!))
              : db.select().from(toolConnections).where(and(
                  eq(toolConnections.companyId, session.companyId), inArray(toolConnections.id, connectionIds),
                )),
          ]);
          if (policyCatalogOut) {
            for (const connection of connections) {
              const cfg = asRecord(connection.config);
              policyCatalogOut.connections.push({
                id: connection.id,
                companyId: connection.companyId,
                applicationId: connection.applicationId,
                enabled: connection.enabled,
                status: connection.status,
                transport: connection.transport,
                agentAccessConfigured:
                  String(cfg?.agentAccessConfigured) === "true" ||
                  String(cfg?.mcpAgentAccessConfigured) === "true",
              });
            }
            for (const application of catalogResult.applicationsById.values()) {
              policyCatalogOut.applications.push({
                id: application.id,
                companyId: application.companyId,
                applicationKey: application.applicationKey,
                status: application.status,
                type: application.type,
              });
            }
            if (catalogResult.catalogEntries) {
              for (const entry of catalogResult.catalogEntries) {
                policyCatalogOut.catalogEntries.push(entry);
              }
            }
          }
          const hasActiveGrant = new Set<string>();
          const hasReauthGrant = new Set<string>();
          const activeGrantsByConnectionId = new Map<string, Array<typeof connectionGrants.$inferSelect>>();
          for (const grant of grantRows) {
            if (grant.status === "active") {
              hasActiveGrant.add(grant.connectionId);
              const list = activeGrantsByConnectionId.get(grant.connectionId);
              if (list) list.push(grant);
              else activeGrantsByConnectionId.set(grant.connectionId, [grant]);
            } else if (grant.status === "needs_reauthorization") {
              hasReauthGrant.add(grant.connectionId);
            }
          }
          const signInRequired = new Set<string>();
          for (const connId of hasReauthGrant) {
            if (!hasActiveGrant.has(connId)) signInRequired.add(connId);
          }
          connectedTools = connectedTools.filter((tool: any) => !tool.connectionId || !signInRequired.has(tool.connectionId));
          const googleWorkspaceConnections = connections.filter((item) => isGoogleWorkspaceUnifiedSlug(item.config.sourceTemplateKey));
          const needsGrantResolution = Boolean(runCandidates || googleWorkspaceConnections.length);
          let batchContext: BatchGrantResolutionContext | undefined;
          let preloadedEligibleRunConnections: typeof connections | undefined;
          if (needsGrantResolution) {
            const runRow = preloadedRun !== undefined
              ? preloadedRun
              : (session.runId && !session.identityContextId
                ? (await db
                    .select({
                      responsibleUserId: heartbeatRuns.responsibleUserId,
                      invocationSource: heartbeatRuns.invocationSource,
                    })
                    .from(heartbeatRuns)
                    .where(and(
                      eq(heartbeatRuns.id, session.runId),
                      eq(heartbeatRuns.companyId, session.companyId),
                    ))
                    .limit(1))[0] ?? null
                : null);
            const actingUserId = session.createdByUserId ?? (session.identityContextId
              ? (session.responsibleUserId ?? null)
              : (runRow?.responsibleUserId ?? session.responsibleUserId ?? null));
            const autonomous = !session.identityContextId &&
              (runRow?.invocationSource === "automation" || runRow?.invocationSource === "timer");
            const defaultOrgGrantIds: string[] = [];
            for (const list of activeGrantsByConnectionId.values()) {
              for (const grant of list) {
                if (grant.kind === "organization" && grant.isDefault) {
                  defaultOrgGrantIds.push(grant.id);
                }
              }
            }
            const defaultOrgGrantIdSet = new Set(defaultOrgGrantIds);
            const [pluginCatalog, membershipRows, orgMemberRows, delegatedRows, eligibleRunConnections] = await Promise.all([
              catalogResult.pluginApps && allPreloaded
                ? Promise.resolve(catalogResult.pluginApps)
                : pluginAppCatalogFor(db, connections),
              actingUserId
                ? (preloadedMembershipRows !== null && actingUserId === preloadedActingUserId
                    ? Promise.resolve(preloadedMembershipRows)
                    : db
                        .select({ id: companyMemberships.id, role: companyMemberships.membershipRole })
                        .from(companyMemberships)
                        .where(and(
                          eq(companyMemberships.companyId, session.companyId),
                          eq(companyMemberships.principalType, "user"),
                          eq(companyMemberships.principalId, actingUserId),
                          eq(companyMemberships.status, "active"),
                        ))
                        .limit(1))
                : Promise.resolve([]),
              defaultOrgGrantIds.length > 0
                ? (allGrantsPreloaded && preloadedOrgMemberRows !== null
                    ? Promise.resolve(preloadedOrgMemberRows.filter((row) => defaultOrgGrantIdSet.has(row.grantId)))
                    : db
                        .select({
                          grantId: connectionGrantMembers.grantId,
                          subjectType: connectionGrantMembers.subjectType,
                          subjectId: connectionGrantMembers.subjectId,
                        })
                        .from(connectionGrantMembers)
                        .where(and(
                          eq(connectionGrantMembers.companyId, session.companyId),
                          inArray(connectionGrantMembers.grantId, defaultOrgGrantIds),
                        )))
                : Promise.resolve([]),
              !actingUserId && autonomous && session.agentId
                ? db
                    .select({ grant: connectionGrants })
                    .from(connectionGrantDelegations)
                    .innerJoin(
                      connectionGrants,
                      and(
                        eq(connectionGrants.id, connectionGrantDelegations.grantId),
                        eq(connectionGrants.companyId, connectionGrantDelegations.companyId),
                      ),
                    )
                    .where(and(
                      eq(connectionGrantDelegations.companyId, session.companyId),
                      eq(connectionGrantDelegations.agentId, session.agentId),
                      inArray(connectionGrants.connectionId, connectionIds),
                      eq(connectionGrants.kind, "user"),
                      eq(connectionGrants.status, "active"),
                    ))
                : Promise.resolve(undefined),
              runCandidates
                ? (session.identityContextId
                    ? Promise.resolve(connections)
                    : filterResolvedGitHubConnectionsForRun({
                        db,
                        companyId: session.companyId,
                        agentId: session.agentId!,
                        responsibleUserId: session.responsibleUserId,
                        connections,
                      }))
                : Promise.resolve(undefined),
            ]);
            preloadedEligibleRunConnections = eligibleRunConnections;
            const orgGrantMembersByGrantId = new Map<string, Array<{ subjectType: string; subjectId: string }>>();
            for (const row of orgMemberRows) {
              const list = orgGrantMembersByGrantId.get(row.grantId);
              const entry = { subjectType: row.subjectType, subjectId: row.subjectId };
              if (list) list.push(entry);
              else orgGrantMembersByGrantId.set(row.grantId, [entry]);
            }
            let delegatedGrantsByConnectionId: Map<string, Array<typeof connectionGrants.$inferSelect>> | undefined;
            if (delegatedRows !== undefined) {
              delegatedGrantsByConnectionId = new Map();
              for (const row of delegatedRows) {
                const list = delegatedGrantsByConnectionId.get(row.grant.connectionId);
                if (list) list.push(row.grant);
                else delegatedGrantsByConnectionId.set(row.grant.connectionId, [row.grant]);
              }
            }
            const activeMemberRolesByUserId = new Map<string, string | null>();
            if (actingUserId) {
              activeMemberRolesByUserId.set(actingUserId, membershipRows[0]?.role ?? null);
            }
            if (delegatedRows && delegatedRows.length > 0) {
              const missingDelegatedUserIds = [
                ...new Set(
                  delegatedRows
                    .map((row) => row.grant.subjectUserId)
                    .filter((id): id is string => Boolean(id) && !activeMemberRolesByUserId.has(id!)),
                ),
              ];
              if (missingDelegatedUserIds.length > 0) {
                const delegatedMemberships = await db
                  .select({
                    principalId: companyMemberships.principalId,
                    role: companyMemberships.membershipRole,
                  })
                  .from(companyMemberships)
                  .where(and(
                    eq(companyMemberships.companyId, session.companyId),
                    eq(companyMemberships.principalType, "user"),
                    inArray(companyMemberships.principalId, missingDelegatedUserIds),
                    eq(companyMemberships.status, "active"),
                  ));
                for (const id of missingDelegatedUserIds) {
                  activeMemberRolesByUserId.set(id, null);
                }
                for (const member of delegatedMemberships) {
                  activeMemberRolesByUserId.set(member.principalId, member.role ?? "member");
                }
              }
            }
            batchContext = {
              pluginCatalog,
              run: runRow,
              actingUserId,
              activeMembership: actingUserId ? membershipRows.length > 0 : null,
              grantsByConnectionId: activeGrantsByConnectionId,
              orgGrantMembersByGrantId,
              delegatedGrantsByConnectionId,
              activeMemberRolesByUserId,
            };
          }
          const resolvedGrants = new Map<string, Awaited<ReturnType<typeof resolveConnectionGrant>>>();
          if (runCandidates) {
            const eligible = preloadedEligibleRunConnections ?? (session.identityContextId ? connections : await filterResolvedGitHubConnectionsForRun({
              db, companyId: session.companyId, agentId: session.agentId!, responsibleUserId: session.responsibleUserId, connections,
            }));
            const authorized = new Map<string, string | null>();
            await Promise.all(eligible.map(async (connection) => {
              try {
                const grant = await resolveConnectionGrant(session, connection, false, batchContext);
                resolvedGrants.set(connection.id, grant);
                authorized.set(connection.id, connectionInstructionBlock({ connection, grantId: grant.id }));
              } catch (error) {
                if (!(error instanceof ToolGatewayHttpError) || error.status >= 500) throw error;
              }
            }));
            connectedTools = connectedTools.flatMap((tool: any) => {
              if (!tool.connectionId || !authorized.has(tool.connectionId)) return [];
              const requiredInstructions = authorized.get(tool.connectionId);
              return [requiredInstructions ? { ...tool, requiredInstructions } : tool];
            });
          } else {
            // Even outside run-candidate search (e.g. direct discovery), connections
            // backed exclusively by team grants must remain hidden from non-members
            // and from agents whose responsibleUser is not in the team.
            const teamOnlyConnections = connections.filter((connection) => {
              const active = activeGrantsByConnectionId.get(connection.id) ?? [];
              return active.some((grant) => grant.kind === "team")
                && !active.some((grant) => grant.kind === "organization" && grant.isDefault);
            });
            if (teamOnlyConnections.length > 0) {
              const deniedTeamConnectionIds = new Set<string>();
              await Promise.all(teamOnlyConnections.map(async (connection) => {
                try {
                  const grant = await resolveConnectionGrant(session, connection, false, batchContext);
                  resolvedGrants.set(connection.id, grant);
                } catch (error) {
                  if (error instanceof ToolGatewayHttpError && error.status < 500) {
                    deniedTeamConnectionIds.add(connection.id);
                    return;
                  }
                  throw error;
                }
              }));
              if (deniedTeamConnectionIds.size > 0) {
                connectedTools = connectedTools.filter((tool: any) => !tool.connectionId || !deniedTeamConnectionIds.has(tool.connectionId));
              }
            }
          }
          if (googleWorkspaceConnections.length) {
            const scopesByConnectionId = new Map(await Promise.all(googleWorkspaceConnections.map(async (connection) => {
              let scopes: string[] = [];
              try {
                const grant = resolvedGrants.get(connection.id) ?? await resolveConnectionGrant(session, connection, false, batchContext);
                scopes = googleWorkspaceGrantedScopes(grant);
              }
              catch { /* Missing identity or consent never contributes tools. */ }
              return [connection.id, scopes] as const;
            })));
            connectedTools = connectedTools.filter((tool: any) => {
              const scopes = tool.connectionId ? scopesByConnectionId.get(tool.connectionId) : undefined;
              return !scopes || isGoogleWorkspaceToolGranted(tool.upstreamToolName ?? "", scopes);
            });
          }
        }
        return connectedTools;
      };
      if (runCandidates && !candidateConnectionIds) return loadConnectedTools();
      const [githubBotTools, slackTools, microsoftTeamsTools, spekoTools, connectedTools] = await Promise.all([
        measureRunPhase("connectors.discovery.github", () => githubBotToolsForSession(db, session, candidateConnectionIds)),
        measureRunPhase("connectors.discovery.slack", () => slackToolsForSession(db, session, candidateConnectionIds)),
        measureRunPhase("connectors.discovery.microsoft_teams", () => microsoftTeamsToolsForSession(db, session, candidateConnectionIds)),
        measureRunPhase("connectors.discovery.speko", () => spekoToolsForSession(db, session, candidateConnectionIds)),
        loadConnectedTools(),
      ]);
      return [
        ...githubBotTools,
        ...slackTools,
        ...microsoftTeamsTools,
        ...spekoTools,
        ...connectedTools,
      ];
    });
  }
  return { connectionToolsForContext };
}
