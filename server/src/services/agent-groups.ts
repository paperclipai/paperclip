import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentGroupConnectionAccess,
  agentGroupConnections,
  agentGroupMembers,
  agentGroups,
  agents,
  connectionGrantDelegations,
  connectionGrants,
  toolAccessAuditEvents,
  toolApplications,
  toolConnectionInstalls,
  toolConnections,
  toolProfileBindings,
  toolProfiles,
} from "@paperclipai/db";
import type {
  AgentGroup,
  AgentGroupConnection,
  AgentGroupConnectionIdentity,
  CreateAgentGroup,
  UpdateAgentGroup,
} from "@paperclipai/shared";
import { conflict, notFound, unprocessable } from "../errors.js";
import { lockToolConnectionRuntimeInputs, toolAccessService } from "./tool-access.js";
import { lockToolAssignmentAgents } from "./tool-access/assignment-locks.js";
import { createAgentGrantStore } from "./tool-access/connections/agent-grant.js";
import type { ActorInfo } from "./tool-access/types.js";

type GroupRow = typeof agentGroups.$inferSelect;
type ConnectionRow = typeof toolConnections.$inferSelect;
type GrantRow = typeof connectionGrants.$inferSelect;

export interface AgentGroupActor {
  userId: string;
  actorInfo: ActorInfo;
  mayShareDedicatedAccount: (grant: GrantRow) => boolean;
}

export type AuthorizeAccessChange = (tx: Db, agentIds: string[]) => Promise<void>;

interface ConnectionAccess {
  connection: ConnectionRow;
  dedicatedGrant: GrantRow | null;
  companyInstalled: boolean;
  installedAgentIds: Set<string>;
  sharedAgentIds: Set<string>;
}

interface AccessPlan {
  access: ConnectionAccess;
  installAgentIds: string[];
  shareAgentIds: string[];
  removedInstallIds: Set<string>;
  removedDelegationIds: Set<string>;
  changedAgentIds: Set<string>;
}

const GROUP_NAME_CONSTRAINT = "agent_groups_company_name_uq";

function connectionIdentity(connection: Pick<ConnectionRow, "credentialPolicy">): AgentGroupConnectionIdentity {
  if (connection.credentialPolicy === "per_agent") return "dedicated";
  if (connection.credentialPolicy === "shared") return "shared";
  return "personal";
}

function connectionAppKey(connection: Pick<ConnectionRow, "config" | "transportConfig">): string | null {
  const sources = [connection.config, connection.transportConfig] as Array<Record<string, unknown> | null | undefined>;
  const appKey = sources.map((source) => source?.sourceTemplateKey).find((key) => typeof key === "string");
  return typeof appKey === "string" ? appKey : null;
}

function needsInstall(access: ConnectionAccess, agentId: string): boolean {
  return !access.companyInstalled && !access.installedAgentIds.has(agentId);
}

function needsShare(access: ConnectionAccess, agentId: string): boolean {
  if (connectionIdentity(access.connection) !== "dedicated") return false;
  const grant = access.dedicatedGrant;
  return !grant || (grant.subjectAgentId !== agentId && !access.sharedAgentIds.has(agentId));
}

function agentHasAccess(access: ConnectionAccess, agentId: string): boolean {
  return !needsInstall(access, agentId) && !needsShare(access, agentId);
}

function isNameConflict(error: unknown): boolean {
  const candidates = [error, (error as { cause?: unknown } | null)?.cause] as Array<{ constraint_name?: string; constraint?: string } | null | undefined>;
  return candidates.some((candidate) => candidate?.constraint_name === GROUP_NAME_CONSTRAINT || candidate?.constraint === GROUP_NAME_CONSTRAINT);
}

async function liveAgentIds(db: Db, companyId: string, agentIds: Iterable<string>): Promise<Set<string>> {
  const requested = [...new Set(agentIds)];
  if (requested.length === 0) return new Set();
  const rows = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.companyId, companyId), inArray(agents.id, requested), ne(agents.status, "terminated")));
  return new Set(rows.map((row) => row.id));
}

