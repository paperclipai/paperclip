import { assertAgentInteraction } from "./agent-interaction-policy.js";
import { currentPluginInteractionOrigin } from "./plugin-interaction-context.js";
import { authorizationCheckScopeActive, readOncePerAuthorizationCheck, withFreshAuthorizationReads } from "./authorization-read-scope.js";
import { inUuidArray } from "../database-id-filter.js";
import { and, eq, inArray, or } from "drizzle-orm";
import { isUuidLike } from "@paperclipai/shared";
import { agents, agentApiKeys, companyMemberships, heartbeatRuns, runIdentityContexts, issues, projects, toolApplications, toolCatalogEntries, toolConnections, toolConnectionInstalls, toolProfiles, toolProfileEntries, toolProfileBindings, toolMcpGateways, aiConnectionPools, connectionGrants, routines, type Db } from "@paperclipai/db";
import { forbidden } from "../errors.js";
import { authorizationService, authorizationDeniedDetails, canActorReadIssuePrivacy, canActorReadProjectPrivacy, type AuthorizationActor, type AuthorizationDecision } from "./authorization.js";
import { captureRunIdentity, runIdentityTaskFields, type RunIdentityCapture } from "./run-identity.js";
import type { LogActivityInput } from "./activity-log.js";
import type { ConnectionManagementAction, ConnectionManagementResource } from "./connection-management-policy.js";

export type ConnectionManagementContext = {
  actor: AuthorizationActor;
  responsibleUserId: string | null;
  resource: ConnectionManagementResource;
  workContext: { runId: string | null; issueId: string | null; projectId: string | null };
  decision: AuthorizationDecision;
  audit: Pick<LogActivityInput, "actorType" | "actorId" | "agentId" | "runId" | "agentApiKeyId" | "responsibleUserIdOverride" | "authorization">;
  reauthorize: (continuation?: { afterHumanAction: true }) => Promise<void>;
};

type CapturedConnectionRun = RunIdentityCapture<"task_authorization">;
const connectionReadRuns = new WeakMap<ConnectionManagementContext, CapturedConnectionRun>();

type ProfileAuthorizationBatch = {
  companyId: string;
  companyAgentIds?: ReadonlySet<string>;
  profiles: Map<string, typeof toolProfiles.$inferSelect>;
  bindingsByProfileId: Map<string, (typeof toolProfileBindings.$inferSelect)[]>;
  gatewaysByProfileId: Map<string, Array<{ id: string }>>;
  entriesByProfileId: Map<string, (typeof toolProfileEntries.$inferSelect)[]>;
  catalogEntriesById: Map<string, { id: string; connectionId: string; applicationId: string | null }>;
  applicationIds: Set<string>;
  connectionsByApplicationId: Map<string, string[]>;
  activeCatalogConnectionIdsByProfileId: Map<string, string[]>;
};

type AuthorizationOptions = { targetAgentIds?: string[]; mutation?: boolean; afterHumanAction?: boolean; expandedProfile?: boolean; gatewayContextChecked?: boolean; readContext?: ConnectionManagementContext; capabilityProbe?: boolean; probeScope?: CapabilityProbeScope; profileAuthorizationBatch?: ProfileAuthorizationBatch };

/**
 * Shares one actor's own reads (agent, run identity and task) across the
 * capability probes of a single description, such as one connection search.
 * Probes only describe what the actor may do; every mutation and human
 * continuation still authorizes afresh. Create one per description.
 */
export type CapabilityProbeScope = {
  readonly actor: AuthorizationActor;
  reads: Map<string, Promise<unknown>>;
};

export function createCapabilityProbeScope(actor: AuthorizationActor): CapabilityProbeScope {
  return { actor, reads: new Map() };
}
type PreparedAuthorization = {
  actor: AuthorizationActor;
  action: ConnectionManagementAction;
  resource: ConnectionManagementResource;
  options: AuthorizationOptions;
  responsibleUserId: string | null;
  workContext: ConnectionManagementContext["workContext"];
  capturedRun: CapturedConnectionRun | undefined;
  expandedTargets: Set<string>;
  prefetchedCompanyTargets?: ReadonlySet<string>;
  referencedConnections: string[];
  currentGatewayResource: ConnectionManagementResource | undefined;
  savedConnection: boolean;
};
type ConnectionCapability = { allowed: boolean; reason: string; operation: string };

export function responsibleConnectionUser(actor: AuthorizationActor): string | null {
  return (actor.type === "agent" ? actor.onBehalfOfUserId : actor.userId) ?? null;
}

/** Installation changes require the same agent-edit authority at every entry point. */
export async function assertAgentConnectionInstallAccess(db: Db, actor: AuthorizationActor, companyId: string, agentIds: string[]) {
  const authorization = authorizationService(db);
  await assertAgentToolAssignmentInteractions(db, actor.type === "agent" ? actor.agentId : null, companyId, agentIds);
  for (const agentId of new Set(agentIds)) {
    const [agent] = await db.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId))).limit(1);
    if (!agent) throw forbidden("The target agent is not available in this company");
    const decision = await authorization.decide({
      actor, action: "agent_config:update", resource: { type: "agent", companyId, agentId }, scope: { targetAgentId: agentId },
    });
    if (!decision.allowed) throw forbidden(`You cannot edit agent ${agentId}, so you cannot change its connection installs`, authorizationDeniedDetails(decision));
  }
}

export async function assertAgentToolAssignmentInteractions(db: Db, actorAgentId: string | null | undefined,
  companyId: string, agentIds: readonly string[], lock = typeof (db as unknown as { nestedIndex?: number }).nestedIndex === "number") {
  const targets = [...new Set(agentIds)].sort();
  // The row lock keeps a peer's interaction policy fixed until commit. An agent
  // configuring only itself has no peer policy to check, so locking its own row
  // only adds an agent-row -> runtime-advisory lock order that deadlocks with
  // writers taking them the other way round.
  const actor = currentPluginInteractionOrigin()?.agentId ?? actorAgentId;
  const lockPeers = lock && targets.some(targetAgentId => targetAgentId !== actor);
  for (const [index, targetAgentId] of targets.entries()) {
    await assertAgentInteraction(db, { companyId, actorAgentId, operation: "configure", targetAgentId,
      lock: index === 0 && lockPeers ? "update" : false, lockAgentIds: index === 0 ? targets : undefined });
  }
}

