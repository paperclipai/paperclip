import { and, asc, eq, inArray, ne } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentGroupConnectionAccess,
  agentGroupConnections,
  agentGroupMembers,
  agentGroups,
  agents,
  connectionGrantDelegations,
  connectionGrants,
  toolConnectionInstalls,
  toolConnections,
} from "@paperclipai/db";
import type {
  AgentGroup,
  AgentGroupConnection,
  AgentGroupConnectionIdentity,
  CreateAgentGroup,
  UpdateAgentGroup,
} from "@paperclipai/shared";
import { conflict, notFound, unprocessable } from "../errors.js";
import { toolAccessService } from "./tool-access.js";
import { createAgentGrantStore } from "./tool-access/connections/agent-grant.js";
import type { ActorInfo } from "./tool-access/types.js";

type GroupRow = typeof agentGroups.$inferSelect;
type ConnectionRow = typeof toolConnections.$inferSelect;
type GrantRow = typeof connectionGrants.$inferSelect;

export interface AgentGroupActor {
  userId: string;
  actorInfo: ActorInfo;
}

interface ConnectionAccess {
  connection: ConnectionRow;
  dedicatedGrant: GrantRow | null;
  everyAgentHasAccess: boolean;
  fixedAgentIds: Set<string>;
  grantedAgentIds: Set<string>;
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

function agentHasAccess(access: ConnectionAccess, agentId: string): boolean {
  return access.everyAgentHasAccess || access.fixedAgentIds.has(agentId) || access.grantedAgentIds.has(agentId);
}

function isNameConflict(error: unknown): boolean {
  const candidates = [error, (error as { cause?: unknown } | null)?.cause] as Array<{ constraint_name?: string; constraint?: string } | null | undefined>;
  return candidates.some((candidate) => candidate?.constraint_name === GROUP_NAME_CONSTRAINT || candidate?.constraint === GROUP_NAME_CONSTRAINT);
}

export function agentGroupService(db: Db) {
  const toolAccess = toolAccessService(db);
  const agentGrants = createAgentGrantStore(db);

  async function liveAgentIds(companyId: string, agentIds: Iterable<string>): Promise<Set<string>> {
    const requested = [...new Set(agentIds)];
    if (requested.length === 0) return new Set();
    const rows = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), inArray(agents.id, requested), ne(agents.status, "terminated")));
    return new Set(rows.map((row) => row.id));
  }

  async function assertGroupAgents(companyId: string, agentIds: string[]): Promise<string[]> {
    const requested = [...new Set(agentIds)];
    const live = await liveAgentIds(companyId, requested);
    if (live.size !== requested.length) {
      throw unprocessable("Add only active agents of this company to a group", { code: "agent_group_agent_invalid" });
    }
    return requested;
  }

  async function readConnectionAccess(companyId: string, connectionIds: string[]): Promise<Map<string, ConnectionAccess>> {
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
        everyAgentHasAccess: false,
        fixedAgentIds: new Set(),
        grantedAgentIds: new Set(),
      });
    }

    const dedicatedConnectionIds = connections
      .filter((connection) => connection.credentialPolicy === "per_agent")
      .map((connection) => connection.id);
    const installedConnectionIds = connections
      .filter((connection) => connection.credentialPolicy !== "per_agent")
      .map((connection) => connection.id);

    if (installedConnectionIds.length > 0) {
      const installs = await db
        .select()
        .from(toolConnectionInstalls)
        .where(and(
          eq(toolConnectionInstalls.companyId, companyId),
          inArray(toolConnectionInstalls.connectionId, installedConnectionIds),
        ));
      for (const install of installs) {
        const access = accessByConnectionId.get(install.connectionId)!;
        if (install.targetType === "company") access.everyAgentHasAccess = true;
        else access.grantedAgentIds.add(install.targetId);
      }
    }

    if (dedicatedConnectionIds.length > 0) {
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
        .where(and(
          eq(connectionGrantDelegations.companyId, companyId),
          inArray(connectionGrantDelegations.grantId, singleGrants.map((grant) => grant.id)),
        ));
      for (const grant of singleGrants) {
        const access = accessByConnectionId.get(grant.connectionId)!;
        access.dedicatedGrant = grant;
        if (grant.subjectAgentId) access.fixedAgentIds.add(grant.subjectAgentId);
        for (const delegation of delegations) {
          if (delegation.grantId === grant.id) access.grantedAgentIds.add(delegation.agentId);
        }
      }
    }
    return accessByConnectionId;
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
    const accessByConnectionId = await readConnectionAccess(companyId, [...new Set(bindings.map((binding) => binding.connectionId))]);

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

  async function requireRow(groupId: string): Promise<GroupRow> {
    const group = await getRow(groupId);
    if (!group) throw notFound("Agent group not found");
    return group;
  }

  async function hydrateOne(group: GroupRow): Promise<AgentGroup> {
    const [hydrated] = await hydrate(group.companyId, [group]);
    return hydrated!;
  }

  async function groupConnectionIds(groupId: string): Promise<string[]> {
    const rows = await db
      .select({ connectionId: agentGroupConnections.connectionId })
      .from(agentGroupConnections)
      .where(eq(agentGroupConnections.groupId, groupId));
    return rows.map((row) => row.connectionId);
  }

  async function groupAgentIds(groupId: string): Promise<string[]> {
    const rows = await db
      .select({ agentId: agentGroupMembers.agentId })
      .from(agentGroupMembers)
      .where(eq(agentGroupMembers.groupId, groupId));
    return rows.map((row) => row.agentId);
  }

  async function agentIdsWantedByGroups(companyId: string, connectionId: string): Promise<Set<string>> {
    const rows = await db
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

  async function writeConnectionAccess(access: ConnectionAccess, nextGrantedAgentIds: string[], actor: AgentGroupActor) {
    const { connection } = access;
    if (connectionIdentity(connection) === "dedicated") {
      if (!access.dedicatedGrant) return;
      const live = await liveAgentIds(connection.companyId, nextGrantedAgentIds);
      await agentGrants.replaceSharedAgents({
        companyId: connection.companyId,
        connectionId: connection.id,
        grantId: access.dedicatedGrant.id,
        agentIds: nextGrantedAgentIds.filter((agentId) => live.has(agentId)),
        actorUserId: actor.userId,
        actor: actor.actorInfo,
        mayShare: () => true,
      });
      return;
    }
    await toolAccess.putConnectionInstalls(connection.id, {
      installs: [
        ...(access.everyAgentHasAccess ? [{ targetType: "company" as const, targetId: connection.companyId }] : []),
        ...nextGrantedAgentIds.map((agentId) => ({ targetType: "agent" as const, targetId: agentId })),
      ],
    }, actor.actorInfo);
  }

  async function syncConnectionAccess(
    companyId: string,
    connectionId: string,
    actor: AgentGroupActor,
    authorizedAgentIds: ReadonlySet<string>,
  ) {
    const access = (await readConnectionAccess(companyId, [connectionId])).get(connectionId);
    if (!access) return;
    const wanted = await agentIdsWantedByGroups(companyId, connectionId);
    const recorded = await db
      .select({ agentId: agentGroupConnectionAccess.agentId })
      .from(agentGroupConnectionAccess)
      .where(and(
        eq(agentGroupConnectionAccess.companyId, companyId),
        eq(agentGroupConnectionAccess.connectionId, connectionId),
      ));
    const staleAgentIds = recorded
      .map((row) => row.agentId)
      .filter((agentId) => !wanted.has(agentId) && authorizedAgentIds.has(agentId));
    const canGrant = connectionIdentity(access.connection) !== "dedicated" || access.dedicatedGrant !== null;
    const additions = canGrant
      ? [...wanted].filter((agentId) => authorizedAgentIds.has(agentId) && !agentHasAccess(access, agentId))
      : [];
    const removals = staleAgentIds.filter((agentId) => access.grantedAgentIds.has(agentId));

    if (additions.length > 0 || removals.length > 0) {
      const removed = new Set(removals);
      const kept = [...access.grantedAgentIds].filter((agentId) => !removed.has(agentId));
      await writeConnectionAccess(access, [...kept, ...additions], actor);
    }
    if (staleAgentIds.length > 0) {
      await db.delete(agentGroupConnectionAccess).where(and(
        eq(agentGroupConnectionAccess.companyId, companyId),
        eq(agentGroupConnectionAccess.connectionId, connectionId),
        inArray(agentGroupConnectionAccess.agentId, staleAgentIds),
      ));
    }
    if (additions.length > 0) {
      await db
        .insert(agentGroupConnectionAccess)
        .values(additions.map((agentId) => ({ companyId, connectionId, agentId })))
        .onConflictDoNothing();
    }
  }

  async function syncConnections(
    companyId: string,
    connectionIds: string[],
    actor: AgentGroupActor,
    authorizedAgentIds: ReadonlySet<string>,
  ) {
    for (const connectionId of new Set(connectionIds)) {
      await syncConnectionAccess(companyId, connectionId, actor, authorizedAgentIds);
    }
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
      return group ? hydrateOne(group) : null;
    },

    agentIdsAffectedByGroup: async (groupId: string): Promise<string[]> => {
      const connectionIds = await groupConnectionIds(groupId);
      return connectionIds.length === 0 ? [] : groupAgentIds(groupId);
    },

    memberAgentIds: groupAgentIds,

    create: async (companyId: string, input: CreateAgentGroup, actor: AgentGroupActor): Promise<AgentGroup> => {
      const agentIds = await assertGroupAgents(companyId, input.agentIds ?? []);
      const group = await saveGroup(() => db.transaction(async (tx) => {
        const [created] = await tx
          .insert(agentGroups)
          .values({
            companyId,
            name: input.name,
            description: input.description || null,
            createdByUserId: actor.userId,
          })
          .returning();
        if (agentIds.length > 0) {
          await tx.insert(agentGroupMembers).values(agentIds.map((agentId) => ({ companyId, groupId: created!.id, agentId })));
        }
        return created!;
      }));
      return hydrateOne(group);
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
      return hydrateOne(group);
    },

    replaceMembers: async (
      groupId: string,
      agentIds: string[],
      actor: AgentGroupActor,
      authorizedAgentIds: ReadonlySet<string>,
    ): Promise<AgentGroup> => {
      const group = await requireRow(groupId);
      const requested = await assertGroupAgents(group.companyId, agentIds);
      await db.transaction(async (tx) => {
        const existing = await tx
          .select({ id: agentGroupMembers.id, agentId: agentGroupMembers.agentId })
          .from(agentGroupMembers)
          .where(eq(agentGroupMembers.groupId, group.id))
          .for("update");
        const existingAgentIds = new Set(existing.map((row) => row.agentId));
        const removedIds = existing.filter((row) => !requested.includes(row.agentId)).map((row) => row.id);
        const added = requested.filter((agentId) => !existingAgentIds.has(agentId));
        if (removedIds.length > 0) {
          await tx.delete(agentGroupMembers).where(inArray(agentGroupMembers.id, removedIds));
        }
        if (added.length > 0) {
          await tx.insert(agentGroupMembers).values(added.map((agentId) => ({ companyId: group.companyId, groupId: group.id, agentId })));
        }
        await tx.update(agentGroups).set({ updatedAt: new Date() }).where(eq(agentGroups.id, group.id));
      });
      await syncConnections(group.companyId, await groupConnectionIds(group.id), actor, authorizedAgentIds);
      return hydrateOne(await requireRow(group.id));
    },

    assignConnection: async (
      groupId: string,
      connectionId: string,
      actor: AgentGroupActor,
      authorizedAgentIds: ReadonlySet<string>,
    ): Promise<AgentGroup> => {
      const group = await requireRow(groupId);
      const access = (await readConnectionAccess(group.companyId, [connectionId])).get(connectionId);
      if (!access) throw notFound("Tool connection not found");
      if (access.connection.connectionPurpose !== "tool") {
        throw unprocessable("Assign only app connections to an agent group", { code: "agent_group_connection_unsupported" });
      }
      if (connectionIdentity(access.connection) === "dedicated" && !access.dedicatedGrant) {
        throw conflict("Connect the dedicated account before you assign this connection to a group", {
          code: "agent_group_dedicated_account_missing",
        });
      }
      await db
        .insert(agentGroupConnections)
        .values({ companyId: group.companyId, groupId: group.id, connectionId, createdByUserId: actor.userId })
        .onConflictDoNothing();
      await syncConnectionAccess(group.companyId, connectionId, actor, authorizedAgentIds);
      return hydrateOne(group);
    },

    unassignConnection: async (
      groupId: string,
      connectionId: string,
      actor: AgentGroupActor,
      authorizedAgentIds: ReadonlySet<string>,
    ): Promise<AgentGroup> => {
      const group = await requireRow(groupId);
      const removed = await db
        .delete(agentGroupConnections)
        .where(and(eq(agentGroupConnections.groupId, group.id), eq(agentGroupConnections.connectionId, connectionId)))
        .returning({ id: agentGroupConnections.id });
      if (removed.length === 0) throw notFound("This connection is not assigned to the group");
      await syncConnectionAccess(group.companyId, connectionId, actor, authorizedAgentIds);
      return hydrateOne(group);
    },

    remove: async (groupId: string, actor: AgentGroupActor, authorizedAgentIds: ReadonlySet<string>): Promise<GroupRow> => {
      const group = await requireRow(groupId);
      const connectionIds = await groupConnectionIds(group.id);
      await db.delete(agentGroups).where(eq(agentGroups.id, group.id));
      await syncConnections(group.companyId, connectionIds, actor, authorizedAgentIds);
      return group;
    },
  };
}