async function readConnectionAccess(db: Db, companyId: string, connectionIds: string[]): Promise<Map<string, ConnectionAccess>> {
  const accessByConnectionId = new Map<string, ConnectionAccess>();
  if (connectionIds.length === 0) return accessByConnectionId;
  const connections = await db
    .select()
    .from(toolConnections)
    .where(and(eq(toolConnections.companyId, companyId), inArray(toolConnections.id, connectionIds)));
  for (const connection of connections) {
    accessByConnectionId.set(connection.id, {
      connection,
      dedicatedGrant: null,
      companyInstalled: false,
      installedAgentIds: new Set(),
      sharedAgentIds: new Set(),
    });
  }
  const installs = await db
    .select({ connectionId: toolConnectionInstalls.connectionId, targetType: toolConnectionInstalls.targetType, targetId: toolConnectionInstalls.targetId })
    .from(toolConnectionInstalls)
    .where(and(eq(toolConnectionInstalls.companyId, companyId), inArray(toolConnectionInstalls.connectionId, [...accessByConnectionId.keys()])));
  for (const install of installs) {
    const access = accessByConnectionId.get(install.connectionId)!;
    if (install.targetType === "company") access.companyInstalled = true;
    else access.installedAgentIds.add(install.targetId);
  }

  const dedicatedConnectionIds = connections.filter((connection) => connection.credentialPolicy === "per_agent").map((connection) => connection.id);
  if (dedicatedConnectionIds.length === 0) return accessByConnectionId;
  const grants = await db
    .select()
    .from(connectionGrants)
    .where(and(
      eq(connectionGrants.companyId, companyId),
      inArray(connectionGrants.connectionId, dedicatedConnectionIds),
      eq(connectionGrants.kind, "agent"),
      eq(connectionGrants.status, "active"),
    ));
  const grantsByConnectionId = new Map<string, GrantRow[]>();
  for (const grant of grants) {
    grantsByConnectionId.set(grant.connectionId, [...(grantsByConnectionId.get(grant.connectionId) ?? []), grant]);
  }
  const singleGrants = [...grantsByConnectionId.values()].filter((rows) => rows.length === 1).map((rows) => rows[0]!);
  const delegations = singleGrants.length === 0 ? [] : await db
    .select({ grantId: connectionGrantDelegations.grantId, agentId: connectionGrantDelegations.agentId })
    .from(connectionGrantDelegations)
    .where(and(eq(connectionGrantDelegations.companyId, companyId), inArray(connectionGrantDelegations.grantId, singleGrants.map((grant) => grant.id))));
  for (const grant of singleGrants) {
    const access = accessByConnectionId.get(grant.connectionId)!;
    access.dedicatedGrant = grant;
    for (const delegation of delegations) {
      if (delegation.grantId === grant.id) access.sharedAgentIds.add(delegation.agentId);
    }
  }
  return accessByConnectionId;
}

async function markAgentAccessConfigured(tx: Db, connection: ConnectionRow) {
  if (connection.config.agentAccessConfigured === true) return;
  const marker = JSON.stringify({ agentAccessConfigured: true });
  await tx.update(toolConnections).set({
    config: sql`${toolConnections.config} || ${marker}::jsonb`,
    transportConfig: sql`${toolConnections.transportConfig} || ${marker}::jsonb`,
    updatedAt: new Date(),
  }).where(eq(toolConnections.id, connection.id));
}