/** Used at HTTP and service boundaries; capability probes call the same evaluator. */
export function connectionManagementService(db: Db) {
  const authorization = authorizationService(db);

  function companyAgentIds(companyId: string): Promise<string[]> {
    return readOncePerAuthorizationCheck(`connection-management:company-agent-ids:${companyId}`, async () =>
      (await db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, companyId))).map(agent => agent.id));
  }

  async function loadProfileAuthorizationBatch(companyId: string, profileIds: readonly string[]): Promise<ProfileAuthorizationBatch> {
    const ids = [...new Set(profileIds)];
    const batch: ProfileAuthorizationBatch = {
      companyId,
      profiles: new Map(),
      bindingsByProfileId: new Map(),
      gatewaysByProfileId: new Map(),
      entriesByProfileId: new Map(),
      catalogEntriesById: new Map(),
      applicationIds: new Set(),
      connectionsByApplicationId: new Map(),
      activeCatalogConnectionIdsByProfileId: new Map(),
    };
    if (!ids.length) return batch;

    const [profiles, bindings, gateways, entries] = await Promise.all([
      db.select().from(toolProfiles).where(and(eq(toolProfiles.companyId, companyId), inArray(toolProfiles.id, ids))),
      db.select().from(toolProfileBindings).where(inArray(toolProfileBindings.profileId, ids)),
      db.select({ id: toolMcpGateways.id, profileId: toolMcpGateways.profileId }).from(toolMcpGateways)
        .where(and(eq(toolMcpGateways.companyId, companyId), inArray(toolMcpGateways.profileId, ids))),
      db.select().from(toolProfileEntries).where(and(eq(toolProfileEntries.companyId, companyId), inArray(toolProfileEntries.profileId, ids))),
    ]);
    profiles.forEach(profile => batch.profiles.set(profile.id, profile));
    for (const id of ids) {
      batch.bindingsByProfileId.set(id, []);
      batch.gatewaysByProfileId.set(id, []);
      batch.entriesByProfileId.set(id, []);
    }
    bindings.forEach(binding => batch.bindingsByProfileId.get(binding.profileId)?.push(binding));
    gateways.forEach(gateway => {
      if (gateway.profileId) batch.gatewaysByProfileId.get(gateway.profileId)?.push({ id: gateway.id });
    });
    entries.forEach(entry => batch.entriesByProfileId.get(entry.profileId)?.push(entry));
    if (bindings.length || gateways.length) {
      batch.companyAgentIds = new Set(await companyAgentIds(companyId));
    }

    const catalogIds = new Set<string>();
    const applicationIds = new Set<string>();
    const toolNamesByProfile = new Map<string, Set<string>>();
    const riskLevelsByProfile = new Map<string, Set<string>>();
    let needsAllActiveCatalogEntries = false;
    for (const profile of profiles) {
      const profileEntries = batch.entriesByProfileId.get(profile.id) ?? [];
      for (const entry of profileEntries) {
        if (entry.selectorType === "application" && entry.applicationId) applicationIds.add(entry.applicationId);
        if (entry.catalogEntryId) catalogIds.add(entry.catalogEntryId);
      }
      const toolNames = new Set(profileEntries.flatMap(entry =>
        entry.selectorType === "tool_name" && entry.toolName ? [entry.toolName] : []));
      const riskLevels = new Set(profileEntries.flatMap(entry =>
        entry.selectorType === "risk_level" && entry.riskLevel ? [entry.riskLevel] : []));
      toolNamesByProfile.set(profile.id, toolNames);
      riskLevelsByProfile.set(profile.id, riskLevels);
      if (profile.defaultAction === "allow") needsAllActiveCatalogEntries = true;
    }

    const [selectedCatalogEntries, activeCatalogEntries] = await Promise.all([
      catalogIds.size
        ? db.select({ id: toolCatalogEntries.id, connectionId: toolCatalogEntries.connectionId, applicationId: toolCatalogEntries.applicationId })
          .from(toolCatalogEntries)
          .where(and(eq(toolCatalogEntries.companyId, companyId), inArray(toolCatalogEntries.id, [...catalogIds])))
        : Promise.resolve([]),
      needsAllActiveCatalogEntries || [...toolNamesByProfile.values(), ...riskLevelsByProfile.values()].some(values => values.size)
        ? db.selectDistinct({
          connectionId: toolCatalogEntries.connectionId,
          toolName: toolCatalogEntries.toolName,
          riskLevel: toolCatalogEntries.riskLevel,
        }).from(toolCatalogEntries).where(and(
          eq(toolCatalogEntries.companyId, companyId),
          eq(toolCatalogEntries.status, "active"),
          needsAllActiveCatalogEntries ? undefined : or(
            [...toolNamesByProfile.values()].some(values => values.size)
              ? inArray(toolCatalogEntries.toolName, [...new Set([...toolNamesByProfile.values()].flatMap(values => [...values]))])
              : undefined,
            [...riskLevelsByProfile.values()].some(values => values.size)
              ? inArray(toolCatalogEntries.riskLevel, [...new Set([...riskLevelsByProfile.values()].flatMap(values => [...values]))])
              : undefined,
          ),
        ))
        : Promise.resolve([]),
    ]);
    selectedCatalogEntries.forEach(entry => batch.catalogEntriesById.set(entry.id, entry));
    selectedCatalogEntries.forEach(entry => { if (entry.applicationId) applicationIds.add(entry.applicationId); });
    const [applications, connections] = await Promise.all([
      applicationIds.size
        ? db.select({ id: toolApplications.id }).from(toolApplications)
          .where(and(eq(toolApplications.companyId, companyId), inArray(toolApplications.id, [...applicationIds])))
        : Promise.resolve([]),
      applicationIds.size
        ? db.select({ id: toolConnections.id, applicationId: toolConnections.applicationId }).from(toolConnections)
          .where(and(eq(toolConnections.companyId, companyId), inArray(toolConnections.applicationId, [...applicationIds])))
        : Promise.resolve([]),
    ]);
    applications.forEach(application => batch.applicationIds.add(application.id));
    for (const applicationId of applicationIds) batch.connectionsByApplicationId.set(applicationId, []);
    connections.forEach(connection => {
      if (connection.applicationId) batch.connectionsByApplicationId.get(connection.applicationId)?.push(connection.id);
    });

    for (const profile of profiles) {
      const names = toolNamesByProfile.get(profile.id) ?? new Set<string>();
      const risks = riskLevelsByProfile.get(profile.id) ?? new Set<string>();
      const selectedConnections = profile.defaultAction === "allow"
        ? activeCatalogEntries.map(entry => entry.connectionId)
        : activeCatalogEntries
          .filter(entry => (entry.toolName != null && names.has(entry.toolName)) || (entry.riskLevel != null && risks.has(entry.riskLevel)))
          .map(entry => entry.connectionId);
      batch.activeCatalogConnectionIdsByProfileId.set(profile.id, selectedConnections);
    }
    return batch;
  }

  async function prepareAuthorization(
    actor: AuthorizationActor,
    action: ConnectionManagementAction,
    resource: ConnectionManagementResource,
    options: AuthorizationOptions,
  ): Promise<PreparedAuthorization> {
    const responsibleUserId = responsibleConnectionUser(actor);
    let workContext: ConnectionManagementContext["workContext"] = { runId: null, issueId: null, projectId: null };
    let capturedRun: CapturedConnectionRun | undefined;
    const probeScope = options.capabilityProbe && !options.afterHumanAction && options.probeScope?.actor === actor ? options.probeScope : undefined;
    const probeRead = <T,>(key: string, read: () => Promise<T>): Promise<T> => {
      if (!probeScope) return read();
      const scoped = `${resource.companyId}\0${key}`;
      let pending = probeScope.reads.get(scoped) as Promise<T> | undefined;
      if (!pending) {
        // A query builder runs once per then/catch; settle it into one promise.
        pending = (async () => await read())();
        probeScope.reads.set(scoped, pending);
        pending.catch(() => { if (probeScope.reads.get(scoped) === pending) probeScope.reads.delete(scoped); });
      }
      return pending;
    };
    if (actor.type === "agent") {
      if (!responsibleUserId || !actor.agentId || actor.companyId !== resource.companyId) {
        throw forbidden("Connection management requires a responsible user in this company");
      }
      const agentId = actor.agentId;
      const [agent] = await probeRead(`agent:${agentId}`, () => db.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.companyId, resource.companyId))));
      if (!agent || ["terminated", "pending_approval", "paused"].includes(agent.status)) throw forbidden("Agent is not active");
      if (actor.keyId) {
        const [key] = await db.select().from(agentApiKeys).where(and(eq(agentApiKeys.id, actor.keyId), eq(agentApiKeys.agentId, actor.agentId), eq(agentApiKeys.companyId, resource.companyId)));
        if (!key || key.revokedAt || key.responsibleUserId !== responsibleUserId || (key.scopeConfig && key.scopeConfig.kind !== "standard")) throw forbidden("Agent key authority is no longer valid");
      }
      if (actor.runId) {
        const reusable = (options.capabilityProbe || (options.mutation === false && action === "connections:read")) && !options.afterHumanAction && options.readContext?.actor === actor && options.readContext.resource.companyId === resource.companyId
          ? connectionReadRuns.get(options.readContext) : undefined;
        const captured = reusable ?? (options.afterHumanAction ? await (async () => {
          const [run] = await db.select(runIdentityTaskFields).from(heartbeatRuns).where(and(eq(heartbeatRuns.id, actor.runId!), eq(heartbeatRuns.agentId, actor.agentId!), eq(heartbeatRuns.companyId, resource.companyId)));
          if (!run || !["running", "succeeded"].includes(run.status)) throw forbidden("The originating run cannot continue this authentication");
          const [pending] = await db.select().from(runIdentityContexts).where(and(eq(runIdentityContexts.runId, run.id), eq(runIdentityContexts.status, "pending")));
          if (pending) throw forbidden("Run identity is being reconciled");
          return { run, context: null };
        })() : await probeRead(`run:${actor.agentId}:${actor.runId}`, () => captureRunIdentity(db, { companyId: resource.companyId, agentId: actor.agentId!, runId: actor.runId! }, { readScope: "task_authorization" })));
        capturedRun = captured;
        const { run, context } = captured;
        if ((context?.responsibleUserId ?? run.responsibleUserId) !== responsibleUserId) throw forbidden("Run responsible-user authority has changed");
        const snapshot = run.contextSnapshot ?? {};
        const issueId = run.issueId ?? (typeof snapshot.issueId === "string" ? snapshot.issueId : typeof snapshot.taskId === "string" ? snapshot.taskId : null);
        const [issue] = issueId ? await probeRead(`issue:${issueId}`, () => db.select().from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, resource.companyId)))) : [];
        workContext = { runId: run.id, issueId, projectId: issue?.projectId ?? null };
        if (issueId && (!issue || issue.assigneeAgentId !== actor.agentId || ["cancelled", "done"].includes(issue.status))) throw forbidden("Run no longer owns an eligible task");
        if (snapshot.paperclipSkillTest || issue?.workMode === "skill_test") throw forbidden("Skill tests cannot administer connections");
        if ((options.mutation ?? action !== "connections:read") && issue && issue.workMode !== "standard") throw forbidden("Connection changes are unavailable in Ask and Plan modes");
      }
    }
    const expandedTargets = new Set(options.targetAgentIds ?? []);
    let prefetchedCompanyTargets: ReadonlySet<string> | undefined;
    const referencedConnections: string[] = [];
    let currentGatewayResource: ConnectionManagementResource | undefined;
    let savedConnection = false;
    if (resource.gatewayId && !options.gatewayContextChecked) {
      const [gateway] = await db.select().from(toolMcpGateways).where(and(eq(toolMcpGateways.id, resource.gatewayId), eq(toolMcpGateways.companyId, resource.companyId)));
      if (!gateway) throw forbidden("Gateway is unavailable in this company");
      // Explicit null is the proposed cleared binding, not an omitted selector.
      resource = { ...resource,
        profileId: Object.hasOwn(resource, "profileId") ? resource.profileId : gateway.profileId,
        projectId: Object.hasOwn(resource, "projectId") ? resource.projectId : gateway.projectId,
        issueId: Object.hasOwn(resource, "issueId") ? resource.issueId : gateway.issueId,
      };
      if (gateway.agentId) expandedTargets.add(gateway.agentId);
      // Authorize both sides of a binding change. The saved side is read afresh
      // on reauthorization, even when the request context holds an older binding.
      if (resource.profileId !== gateway.profileId || resource.projectId !== gateway.projectId || resource.issueId !== gateway.issueId) {
        currentGatewayResource = { ...resource, profileId: gateway.profileId, projectId: gateway.projectId, issueId: gateway.issueId };
      }
    }
    if (resource.profileId && !options.expandedProfile) {
      const profileBatch = options.profileAuthorizationBatch?.companyId === resource.companyId
        ? options.profileAuthorizationBatch
        : undefined;
      const [profile] = profileBatch
        ? [profileBatch.profiles.get(resource.profileId)]
        : await db.select().from(toolProfiles).where(and(eq(toolProfiles.id, resource.profileId), eq(toolProfiles.companyId, resource.companyId)));
      if (!profile) throw forbidden("Profile is unavailable in this company");
      // Managed installation profiles can be empty while their labels still
      // identify the connection they administer.
      if (profile.profileKey.startsWith("app:") && isUuidLike(profile.profileKey.slice(4))) referencedConnections.push(profile.profileKey.slice(4));
      const bindings = profileBatch
        ? profileBatch.bindingsByProfileId.get(profile.id) ?? []
        : await db.select().from(toolProfileBindings).where(eq(toolProfileBindings.profileId, profile.id));
      for (const binding of bindings) {
        if (binding.targetType === "agent") expandedTargets.add(binding.targetId);
        if (binding.targetType === "company") {
          const companyIds = profileBatch?.companyAgentIds ?? new Set(await companyAgentIds(resource.companyId));
          companyIds.forEach(agentId => expandedTargets.add(agentId));
        }
        if (["project", "issue", "routine", "gateway"].includes(binding.targetType)) {
          await authorizeBindingTarget(actor, action, resource, binding, options);
        }

      }
      const linkedGateways = profileBatch
        ? profileBatch.gatewaysByProfileId.get(profile.id) ?? []
        : await db.select({ id: toolMcpGateways.id }).from(toolMcpGateways).where(and(eq(toolMcpGateways.companyId, resource.companyId), eq(toolMcpGateways.profileId, profile.id)));
      for (const gateway of linkedGateways) await authorizeBindingTarget(actor, action, resource, { targetType: "gateway", targetId: gateway.id }, options);
      const entries = profileBatch
        ? profileBatch.entriesByProfileId.get(profile.id) ?? []
        : await db.select().from(toolProfileEntries).where(and(eq(toolProfileEntries.companyId, resource.companyId), eq(toolProfileEntries.profileId, profile.id)));
      for (const entry of entries) if (entry.connectionId) referencedConnections.push(entry.connectionId);
      const applicationIds = new Set(entries.flatMap(entry => entry.selectorType === "application" && entry.applicationId ? [entry.applicationId] : []));
      const catalogIds = new Set(entries.flatMap(entry => entry.catalogEntryId ? [entry.catalogEntryId] : []));
      if (catalogIds.size) {
        const selected = profileBatch
          ? [...catalogIds].flatMap(id => {
            const entry = profileBatch.catalogEntriesById.get(id);
            return entry ? [entry] : [];
          })
          : await db.select({ id: toolCatalogEntries.id, connectionId: toolCatalogEntries.connectionId, applicationId: toolCatalogEntries.applicationId }).from(toolCatalogEntries)
            .where(and(eq(toolCatalogEntries.companyId, resource.companyId), inArray(toolCatalogEntries.id, [...catalogIds])));
        if (selected.length !== catalogIds.size) throw forbidden("Profile catalog selection is unavailable in this company");
        for (const entry of selected) {
          referencedConnections.push(entry.connectionId);
          // New-tool review also covers other connections in the selected
          // catalog entry's application, not just its original connection.
          if (entry.applicationId) applicationIds.add(entry.applicationId);
        }
      }
      if (applicationIds.size) {
        const selected = profileBatch
          ? [...applicationIds].filter(id => profileBatch.applicationIds.has(id)).map(id => ({ id }))
          : await db.select({ id: toolApplications.id }).from(toolApplications).where(and(eq(toolApplications.companyId, resource.companyId), inArray(toolApplications.id, [...applicationIds])));
        if (selected.length !== applicationIds.size) throw forbidden("Profile application selection is unavailable in this company");
        const connections = profileBatch
          ? [...applicationIds].flatMap(id => (profileBatch.connectionsByApplicationId.get(id) ?? []).map(connectionId => ({ id: connectionId })))
          : await db.select({ id: toolConnections.id }).from(toolConnections).where(and(eq(toolConnections.companyId, resource.companyId), inArray(toolConnections.applicationId, [...applicationIds])));
        connections.forEach(connection => referencedConnections.push(connection.id));
      }
      const toolNames = entries.flatMap(entry => entry.selectorType === "tool_name" && entry.toolName ? [entry.toolName] : []);
      const riskLevels = entries.flatMap(entry => entry.selectorType === "risk_level" && entry.riskLevel ? [entry.riskLevel] : []);
      if (profile.defaultAction === "allow" || toolNames.length || riskLevels.length) {
        if (profileBatch) {
          (profileBatch.activeCatalogConnectionIdsByProfileId.get(profile.id) ?? []).forEach(connectionId => referencedConnections.push(connectionId));
        } else {
          const selected = await db.selectDistinct({ connectionId: toolCatalogEntries.connectionId }).from(toolCatalogEntries).where(and(
            eq(toolCatalogEntries.companyId, resource.companyId), eq(toolCatalogEntries.status, "active"),
            profile.defaultAction === "allow" ? undefined : or(toolNames.length ? inArray(toolCatalogEntries.toolName, toolNames) : undefined, riskLevels.length ? inArray(toolCatalogEntries.riskLevel, riskLevels) : undefined),
          ));
          selected.forEach(entry => referencedConnections.push(entry.connectionId));
        }
      }
    }
    if (resource.connectionId) {
      const prefetchTargetAgentId =
        (options.mutation === false || action === "connections:read") &&
        resource.targetAgentId &&
        !resource.profileId &&
        !resource.gatewayId &&
        !resource.routineId &&
        isUuidLike(resource.targetAgentId) &&
        resource.targetAgentId === resource.targetAgentId.toLowerCase()
          ? resource.targetAgentId
          : undefined;
      const [connectionRows, prefetchedAgentRows] = await Promise.all([
        db.select().from(toolConnections).where(and(eq(toolConnections.id, resource.connectionId), eq(toolConnections.companyId, resource.companyId))),
        prefetchTargetAgentId
          ? db.select({ id: agents.id }).from(agents).where(and(eq(agents.id, prefetchTargetAgentId), eq(agents.companyId, resource.companyId)))
          : Promise.resolve(undefined),
      ]);
      const [connection] = connectionRows;
      if (!connection) throw forbidden("Connection is unavailable in this company");
      if (prefetchedAgentRows) {
        prefetchedCompanyTargets = new Set(prefetchedAgentRows.map((row) => row.id));
      }
      savedConnection = true;
      resource = { ...resource, selfServiceUserId: connection.createdByUserId,
        purpose: connection.connectionPurpose === "ai" ? "ai" : connection.connectionPurpose === "channel" ? "chat" : "tool",
        provider: typeof connection.config.sourceTemplateKey === "string" ? connection.config.sourceTemplateKey
          : typeof connection.config.provider === "string" ? connection.config.provider
            : typeof (connection.config.ai as Record<string, unknown> | undefined)?.provider === "string" ? String((connection.config.ai as Record<string, unknown>).provider)
              : typeof connection.transportConfig.sourceTemplateKey === "string" ? connection.transportConfig.sourceTemplateKey : null,
      };
      if (options.mutation ?? action !== "connections:read") {
        const installs = await db.select().from(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId, connection.id));
        for (const install of installs) {
          if (install.targetType === "agent") expandedTargets.add(install.targetId);
          if (install.targetType === "company") {
            const rows = await db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, resource.companyId));
            rows.forEach(agent => expandedTargets.add(agent.id));
          }
        }
        if (resource.requestedInstallCompanyIds) {
          const current = new Set(installs.filter(install => install.targetType === "company").map(install => install.targetId));
          resource = { ...resource, selfServiceAgentInstalls: current.size === resource.requestedInstallCompanyIds.length && resource.requestedInstallCompanyIds.every(id => current.has(id)) };
        }
      }
      if (connection.connectionPurpose === "ai") {
        const [pool] = await db.select().from(aiConnectionPools).where(eq(aiConnectionPools.id, connection.id));
        for (const member of pool?.config.members ?? []) referencedConnections.push(member.binding.connectionId);
      }
      if (responsibleUserId && (connection.credentialPolicy === "per_user" || resource.selfServiceAgentInstalls || resource.operation.includes("/grants/"))) {
        const [ownGrant] = await db.select({ id: connectionGrants.id }).from(connectionGrants).where(and(
          eq(connectionGrants.connectionId, connection.id), eq(connectionGrants.status, "active"),
          eq(connectionGrants.kind, "user"), eq(connectionGrants.subjectUserId, responsibleUserId),
        ));
        if (ownGrant) resource.selfServiceUserId = responsibleUserId;
      }
      if (resource.selfServiceAgentInstalls) {
        const [access] = await db.select({ id: connectionGrants.id }).from(connectionGrants).where(and(
          eq(connectionGrants.connectionId, connection.id), eq(connectionGrants.status, "active"),
          or(eq(connectionGrants.kind, "organization"), and(eq(connectionGrants.kind, "user"), eq(connectionGrants.subjectUserId, responsibleUserId ?? ""))),
        ));
        if (!access && resource.selfServiceUserId !== responsibleUserId) throw forbidden("You need access to this connection before you can install it on an agent");
      }
      if (actor.type === "agent" && connection.credentialPolicy === "per_user" && connection.createdByUserId !== responsibleUserId) {
        const [grant] = await db.select({ id: connectionGrants.id }).from(connectionGrants).where(and(
          eq(connectionGrants.connectionId, connection.id), eq(connectionGrants.status, "active"),
          eq(connectionGrants.kind, "user"), eq(connectionGrants.subjectUserId, responsibleUserId!),
        ));
        if (!grant) throw forbidden("This personal connection is unavailable to the responsible user");
      }
    }
    if (resource.routineId) {
      const [routine] = await db.select().from(routines).where(and(eq(routines.id, resource.routineId), eq(routines.companyId, resource.companyId)));
      if (!routine) throw forbidden("Routine is unavailable in this company");
      resource = { ...resource, projectId: routine.projectId, issueId: routine.parentIssueId };
      if (routine.assigneeAgentId) expandedTargets.add(routine.assigneeAgentId);
      else if (options.mutation ?? action !== "connections:read") {
        const rows = await db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, resource.companyId));
        rows.forEach(row => expandedTargets.add(row.id));
      }
    }
    if (actor.type === "agent") {
      if (resource.projectId) {
        const [project] = await db.select().from(projects).where(and(eq(projects.id, resource.projectId), eq(projects.companyId, resource.companyId)));
        if (!project || !(await canActorReadProjectPrivacy(db, actor, project))) throw forbidden("Project is unavailable to this delegated principal");
      }
      if (resource.issueId) {
        const [issue] = await db.select().from(issues).where(and(eq(issues.id, resource.issueId), eq(issues.companyId, resource.companyId)));
        if (!issue || !(await canActorReadIssuePrivacy(db, actor, issue))) throw forbidden("Task is unavailable to this delegated principal");
        if (options.mutation ?? action !== "connections:read") {
          if (issue.assigneeAgentId) expandedTargets.add(issue.assigneeAgentId);
          else {
            const rows = await db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, resource.companyId));
            rows.forEach(row => expandedTargets.add(row.id));
          }
        }
        if (issue.projectId && issue.projectId !== resource.projectId) {
          const [project] = await db.select().from(projects).where(and(eq(projects.id, issue.projectId), eq(projects.companyId, resource.companyId)));
          if (!project || !(await canActorReadProjectPrivacy(db, actor, project))) throw forbidden("Task project is unavailable to this delegated principal");
        }
        resource = { ...resource, projectId: resource.projectId ?? issue.projectId };
        if (issue.workMode === "skill_test" || ((options.mutation ?? action !== "connections:read") && issue.workMode !== "standard")) throw forbidden("Connection changes require a standard task");
      }
    }
    return { actor, action, resource, options, responsibleUserId, workContext, capturedRun,
      expandedTargets, prefetchedCompanyTargets, referencedConnections, currentGatewayResource, savedConnection };
  }

  async function evaluateTarget(prepared: PreparedAuthorization, targetAgentId: string | undefined, companyTargets?: ReadonlySet<string>): Promise<AuthorizationDecision> {
    const { actor, action, resource, responsibleUserId } = prepared;
    const resolved = { ...resource, ...(targetAgentId ? { targetAgentId } : {}) };
    const reusableBoardReadDecision =
      actor.type === "board" &&
      action === "connections:read" &&
      prepared.options.mutation === false &&
      !prepared.options.afterHumanAction &&
      prepared.options.readContext?.actor === actor &&
      prepared.options.readContext.decision.allowed &&
      prepared.options.readContext.decision.action === "connections:read" &&
      prepared.options.readContext.resource.companyId === resource.companyId
        ? prepared.options.readContext.decision
        : undefined;
    const decision = reusableBoardReadDecision ?? await authorization.decide({ actor, action, resource: resolved, scope: { ...resolved } });
    if (!decision.allowed) throw forbidden(decision.explanation, { reason: decision.reason, code: decision.code, operation: resource.operation });
    if (Object.hasOwn(resource, "requestedProvider") && resource.requestedProvider !== resource.provider) {
      const proposed = { ...resolved, provider: resource.requestedProvider };
      const proposedDecision = await authorization.decide({ actor, action, resource: proposed, scope: { ...proposed } });
      if (!proposedDecision.allowed) throw forbidden(proposedDecision.explanation, { reason: proposedDecision.reason, code: proposedDecision.code, operation: resource.operation });
    }
    if (actor.type === "agent" && actor.runId && (resolved.projectId || resolved.issueId)) {
      const resourceTrust = await authorization.decide({ actor: { ...actor, runId: undefined }, action, resource: resolved, scope: { ...resolved } });
      if (!resourceTrust.allowed) throw forbidden(resourceTrust.explanation);
    }
    if (targetAgentId) {
      const target = companyTargets ? companyTargets.has(targetAgentId)
        : (await db.select({ id: agents.id }).from(agents).where(and(eq(agents.id, targetAgentId), eq(agents.companyId, resource.companyId))))[0];
      if (!target) throw forbidden("Target agent is outside this company");
      if (targetAgentId === resource.targetAgentId && (prepared.options.mutation ?? action !== "connections:read")) {
        await assertAgentToolAssignmentInteractions(db, actor.type === "agent" ? actor.agentId : null, resource.companyId, [targetAgentId]);
      }
      // Explicitly enforce both principals even when unrelated authorization is in shadow mode.
      // Existing human routes retain their domain-specific target authority.
      // Delegation additionally checks both the acting agent and its human.
      const principals: AuthorizationActor[] = actor.type === "agent" || resource.selfServiceAgentInstalls ? [actor] : [];
      if (actor.type === "agent") principals.push({ type: "board", userId: responsibleUserId, source: "session", ignoreInstanceAdmin: true });
      for (const principal of principals) {
        const targetDecision = await authorization.decide({ actor: principal, action: "agent_config:update", resource: { type: "agent", companyId: resource.companyId, agentId: targetAgentId }, scope: { targetAgentId } }, { interactionPolicy: "defer_to_mutation" });
        if (!targetDecision.allowed) throw forbidden(targetDecision.explanation, authorizationDeniedDetails(targetDecision));
      }
    }
    return decision;
  }

  async function finishAuthorization(prepared: PreparedAuthorization): Promise<ConnectionManagementContext> {
    const { actor, action, resource, options, responsibleUserId, workContext, capturedRun,
      expandedTargets, referencedConnections, currentGatewayResource } = prepared;
    const targets = [...new Set([...expandedTargets, ...(resource.targetAgentId ? [resource.targetAgentId] : [])])];
    const profileBatch = options.profileAuthorizationBatch?.companyId === resource.companyId
      ? options.profileAuthorizationBatch
      : undefined;
    // Preserve the ordinary lookup for noncanonical UUID spellings. Decisions
    // remain per target, including scoped grants and agent interaction checks.
    const companyTargets =
      prepared.prefetchedCompanyTargets && targets.length === 1 && targets[0] === resource.targetAgentId
        ? prepared.prefetchedCompanyTargets
        : profileBatch?.companyAgentIds && targets.length && targets.every(id => isUuidLike(id) && id === id.toLowerCase())
          ? profileBatch.companyAgentIds
        : authorizationCheckScopeActive() && targets.length && targets.every(id => isUuidLike(id) && id === id.toLowerCase())
          ? new Set((await db.select({ id: agents.id }).from(agents)
            .where(and(eq(agents.companyId, resource.companyId), inArray(agents.id, targets)))).map(row => row.id))
          : undefined;
    let decision: AuthorizationDecision | undefined;
    for (const targetAgentId of targets.length ? targets : [undefined]) {
      decision = await evaluateTarget(prepared, targetAgentId, companyTargets);
    }
    if (action === "connections:profiles" && resource.requestedInstallCompanyIds && !resource.selfServiceAgentInstalls) {
      await authorize(actor, "connections:configure", resource, options);
    }
    for (const connectionId of new Set(referencedConnections)) {
      if (connectionId !== resource.connectionId) await authorize(actor, action, { ...resource, connectionId }, { ...options, targetAgentIds: [...expandedTargets], expandedProfile: true, gatewayContextChecked: options.gatewayContextChecked || Boolean(resource.gatewayId) });
    }
    if (currentGatewayResource) {
      await authorize(actor, action, currentGatewayResource, { ...options, targetAgentIds: [...expandedTargets], expandedProfile: false, gatewayContextChecked: true });
    }
    const context: ConnectionManagementContext = {
      actor, responsibleUserId, resource, workContext, decision: decision!,
      audit: { authorization: { action, operation: resource.operation, reason: decision!.reason }, actorType: actor.type === "agent" ? "agent" : "user", actorId: actor.type === "agent" ? actor.agentId! : actor.userId ?? "board",
        agentId: actor.agentId ?? null, runId: actor.runId ?? null, agentApiKeyId: actor.keyId ?? null, responsibleUserIdOverride: responsibleUserId },
      reauthorize: async (continuation) => {
        const current = await authorize(actor, action, resource, { ...options, readContext: undefined, afterHumanAction: continuation?.afterHumanAction ?? options.afterHumanAction });
        context.workContext = current.workContext;
        const snapshot = connectionReadRuns.get(current);
        if (snapshot) connectionReadRuns.set(context, snapshot);
      },
    };
    if (capturedRun) connectionReadRuns.set(context, capturedRun);
    return context;
  }

  async function authorize(
    actor: AuthorizationActor,
    action: ConnectionManagementAction,
    resource: ConnectionManagementResource,
    options: AuthorizationOptions = {},
  ): Promise<ConnectionManagementContext> {
    return finishAuthorization(await prepareAuthorization(actor, action, resource, options));
  }

  async function authorizeBindingTarget(actor: AuthorizationActor, action: ConnectionManagementAction,
    resource: ConnectionManagementResource, binding: { targetType: string; targetId: string },
    options: NonNullable<Parameters<typeof authorize>[3]> = {}): Promise<ConnectionManagementContext> {
    let resolved = { ...resource };
    const checkOptions = { ...options, expandedProfile: true };
    if (binding.targetType === "project") {
      resolved.projectId = binding.targetId;
      const companyIds = options.profileAuthorizationBatch?.companyAgentIds
        ?? new Set((await db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, resource.companyId))).map(row => row.id));
      checkOptions.targetAgentIds = [...new Set([...(options.targetAgentIds ?? []), ...companyIds])];
    }
    else if (binding.targetType === "issue") resolved.issueId = binding.targetId;
    else if (binding.targetType === "routine") resolved.routineId = binding.targetId;
    else if (binding.targetType === "gateway") {
      const [gateway] = await db.select().from(toolMcpGateways).where(and(eq(toolMcpGateways.id, binding.targetId), eq(toolMcpGateways.companyId, resource.companyId)));
      if (!gateway) throw forbidden("Binding gateway is unavailable in this company");
      resolved = { ...resolved, gatewayId: gateway.id, projectId: gateway.projectId, issueId: gateway.issueId };
      checkOptions.gatewayContextChecked = true;
      const targets = new Set(options.targetAgentIds ?? []);
      if (gateway.agentId) targets.add(gateway.agentId);
      else {
        const companyIds = options.profileAuthorizationBatch?.companyAgentIds
          ?? new Set((await db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, resource.companyId))).map(row => row.id));
        companyIds.forEach(agentId => targets.add(agentId));
      }
      checkOptions.targetAgentIds = [...targets];
    } else throw forbidden("Unsupported profile binding target");
    return authorize(actor, action, resolved, checkOptions);
  }

  function deniedCapability(error: unknown, operation: string): ConnectionCapability {
    // Database/provider faults are not authorization denials.
    if (!(error instanceof Error && "status" in error && error.status === 403)) throw error;
    return { allowed: false, reason: error.message, operation };
  }

  async function capability(...args: Parameters<typeof authorize>): Promise<ConnectionCapability> {
    try {
      const context = await authorize(args[0], args[1], args[2], { ...args[3], capabilityProbe: true });
      return { allowed: true, reason: context.decision.reason, operation: args[2].operation };
    } catch (error) {
      return deniedCapability(error, args[2].operation);
    }
  }

  /** Descriptions only: retained installation authority is checked once per
   * call. Mutations and human continuations always start a fresh authorization.
   * Complex resources and delegated actors retain the ordinary evaluator. */
  async function describeAgentInstallCapabilities(
    actor: AuthorizationActor,
    resource: ConnectionManagementResource,
    candidateAgentIds: readonly string[],
    options: { readContext?: ConnectionManagementContext } = {},
  ): Promise<ConnectionCapability[]> {
    if (!candidateAgentIds.length) return [];
    const candidates = [...candidateAgentIds];
    const base = { ...resource, readOnly: false };
    const probeOptions = { readContext: options.readContext, capabilityProbe: true, mutation: true };
    const results: ConnectionCapability[] = [];
    const describeRemaining = async (start: number) => {
      for (let i = start; i < candidates.length; i++) {
        results.push(await capability(actor, "connections:profiles", { ...base, targetAgentId: candidates[i] }, probeOptions));
      }
      return results;
    };

    let prepared: PreparedAuthorization;
    try {
      prepared = await prepareAuthorization(actor, "connections:profiles", { ...base, targetAgentId: candidates[0] }, probeOptions);
    } catch (error) {
      results.push(deniedCapability(error, base.operation));
      return describeRemaining(1);
    }
    const resolved = prepared.resource;
    const isCanonicalAgentId = (id: string) => isUuidLike(id) && id === id.toLowerCase();
    // Direct AI accounts use the same target checks. Pools with members still
    // use the full evaluator through referencedConnections below.
    const eligible = actor.type === "board" && prepared.savedConnection
      && [resolved.profileId, resolved.gatewayId, resolved.routineId, resolved.projectId, resolved.issueId].every(id => id == null)
      && !Object.hasOwn(resolved, "requestedProvider") && !Object.hasOwn(resolved, "requestedInstallCompanyIds")
      && !resolved.selfServiceAgentInstalls
      && !prepared.referencedConnections.length && !prepared.currentGatewayResource
      && candidates.every(isCanonicalAgentId)
      // A saved empty selector resolves against the current candidate in the
      // ordinary evaluator. Such retained checks cannot be shared.
      && [...prepared.expandedTargets].every(isCanonicalAgentId);
    if (!eligible) {
      // Consume the already prepared first evaluation. Restarting it can repeat
      // recursive checks or run-identity reconciliation and its locking effects.
      try {
        const context = await finishAuthorization(prepared);
        results.push({ allowed: true, reason: context.decision.reason, operation: base.operation });
      } catch (error) {
        results.push(deniedCapability(error, base.operation));
      }
      return describeRemaining(1);
    }

    const targets = [...new Set([...prepared.expandedTargets, ...candidates])];
    const companyTargets = authorizationCheckScopeActive() && targets.length
      ? new Set((await db.select({ id: agents.id }).from(agents)
        .where(and(eq(agents.companyId, resolved.companyId), inArray(agents.id, targets)))).map(row => row.id))
      : undefined;

    let retainedDecision: AuthorizationDecision | undefined;
    try {
      for (const targetAgentId of prepared.expandedTargets) {
        retainedDecision = await evaluateTarget(prepared, targetAgentId, companyTargets);
      }
    } catch (error) {
      const denied = deniedCapability(error, base.operation);
      return candidates.map(() => ({ ...denied }));
    }
    for (const targetAgentId of candidates) {
      try {
        // With no retained targets, the named candidate is the first policy
        // target: a targetless preflight can incorrectly deny scoped grants.
        const decision = prepared.expandedTargets.has(targetAgentId)
          ? retainedDecision!
          : await evaluateTarget(prepared, targetAgentId, companyTargets);
        results.push({ allowed: true, reason: decision.reason, operation: base.operation });
      } catch (error) {
        results.push(deniedCapability(error, base.operation));
      }
    }
    return results;
  }

  /** Batched connections:read filter for saved AI connections, matching
   * GET /companies/:companyId/ai-connections without per-connection SQL loops. */
  async function filterReadableAiConnections<T extends { id: string }>(
    actor: AuthorizationActor,
    companyId: string,
    accounts: readonly T[],
    options: { probeScope?: CapabilityProbeScope } = {},
  ): Promise<T[]> {
    if (accounts.length === 0) return [];
    const responsibleUserId = responsibleConnectionUser(actor);
    if (actor.type === "agent" && (!responsibleUserId || !actor.agentId || actor.companyId !== companyId)) {
      return [];
    }
    return withFreshAuthorizationReads(async () => {
      if (actor.type === "agent") {
        const memberships = await db
          .select({ principalType: companyMemberships.principalType })
          .from(companyMemberships)
          .where(and(
            eq(companyMemberships.companyId, companyId),
            eq(companyMemberships.status, "active"),
            or(
              and(eq(companyMemberships.principalType, "agent"), eq(companyMemberships.principalId, actor.agentId!)),
              and(eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, responsibleUserId!)),
            ),
          ));
        if (!memberships.some((m) => m.principalType === "agent") || !memberships.some((m) => m.principalType === "user")) {
          return [];
        }
      }
      const rootResource: ConnectionManagementResource = {
        type: "connection_management",
        companyId,
        purpose: "ai",
        operation: "GET /companies/:companyId/ai-connections",
        readOnly: true,
        selfServiceUserId: responsibleUserId,
      };
      let rootPrepared: PreparedAuthorization;
      try {
        rootPrepared = await prepareAuthorization(actor, "connections:read", rootResource, {
          mutation: false,
          capabilityProbe: true,
          probeScope: options.probeScope,
        });
        await evaluateTarget(rootPrepared, undefined);
      } catch (error) {
        if (error instanceof Error && "status" in error && error.status === 403) return [];
        throw error;
      }

      const uniqueIds = [...new Set(accounts.map((account) => account.id))];
      const [connectionRows, poolRows, ownGrantRows] = await Promise.all([
        db
          .select()
          .from(toolConnections)
          .where(and(eq(toolConnections.companyId, companyId), inUuidArray(toolConnections.id, uniqueIds))),
        db
          .select()
          .from(aiConnectionPools)
          .where(inUuidArray(aiConnectionPools.id, uniqueIds)),
        responsibleUserId
          ? db
            .select({ connectionId: connectionGrants.connectionId })
            .from(connectionGrants)
            .where(and(
              eq(connectionGrants.companyId, companyId),
              inUuidArray(connectionGrants.connectionId, uniqueIds),
              eq(connectionGrants.status, "active"),
              eq(connectionGrants.kind, "user"),
              eq(connectionGrants.subjectUserId, responsibleUserId),
            ))
          : Promise.resolve([]),
      ]);

      const connectionsById = new Map(connectionRows.map((row) => [row.id, row] as const));
      const poolsById = new Map(poolRows.map((row) => [row.id, row] as const));
      const ownGrantConnectionIds = new Set(ownGrantRows.map((row) => row.connectionId));

      const missingMemberIds = [...new Set(
        poolRows.flatMap((pool) => (pool.config.members ?? []).map((member) => member.binding.connectionId)),
      )].filter((id) => !connectionsById.has(id));
      if (missingMemberIds.length > 0) {
        const [memberRows, memberOwnGrants] = await Promise.all([
          db
            .select()
            .from(toolConnections)
            .where(and(eq(toolConnections.companyId, companyId), inUuidArray(toolConnections.id, missingMemberIds))),
          responsibleUserId
            ? db
              .select({ connectionId: connectionGrants.connectionId })
              .from(connectionGrants)
              .where(and(
                eq(connectionGrants.companyId, companyId),
                inUuidArray(connectionGrants.connectionId, missingMemberIds),
                eq(connectionGrants.status, "active"),
                eq(connectionGrants.kind, "user"),
                eq(connectionGrants.subjectUserId, responsibleUserId),
              ))
            : Promise.resolve([]),
        ]);
        for (const row of memberRows) connectionsById.set(row.id, row);
        for (const row of memberOwnGrants) ownGrantConnectionIds.add(row.connectionId);
      }

      const decisionById = new Map<string, Promise<boolean>>();
      const canReadConnection = (connectionId: string, seen = new Set<string>()): Promise<boolean> => {
        if (seen.has(connectionId)) return Promise.resolve(true);
        const existing = decisionById.get(connectionId);
        if (existing) return existing;
        const pending = (async () => {
          const connection = connectionsById.get(connectionId);
          if (!connection) return false;
          const hasOwnGrant = ownGrantConnectionIds.has(connection.id);
          if (
            actor.type === "agent"
            && connection.credentialPolicy === "per_user"
            && connection.createdByUserId !== responsibleUserId
            && !hasOwnGrant
          ) {
            return false;
          }
          const selfServiceUserId = connection.credentialPolicy === "per_user" && hasOwnGrant
            ? responsibleUserId
            : connection.createdByUserId;
          const provider = typeof connection.config.sourceTemplateKey === "string"
            ? connection.config.sourceTemplateKey
            : typeof connection.config.provider === "string"
              ? connection.config.provider
              : typeof (connection.config.ai as Record<string, unknown> | undefined)?.provider === "string"
                ? String((connection.config.ai as Record<string, unknown>).provider)
                : typeof connection.transportConfig.sourceTemplateKey === "string"
                  ? connection.transportConfig.sourceTemplateKey
                  : null;
          const resource: ConnectionManagementResource = {
            ...rootResource,
            connectionId: connection.id,
            purpose: connection.connectionPurpose === "ai" ? "ai" : connection.connectionPurpose === "channel" ? "chat" : "tool",
            provider,
            selfServiceUserId,
          };
          try {
            await evaluateTarget({ ...rootPrepared, resource }, undefined);
          } catch (error) {
            if (error instanceof Error && "status" in error && error.status === 403) return false;
            throw error;
          }
          const pool = poolsById.get(connection.id);
          if (pool) {
            const nextSeen = new Set(seen);
            nextSeen.add(connection.id);
            for (const member of pool.config.members ?? []) {
              if (!(await canReadConnection(member.binding.connectionId, nextSeen))) return false;
            }
          }
          return true;
        })();
        decisionById.set(connectionId, pending);
        return pending;
      };

      await Promise.all(uniqueIds.map((id) => canReadConnection(id)));
      const allowedIds = new Set<string>();
      for (const id of uniqueIds) {
        if (await decisionById.get(id)) allowedIds.add(id);
      }
      return accounts.filter((account) => allowedIds.has(account.id));
    });
  }
  return { authorize, authorizeBindingTarget, capability, describeAgentInstallCapabilities, filterReadableAiConnections, loadProfileAuthorizationBatch };
}

/** A pending provider login can finish after a successful yielding run. This
 * keeps its original actor, user, task, trust and grant checks; it is never an
 * option accepted from an HTTP caller. Cancelled tasks/runs remain ineligible. */
export function continuingConnectionManagement(context?: ConnectionManagementContext): ConnectionManagementContext | undefined {
  if (!context) return undefined;
  const continuation: ConnectionManagementContext = { ...context, reauthorize: async () => {
    await context.reauthorize({ afterHumanAction: true });
    continuation.workContext = context.workContext;
    continuation.resource = context.resource;
    continuation.decision = context.decision;
    continuation.audit = context.audit;
  } };
  return continuation;
}