function createAccessSync(tx: Db, actor: AgentGroupActor) {
  const toolAccess = toolAccessService(tx);
  const agentGrants = createAgentGrantStore(tx);

  async function lockConnection(companyId: string, connectionId: string): Promise<ConnectionAccess | null> {
    await lockToolConnectionRuntimeInputs(tx, companyId, connectionId);
    await tx.select({ id: connectionGrants.id }).from(connectionGrants).where(and(
      eq(connectionGrants.companyId, companyId),
      eq(connectionGrants.connectionId, connectionId),
      eq(connectionGrants.kind, "agent"),
    )).orderBy(connectionGrants.id).for("update");
    return (await readConnectionAccess(tx, companyId, [connectionId])).get(connectionId) ?? null;
  }

  async function wantedAgentIds(companyId: string, connectionId: string): Promise<Set<string>> {
    const rows = await tx
      .selectDistinct({ agentId: agentGroupMembers.agentId })
      .from(agentGroupConnections)
      .innerJoin(agentGroupMembers, eq(agentGroupMembers.groupId, agentGroupConnections.groupId))
      .innerJoin(agents, eq(agents.id, agentGroupMembers.agentId))
      .where(and(
        eq(agentGroupConnections.companyId, companyId),
        eq(agentGroupConnections.connectionId, connectionId),
        ne(agents.status, "terminated"),
      ));
    return new Set(rows.map((row) => row.agentId));
  }

  async function plan(companyId: string, connectionId: string, scopeAgentIds: ReadonlySet<string>): Promise<AccessPlan | null> {
    const access = await lockConnection(companyId, connectionId);
    if (!access || scopeAgentIds.size === 0) return null;
    const wanted = await wantedAgentIds(companyId, connectionId);
    const tracked = await tx
      .select()
      .from(agentGroupConnectionAccess)
      .where(and(
        eq(agentGroupConnectionAccess.companyId, companyId),
        eq(agentGroupConnectionAccess.connectionId, connectionId),
        inArray(agentGroupConnectionAccess.agentId, [...scopeAgentIds]),
      ));
    const stale = tracked.filter((row) => !wanted.has(row.agentId));
    const canGrant = connectionIdentity(access.connection) !== "dedicated" || access.dedicatedGrant !== null;
    const additions = canGrant ? [...scopeAgentIds].filter((agentId) => wanted.has(agentId) && !agentHasAccess(access, agentId)) : [];
    const result: AccessPlan = {
      access,
      installAgentIds: additions.filter((agentId) => needsInstall(access, agentId)),
      shareAgentIds: additions.filter((agentId) => needsShare(access, agentId)),
      removedInstallIds: new Set(stale.flatMap((row) => (row.installId ? [row.installId] : []))),
      removedDelegationIds: new Set(stale.flatMap((row) => (row.delegationId ? [row.delegationId] : []))),
      changedAgentIds: new Set([...additions, ...stale.map((row) => row.agentId)]),
    };
    return result.changedAgentIds.size > 0 ? result : null;
  }

  async function writeInstalls(companyId: string, accessPlan: AccessPlan) {
    const { access, installAgentIds, removedInstallIds } = accessPlan;
    if (installAgentIds.length === 0 && removedInstallIds.size === 0) return;
    const current = await tx
      .select()
      .from(toolConnectionInstalls)
      .where(and(eq(toolConnectionInstalls.companyId, companyId), eq(toolConnectionInstalls.connectionId, access.connection.id)));
    const kept = current.filter((install) => !removedInstallIds.has(install.id));
    await toolAccess.putConnectionInstalls(access.connection.id, {
      installs: [
        ...kept.map((install) => ({ targetType: install.targetType as "company" | "agent", targetId: install.targetId })),
        ...installAgentIds.map((agentId) => ({ targetType: "agent" as const, targetId: agentId })),
      ],
    }, actor.actorInfo);
    if (installAgentIds.length === 0) return;
    const added = await tx
      .select({ id: toolConnectionInstalls.id, agentId: toolConnectionInstalls.targetId })
      .from(toolConnectionInstalls)
      .where(and(
        eq(toolConnectionInstalls.companyId, companyId),
        eq(toolConnectionInstalls.connectionId, access.connection.id),
        eq(toolConnectionInstalls.targetType, "agent"),
        inArray(toolConnectionInstalls.targetId, installAgentIds),
      ));
    await tx.insert(agentGroupConnectionAccess).values(added.map((install) => ({
      companyId, connectionId: access.connection.id, agentId: install.agentId, installId: install.id,
    })));
  }

  async function writeShares(companyId: string, accessPlan: AccessPlan) {
    const { access, shareAgentIds, removedDelegationIds } = accessPlan;
    if (shareAgentIds.length === 0 && removedDelegationIds.size === 0) return;
    const grant = access.dedicatedGrant;
    if (!grant) {
      await tx.delete(connectionGrantDelegations).where(and(
        eq(connectionGrantDelegations.companyId, companyId),
        inArray(connectionGrantDelegations.id, [...removedDelegationIds]),
      ));
      await tx.insert(toolAccessAuditEvents).values({
        companyId,
        connectionId: access.connection.id,
        actorType: actor.actorInfo.actorType,
        actorId: actor.actorInfo.actorId,
        action: "connection_grant.group_shares_removed",
        outcome: "success",
        reasonCode: "agent_group_access_removed",
        details: { delegationIds: [...removedDelegationIds] },
      });
      return;
    }
    const current = await tx
      .select({ id: connectionGrantDelegations.id, agentId: connectionGrantDelegations.agentId })
      .from(connectionGrantDelegations)
      .where(and(eq(connectionGrantDelegations.companyId, companyId), eq(connectionGrantDelegations.grantId, grant.id)));
    const keptAgentIds = current.filter((row) => !removedDelegationIds.has(row.id)).map((row) => row.agentId);
    const liveKeptAgentIds = await liveAgentIds(tx, companyId, keptAgentIds);
    const delegations = await agentGrants.replaceSharedAgents({
      companyId,
      connectionId: access.connection.id,
      grantId: grant.id,
      agentIds: [...keptAgentIds.filter((agentId) => liveKeptAgentIds.has(agentId)), ...shareAgentIds],
      actorUserId: actor.userId,
      actor: actor.actorInfo,
      mayShare: actor.mayShareDedicatedAccount,
    });
    const added = delegations.filter((row) => shareAgentIds.includes(row.agentId));
    if (added.length === 0) return;
    await tx.insert(agentGroupConnectionAccess).values(added.map((delegation) => ({
      companyId, connectionId: access.connection.id, agentId: delegation.agentId, delegationId: delegation.id,
    })));
  }

  async function lockApplications(companyId: string, connectionIds: string[]) {
    await tx.select({ id: toolApplications.id }).from(toolApplications)
      .innerJoin(toolConnections, and(eq(toolConnections.applicationId, toolApplications.id), eq(toolConnections.companyId, toolApplications.companyId)))
      .where(and(eq(toolConnections.companyId, companyId), inArray(toolConnections.id, connectionIds)))
      .orderBy(toolApplications.id)
      .for("update", { of: toolApplications });
  }

  async function lockPlanAgents(companyId: string, plans: AccessPlan[]) {
    const connectionIds = plans.map((accessPlan) => accessPlan.access.connection.id);
    const installs = await tx
      .select({ targetType: toolConnectionInstalls.targetType, targetId: toolConnectionInstalls.targetId })
      .from(toolConnectionInstalls)
      .where(and(eq(toolConnectionInstalls.companyId, companyId), inArray(toolConnectionInstalls.connectionId, connectionIds)));
    const bindings = await tx
      .select({ targetType: toolProfileBindings.targetType, targetId: toolProfileBindings.targetId })
      .from(toolProfileBindings)
      .innerJoin(toolProfiles, eq(toolProfiles.id, toolProfileBindings.profileId))
      .where(and(
        eq(toolProfileBindings.companyId, companyId),
        eq(toolProfiles.companyId, companyId),
        inArray(toolProfiles.profileKey, connectionIds.map((connectionId) => `app:${connectionId}`)),
      ));
    const planAgentIds = plans.flatMap((accessPlan) => [
      ...accessPlan.installAgentIds,
      ...accessPlan.shareAgentIds,
      ...accessPlan.access.sharedAgentIds,
    ]);
    const actorAgentId = actor.actorInfo.actorType === "agent" ? actor.actorInfo.actorId : null;
    await lockToolAssignmentAgents(tx, companyId, [
      ...installs,
      ...bindings,
      ...planAgentIds.map((agentId) => ({ targetType: "agent", targetId: agentId })),
    ], actorAgentId);
  }

  async function sync(
    companyId: string,
    connectionIds: string[],
    scopeAgentIds: ReadonlySet<string>,
    authorize: AuthorizeAccessChange,
  ) {
    const sortedConnectionIds = [...new Set(connectionIds)].sort();
    if (sortedConnectionIds.length === 0) return;
    await lockApplications(companyId, sortedConnectionIds);
    const plans: AccessPlan[] = [];
    for (const connectionId of sortedConnectionIds) {
      const accessPlan = await plan(companyId, connectionId, scopeAgentIds);
      if (accessPlan) plans.push(accessPlan);
    }
    const changedAgentIds = new Set(plans.flatMap((accessPlan) => [...accessPlan.changedAgentIds]));
    if (changedAgentIds.size === 0) return;
    await lockPlanAgents(companyId, plans);
    await authorize(tx, [...changedAgentIds]);
    for (const accessPlan of plans) {
      await writeInstalls(companyId, accessPlan);
      await writeShares(companyId, accessPlan);
    }
  }

  return { lockConnection, sync };
}

export function agentGroupService(db: Db) {
  async function assertGroupAgents(companyId: string, agentIds: string[]): Promise<string[]> {
    const requested = [...new Set(agentIds)];
    const live = await liveAgentIds(db, companyId, requested);
    if (live.size !== requested.length) {
      throw unprocessable("Add only active agents of this company to a group", { code: "agent_group_agent_invalid" });
    }
    return requested;
  }

  async function hydrate(companyId: string, groups: GroupRow[]): Promise<AgentGroup[]> {
    if (groups.length === 0) return [];
    const groupIds = groups.map((group) => group.id);
    const members = await db
      .select({ groupId: agentGroupMembers.groupId, agentId: agentGroupMembers.agentId })
      .from(agentGroupMembers)
      .innerJoin(agents, eq(agents.id, agentGroupMembers.agentId))
      .where(and(
        eq(agentGroupMembers.companyId, companyId),
        inArray(agentGroupMembers.groupId, groupIds),
        ne(agents.status, "terminated"),
      ))
      .orderBy(asc(agentGroupMembers.createdAt), asc(agentGroupMembers.id));
    const bindings = await db
      .select()
      .from(agentGroupConnections)
      .where(and(eq(agentGroupConnections.companyId, companyId), inArray(agentGroupConnections.groupId, groupIds)))
      .orderBy(asc(agentGroupConnections.createdAt), asc(agentGroupConnections.id));
    const accessByConnectionId = await readConnectionAccess(db, companyId, [...new Set(bindings.map((binding) => binding.connectionId))]);

    const agentIdsByGroupId = new Map<string, string[]>();
    for (const member of members) {
      agentIdsByGroupId.set(member.groupId, [...(agentIdsByGroupId.get(member.groupId) ?? []), member.agentId]);
    }
    const connectionsByGroupId = new Map<string, AgentGroupConnection[]>();
    for (const binding of bindings) {
      const access = accessByConnectionId.get(binding.connectionId);
      if (!access) continue;
      const groupAgentIds = agentIdsByGroupId.get(binding.groupId) ?? [];
      const connection: AgentGroupConnection = {
        connectionId: binding.connectionId,
        connectionName: access.connection.name,
        appKey: connectionAppKey(access.connection),
        identity: connectionIdentity(access.connection),
        accountLogin: access.dedicatedGrant?.providerTenant?.github?.login ?? null,
        missingAgentIds: groupAgentIds.filter((agentId) => !agentHasAccess(access, agentId)),
        assignedAt: binding.createdAt,
      };
      connectionsByGroupId.set(binding.groupId, [...(connectionsByGroupId.get(binding.groupId) ?? []), connection]);
    }

    return groups.map((group) => ({
      id: group.id,
      companyId: group.companyId,
      name: group.name,
      description: group.description,
      agentIds: agentIdsByGroupId.get(group.id) ?? [],
      connections: connectionsByGroupId.get(group.id) ?? [],
      createdAt: group.createdAt,
      updatedAt: group.updatedAt,
    }));
  }

  async function getRow(groupId: string): Promise<GroupRow | null> {
    const [group] = await db.select().from(agentGroups).where(eq(agentGroups.id, groupId)).limit(1);
    return group ?? null;
  }

  async function hydrateOne(groupId: string): Promise<AgentGroup> {
    const group = await getRow(groupId);
    if (!group) throw notFound("Agent group not found");
    const [hydrated] = await hydrate(group.companyId, [group]);
    return hydrated!;
  }

  async function withLockedGroup<T>(
    groupId: string,
    actor: AgentGroupActor,
    work: (context: { tx: Db; group: GroupRow; memberIds: string[]; connectionIds: string[]; access: ReturnType<typeof createAccessSync> }) => Promise<T>,
  ): Promise<T> {
    return db.transaction(async (transaction) => {
      const tx = transaction as unknown as Db;
      const [group] = await tx.select().from(agentGroups).where(eq(agentGroups.id, groupId)).for("update");
      if (!group) throw notFound("Agent group not found");
      const members = await tx.select({ agentId: agentGroupMembers.agentId }).from(agentGroupMembers).where(eq(agentGroupMembers.groupId, group.id));
      const connections = await tx.select({ connectionId: agentGroupConnections.connectionId }).from(agentGroupConnections).where(eq(agentGroupConnections.groupId, group.id));
      return work({
        tx,
        group,
        memberIds: members.map((row) => row.agentId),
        connectionIds: connections.map((row) => row.connectionId),
        access: createAccessSync(tx, actor),
      });
    });
  }

  async function saveGroup<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (isNameConflict(error)) {
        throw conflict("An agent group with this name already exists", { code: "agent_group_name_taken" });
      }
      throw error;
    }
  }

  return {
    list: async (companyId: string): Promise<AgentGroup[]> => {
      const groups = await db
        .select()
        .from(agentGroups)
        .where(eq(agentGroups.companyId, companyId))
        .orderBy(asc(agentGroups.name), asc(agentGroups.id));
      return hydrate(companyId, groups);
    },

    getById: async (groupId: string): Promise<AgentGroup | null> => {
      const group = await getRow(groupId);
      return group ? (await hydrate(group.companyId, [group]))[0]! : null;
    },

    create: async (companyId: string, input: CreateAgentGroup, actor: AgentGroupActor): Promise<AgentGroup> => {
      const agentIds = await assertGroupAgents(companyId, input.agentIds ?? []);
      const group = await saveGroup(() => db.transaction(async (tx) => {
        const [created] = await tx
          .insert(agentGroups)
          .values({ companyId, name: input.name, description: input.description || null, createdByUserId: actor.userId })
          .returning();
        if (agentIds.length > 0) {
          await tx.insert(agentGroupMembers).values(agentIds.map((agentId) => ({ companyId, groupId: created!.id, agentId })));
        }
        return created!;
      }));
      return hydrateOne(group.id);
    },

    update: async (groupId: string, patch: UpdateAgentGroup): Promise<AgentGroup> => {
      const [group] = await saveGroup(() => db
        .update(agentGroups)
        .set({
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.description !== undefined ? { description: patch.description || null } : {}),
          updatedAt: new Date(),
        })
        .where(eq(agentGroups.id, groupId))
        .returning());
      if (!group) throw notFound("Agent group not found");
      return hydrateOne(group.id);
    },

    replaceMembers: async (
      groupId: string,
      agentIds: string[],
      actor: AgentGroupActor,
      authorize: AuthorizeAccessChange,
    ): Promise<AgentGroup> => {
      const existing = await getRow(groupId);
      if (!existing) throw notFound("Agent group not found");
      const requested = await assertGroupAgents(existing.companyId, agentIds);
      await withLockedGroup(groupId, actor, async ({ tx, group, memberIds, connectionIds, access }) => {
        const added = requested.filter((agentId) => !memberIds.includes(agentId));
        const removed = memberIds.filter((agentId) => !requested.includes(agentId));
        if (removed.length > 0) {
          await tx.delete(agentGroupMembers).where(and(eq(agentGroupMembers.groupId, group.id), inArray(agentGroupMembers.agentId, removed)));
        }
        if (added.length > 0) {
          await tx.insert(agentGroupMembers).values(added.map((agentId) => ({ companyId: group.companyId, groupId: group.id, agentId })));
        }
        await tx.update(agentGroups).set({ updatedAt: new Date() }).where(eq(agentGroups.id, group.id));
        await access.sync(group.companyId, connectionIds, new Set([...added, ...removed]), authorize);
      });
      return hydrateOne(groupId);
    },

    assignConnection: async (
      groupId: string,
      connectionId: string,
      actor: AgentGroupActor,
      authorize: AuthorizeAccessChange,
    ): Promise<AgentGroup> => {
      await withLockedGroup(groupId, actor, async ({ tx, group, memberIds, access }) => {
        const connectionAccess = await access.lockConnection(group.companyId, connectionId);
        if (!connectionAccess) throw notFound("Tool connection not found");
        if (connectionAccess.connection.connectionPurpose !== "tool") {
          throw unprocessable("Assign only app connections to an agent group", { code: "agent_group_connection_unsupported" });
        }
        if (connectionIdentity(connectionAccess.connection) === "dedicated" && !connectionAccess.dedicatedGrant) {
          throw conflict("Connect the dedicated account before you assign this connection to a group", {
            code: "agent_group_dedicated_account_missing",
          });
        }
        await tx
          .insert(agentGroupConnections)
          .values({ companyId: group.companyId, groupId: group.id, connectionId, createdByUserId: actor.userId })
          .onConflictDoNothing();
        await markAgentAccessConfigured(tx, connectionAccess.connection);
        await access.sync(group.companyId, [connectionId], new Set(memberIds), authorize);
      });
      return hydrateOne(groupId);
    },

    unassignConnection: async (
      groupId: string,
      connectionId: string,
      actor: AgentGroupActor,
      authorize: AuthorizeAccessChange,
    ): Promise<AgentGroup> => {
      await withLockedGroup(groupId, actor, async ({ tx, group, memberIds, access }) => {
        const removed = await tx
          .delete(agentGroupConnections)
          .where(and(eq(agentGroupConnections.groupId, group.id), eq(agentGroupConnections.connectionId, connectionId)))
          .returning({ id: agentGroupConnections.id });
        if (removed.length === 0) throw notFound("This connection is not assigned to the group");
        await access.sync(group.companyId, [connectionId], new Set(memberIds), authorize);
      });
      return hydrateOne(groupId);
    },

    remove: async (groupId: string, actor: AgentGroupActor, authorize: AuthorizeAccessChange): Promise<GroupRow> => {
      return withLockedGroup(groupId, actor, async ({ tx, group, memberIds, connectionIds, access }) => {
        await tx.delete(agentGroups).where(eq(agentGroups.id, group.id));
        await access.sync(group.companyId, connectionIds, new Set(memberIds), authorize);
        return group;
      });
    },
  };
}
